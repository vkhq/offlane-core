// SPDX-License-Identifier: GPL-3.0-or-later
// External Display Brightness's part of the native module: the external
// displays, each with the I²C service its cable is reached through, bytes
// written to a display and read back over DDC/CI, and where the pointer is.
// On Apple silicon a display's I²C is reached through IOAVService, which
// Apple doesn't document: its calls are looked up as they are first needed,
// so a Mac without them (an Intel one, or a macOS that drops them) leaves
// the module loading, and ddcReady() says so. Which bytes to send, and what
// a reply means, is decided in shared/launcher/brightness.ts. Writing and
// reading wait on the display, so both are done on a worker thread. Built
// into launcher_native.node with launcher_native.mm, which registers it.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <Foundation/Foundation.h>
#import <IOKit/IOKitLib.h>
#include <dlfcn.h>
#include <node_api.h>
#include <unistd.h>

#include <string>
#include <vector>

namespace {

typedef CFTypeRef AVServiceRef;
typedef AVServiceRef (*CreateWithServiceFn)(CFAllocatorRef, io_service_t);
typedef IOReturn (*ReadI2CFn)(AVServiceRef, uint32_t, uint32_t, void *, uint32_t);
typedef IOReturn (*WriteI2CFn)(AVServiceRef, uint32_t, uint32_t, void *, uint32_t);

CreateWithServiceFn createWithService = nullptr;
ReadI2CFn readI2C = nullptr;
WriteI2CFn writeI2C = nullptr;

// The display's address on its bus, and the host's, as DDC/CI has them.
constexpr uint32_t kChip = 0x37;
constexpr uint32_t kHost = 0x51;
// How long a display is given to answer a question before it is read.
constexpr useconds_t kAnswerMicros = 40000;
// The longest message sent or read: DDC/CI's are far shorter.
constexpr uint32_t kMaxBytes = 64;
constexpr uint32_t kMaxDisplays = 16;

// Finds the three calls, once.
void FindCalls() {
  static bool looked = false;
  if (looked) return;
  looked = true;
  void *iokit = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_LAZY);
  if (!iokit) return;
  createWithService = (CreateWithServiceFn)dlsym(iokit, "IOAVServiceCreateWithService");
  readI2C = (ReadI2CFn)dlsym(iokit, "IOAVServiceReadI2C");
  writeI2C = (WriteI2CFn)dlsym(iokit, "IOAVServiceWriteI2C");
  if (!createWithService || !readI2C || !writeI2C) {
    createWithService = nullptr;
    readI2C = nullptr;
    writeI2C = nullptr;
  }
}

napi_value BrNull(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }
napi_value BrBool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }
napi_value BrNum(napi_env env, double n) { napi_value v; napi_create_double(env, n, &v); return v; }
napi_value BrStr(napi_env env, NSString *s) {
  const char *utf8 = s.UTF8String;
  if (!utf8) return BrNull(env);
  napi_value v; napi_create_string_utf8(env, utf8, NAPI_AUTO_LENGTH, &v); return v;
}

NSString *UuidOf(CGDirectDisplayID display) {
  CFUUIDRef uuid = CGDisplayCreateUUIDFromDisplayID(display);
  if (!uuid) return nil;
  NSString *text = CFBridgingRelease(CFUUIDCreateString(kCFAllocatorDefault, uuid));
  CFRelease(uuid);
  return text;
}

// A number kept in a dictionary from the I/O Registry; -1 where it isn't.
long long NumberIn(NSDictionary *dictionary, NSString *key) {
  id value = dictionary[key];
  return [value isKindOfClass:NSNumber.class] ? [value longLongValue] : -1;
}

// What the I/O Registry says of one display's framebuffer: who made it,
// which model, its serial number, and the I²C service found after it.
struct Framebuffer {
  long long vendor = -1;
  long long model = -1;
  long long serial = -1;
  io_service_t av = IO_OBJECT_NULL;
};

// Walks the I/O Registry for each display's framebuffer and the external
// AV service that follows it, as Apple silicon lays them out. Each service
// returned is the caller's to release.
std::vector<Framebuffer> Framebuffers() {
  std::vector<Framebuffer> found;
  io_iterator_t iterator = IO_OBJECT_NULL;
  io_registry_entry_t root = IORegistryGetRootEntry(MACH_PORT_NULL);
  if (IORegistryEntryCreateIterator(root, kIOServicePlane, kIORegistryIterateRecursively, &iterator) != KERN_SUCCESS) {
    IOObjectRelease(root);
    return found;
  }
  IOObjectRelease(root);
  bool open = false;
  Framebuffer current;
  io_registry_entry_t entry;
  while ((entry = IOIteratorNext(iterator)) != IO_OBJECT_NULL) {
    io_name_t name = {0};
    IORegistryEntryGetName(entry, name);
    if (strcmp(name, "AppleCLCD2") == 0 || strcmp(name, "IOMobileFramebufferShim") == 0) {
      current = Framebuffer();
      open = true;
      CFTypeRef attributes = IORegistryEntryCreateCFProperty(entry, CFSTR("DisplayAttributes"), kCFAllocatorDefault, 0);
      NSDictionary *all = CFBridgingRelease(attributes);
      NSDictionary *product = [all isKindOfClass:NSDictionary.class] ? all[@"ProductAttributes"] : nil;
      if ([product isKindOfClass:NSDictionary.class]) {
        current.vendor = NumberIn(product, @"LegacyManufacturerID");
        current.model = NumberIn(product, @"ProductID");
        current.serial = NumberIn(product, @"SerialNumber");
      }
    } else if (open && strcmp(name, "DCPAVServiceProxy") == 0) {
      CFTypeRef location = IORegistryEntryCreateCFProperty(entry, CFSTR("Location"), kCFAllocatorDefault, 0);
      NSString *where = CFBridgingRelease(location);
      if ([where isKindOfClass:NSString.class] && [where isEqualToString:@"External"]) {
        IOObjectRetain(entry);
        current.av = entry;
        found.push_back(current);
        open = false;
      }
    }
    IOObjectRelease(entry);
    if (found.size() >= kMaxDisplays) break;
  }
  IOObjectRelease(iterator);
  return found;
}

// The displays drawn to that aren't the Mac's own, without mirrors.
uint32_t ExternalDisplays(CGDirectDisplayID *displays) {
  CGDirectDisplayID all[kMaxDisplays]; uint32_t count = 0;
  if (CGGetActiveDisplayList(kMaxDisplays, all, &count) != kCGErrorSuccess) return 0;
  uint32_t kept = 0;
  for (uint32_t at = 0; at < count; at++) {
    if (CGDisplayIsBuiltin(all[at])) continue;
    if (CGDisplayMirrorsDisplay(all[at]) != kCGNullDirectDisplay) continue;
    displays[kept++] = all[at];
  }
  return kept;
}

// How well a framebuffer matches a display: its maker and model must, and
// its serial number counts for more where both have one.
int Score(const Framebuffer &framebuffer, CGDirectDisplayID display) {
  if (framebuffer.vendor != (long long)CGDisplayVendorNumber(display)) return 0;
  if (framebuffer.model != (long long)CGDisplayModelNumber(display)) return 0;
  uint32_t serial = CGDisplaySerialNumber(display);
  if (serial != 0 && framebuffer.serial > 0) return framebuffer.serial == (long long)serial ? 3 : 0;
  return 1;
}

// For each external display, the framebuffer it best matches, each used
// once; -1 for a display with none. Two of the same model with no serial
// numbers are paired in the order macOS lists them, which is the best that
// can be known.
std::vector<int> Pairs(const std::vector<Framebuffer> &framebuffers, const CGDirectDisplayID *displays, uint32_t count) {
  std::vector<int> pairs(count, -1);
  std::vector<bool> used(framebuffers.size(), false);
  for (int wanted = 3; wanted >= 1; wanted--) {
    for (uint32_t at = 0; at < count; at++) {
      if (pairs[at] >= 0) continue;
      for (size_t one = 0; one < framebuffers.size(); one++) {
        if (used[one] || Score(framebuffers[one], displays[at]) != wanted) continue;
        pairs[at] = (int)one;
        used[one] = true;
        break;
      }
    }
  }
  // One display and one service left over are each other's, whatever
  // their framebuffer said of them.
  int leftDisplay = -1, leftService = -1, displaysLeft = 0, servicesLeft = 0;
  for (uint32_t at = 0; at < count; at++) if (pairs[at] < 0) { leftDisplay = (int)at; displaysLeft++; }
  for (size_t one = 0; one < framebuffers.size(); one++) if (!used[one]) { leftService = (int)one; servicesLeft++; }
  if (displaysLeft == 1 && servicesLeft == 1) pairs[leftDisplay] = leftService;
  return pairs;
}

void Release(std::vector<Framebuffer> &framebuffers) {
  for (auto &one : framebuffers) if (one.av != IO_OBJECT_NULL) IOObjectRelease(one.av);
  framebuffers.clear();
}

// The AV service for the display with this UUID; NULL if there is none.
// The caller releases it.
AVServiceRef ServiceFor(const std::string &uuid) {
  FindCalls();
  if (!createWithService) return nullptr;
  CGDirectDisplayID displays[kMaxDisplays];
  uint32_t count = ExternalDisplays(displays);
  std::vector<Framebuffer> framebuffers = Framebuffers();
  std::vector<int> pairs = Pairs(framebuffers, displays, count);
  NSString *wanted = [NSString stringWithUTF8String:uuid.c_str()];
  AVServiceRef service = nullptr;
  for (uint32_t at = 0; at < count && wanted; at++) {
    NSString *uuidHere = UuidOf(displays[at]);
    if (!uuidHere || [uuidHere caseInsensitiveCompare:wanted] != NSOrderedSame || pairs[at] < 0) continue;
    service = createWithService(kCFAllocatorDefault, framebuffers[pairs[at]].av);
    break;
  }
  Release(framebuffers);
  return service;
}

// The name System Settings gives a display.
NSString *NameOf(CGDirectDisplayID display) {
  for (NSScreen *screen in NSScreen.screens) {
    NSNumber *number = screen.deviceDescription[@"NSScreenNumber"];
    if (number && number.unsignedIntValue == display) return screen.localizedName;
  }
  return nil;
}

bool StringArg(napi_env env, napi_value value, std::string &out) {
  char text[64]; size_t length = 0;
  if (napi_get_value_string_utf8(env, value, text, sizeof text, &length) != napi_ok) return false;
  out.assign(text, length);
  return true;
}

bool BytesArg(napi_env env, napi_value value, std::vector<uint8_t> &out) {
  bool isArray = false; uint32_t length = 0;
  if (napi_is_array(env, value, &isArray) != napi_ok || !isArray) return false;
  if (napi_get_array_length(env, value, &length) != napi_ok || length == 0 || length > kMaxBytes) return false;
  for (uint32_t at = 0; at < length; at++) {
    napi_value one; uint32_t byte = 0;
    if (napi_get_element(env, value, at, &one) != napi_ok || napi_get_value_uint32(env, one, &byte) != napi_ok) return false;
    if (byte > 0xff) return false;
    out.push_back((uint8_t)byte);
  }
  return true;
}

// A value of the wrong kind leaves an exception waiting: it is cleared, as
// the answer says it all.
void ClearPending(napi_env env) {
  napi_value thrown; bool pending = false;
  if (napi_is_exception_pending(env, &pending) == napi_ok && pending) napi_get_and_clear_last_exception(env, &thrown);
}

// ddcReady(): whether the calls that reach a display were found.
napi_value DdcReady(napi_env env, napi_callback_info info) {
  FindCalls();
  return BrBool(env, createWithService != nullptr);
}

// externalDisplays(): [{ id, name, x, y, width, height, ddc }, …], in
// points from the main display's top left corner; ddc says whether an I²C
// service was found for it.
napi_value ExternalDisplaysJs(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value list; napi_create_array(env, &list);
    FindCalls();
    CGDirectDisplayID displays[kMaxDisplays];
    uint32_t count = ExternalDisplays(displays), place = 0;
    std::vector<Framebuffer> framebuffers = createWithService ? Framebuffers() : std::vector<Framebuffer>();
    std::vector<int> pairs = Pairs(framebuffers, displays, count);
    for (uint32_t at = 0; at < count; at++) {
      NSString *uuid = UuidOf(displays[at]);
      if (!uuid) continue;
      CGRect bounds = CGDisplayBounds(displays[at]);
      napi_value one; napi_create_object(env, &one);
      napi_set_named_property(env, one, "id", BrStr(env, uuid));
      napi_set_named_property(env, one, "name", BrStr(env, NameOf(displays[at]) ?: @""));
      napi_set_named_property(env, one, "x", BrNum(env, round(bounds.origin.x)));
      napi_set_named_property(env, one, "y", BrNum(env, round(bounds.origin.y)));
      napi_set_named_property(env, one, "width", BrNum(env, round(bounds.size.width)));
      napi_set_named_property(env, one, "height", BrNum(env, round(bounds.size.height)));
      napi_set_named_property(env, one, "ddc", BrBool(env, pairs[at] >= 0));
      napi_set_element(env, list, place++, one);
    }
    Release(framebuffers);
    return list;
  }
}

// One message to a display, and for a read, its reply.
struct Talk {
  std::string id;
  std::vector<uint8_t> bytes;
  uint32_t replyLength = 0;
  bool done = false;
  std::vector<uint8_t> reply;
  napi_deferred deferred = nullptr;
  napi_async_work work = nullptr;
};

void Converse(napi_env env, void *data) {
  Talk *talk = (Talk *)data;
  @autoreleasepool {
    AVServiceRef service = ServiceFor(talk->id);
    if (!service) return;
    std::vector<uint8_t> out = talk->bytes;
    if (writeI2C(service, kChip, kHost, out.data(), (uint32_t)out.size()) == kIOReturnSuccess) {
      if (talk->replyLength == 0) {
        talk->done = true;
      } else {
        usleep(kAnswerMicros);
        std::vector<uint8_t> in(talk->replyLength, 0);
        if (readI2C(service, kChip, kHost, in.data(), talk->replyLength) == kIOReturnSuccess) {
          talk->reply = in;
          talk->done = true;
        }
      }
    }
    CFRelease(service);
  }
}

void Conversed(napi_env env, napi_status status, void *data) {
  Talk *talk = (Talk *)data;
  napi_value answer;
  if (talk->replyLength == 0) {
    answer = BrBool(env, status == napi_ok && talk->done);
  } else if (status == napi_ok && talk->done) {
    napi_create_array_with_length(env, talk->reply.size(), &answer);
    for (size_t at = 0; at < talk->reply.size(); at++) napi_set_element(env, answer, (uint32_t)at, BrNum(env, talk->reply[at]));
  } else {
    answer = BrNull(env);
  }
  napi_resolve_deferred(env, talk->deferred, answer);
  napi_delete_async_work(env, talk->work);
  delete talk;
}

// Starts a talk; the promise settles with what Conversed gives, or with
// false or null at once where the arguments aren't sound.
napi_value Start(napi_env env, napi_callback_info info, bool reads) {
  size_t argc = 3; napi_value argv[3];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  Talk *talk = new Talk();
  napi_value promise;
  napi_create_promise(env, &talk->deferred, &promise);
  bool sound = argc >= (reads ? 3u : 2u) && StringArg(env, argv[0], talk->id) && BytesArg(env, argv[1], talk->bytes);
  if (sound && reads) {
    uint32_t length = 0;
    sound = napi_get_value_uint32(env, argv[2], &length) == napi_ok && length > 0 && length <= kMaxBytes;
    talk->replyLength = length;
  }
  FindCalls();
  if (!sound || !createWithService) {
    ClearPending(env);
    napi_resolve_deferred(env, talk->deferred, reads ? BrNull(env) : BrBool(env, false));
    delete talk;
    return promise;
  }
  napi_value name; napi_create_string_utf8(env, "ddc", NAPI_AUTO_LENGTH, &name);
  napi_create_async_work(env, nullptr, name, Converse, Conversed, talk, &talk->work);
  napi_queue_async_work(env, talk->work);
  return promise;
}

// ddcWrite(id, bytes): a promise of whether the bytes were written to the
// display with that UUID.
napi_value DdcWrite(napi_env env, napi_callback_info info) { return Start(env, info, false); }

// ddcRead(id, bytes, length): writes the bytes, waits for the display to
// answer, and gives a promise of the `length` bytes read; null if either
// failed.
napi_value DdcRead(napi_env env, napi_callback_info info) { return Start(env, info, true); }

// pointerLocation(): { x, y } in points from the main display's top left
// corner, as the displays are placed; null if macOS doesn't say.
napi_value PointerLocation(napi_env env, napi_callback_info info) {
  CGEventRef event = CGEventCreate(nullptr);
  if (!event) return BrNull(env);
  CGPoint point = CGEventGetLocation(event);
  CFRelease(event);
  napi_value at; napi_create_object(env, &at);
  napi_set_named_property(env, at, "x", BrNum(env, point.x));
  napi_set_named_property(env, at, "y", BrNum(env, point.y));
  return at;
}

}  // namespace

// Adds these to the module's exports; called from launcher_native.mm.
void RegisterBrightness(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"ddcReady", DdcReady},
      {"externalDisplays", ExternalDisplaysJs},
      {"ddcWrite", DdcWrite},
      {"ddcRead", DdcRead},
      {"pointerLocation", PointerLocation}};
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
}
