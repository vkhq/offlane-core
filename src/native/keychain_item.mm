// SPDX-License-Identifier: GPL-3.0-or-later
// One generic-password item, kept in one of two places.
//
// The person's login keychain (the file-based keychain), with an access list
// naming the programs that may read the item without being asked: the
// calling program, which is Offlane's own binary running the core, and the
// programs the caller lists, each only once its code passes the requirement
// given with it. macOS keeps each program in the list by its designated
// requirement, so an update signed the same way keeps access. This is how
// the core keeps the launcher's secret, which Offlane's launcher reads. The
// item also carries a short tag the caller chooses, saying which programs it
// was made for, which can be read without reading the item.
//
// Or the data-protection keychain, in an access group the programs'
// entitlements list. macOS lets a Developer ID program use such a group only
// with a provisioning profile, which Offlane doesn't have yet, so this place
// is kept for when it does.
//
// Which place, service and account are named by the caller each time; this
// file only refuses text that isn't short and plain. The item is never
// synced to another Mac. Nothing here ever asks the person anything: every
// read and removal fails rather than show a dialog, as the core runs in the
// background, often at login, where a dialog no one asked for would be
// alarming. The Keychain can be slow or wait on securityd, so each call runs
// on a worker thread and answers with a promise.
//
// Exports, each returning a promise; group is an access group, or null for
// the login keychain:
//   read(group, service, account)         -> Buffer | null (null: no item)
//   add(group, service, account, bytes[, trusted, tag])
//                                         -> true, or false if one is there
//       trusted ([{ path, requirement }]) and tag are given exactly when
//       group is null
//   remove(group, service, account)       -> true, or false if none was there
//   tagOf(service, account)               -> the login item's tag ('' when it
//                                            has none), or null: no item
// Any other answer from the Keychain rejects with an error that carries the
// Keychain's status (an OSStatus, a number) as `code`, and as `status` too,
// and never the item's bytes. The message is the same whatever failed, so
// the code is the only thing that says why.

#include <node_api.h>

#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>

#include <cstring>
#include <string>
#include <vector>

namespace {

// An access group, service or account is a short name. Anything longer is a
// mistake, and a limit keeps one from reaching the Keychain at all.
constexpr size_t kMaxNameBytes = 256;
// The secret is 32 bytes; nothing kept here is ever more than this.
constexpr size_t kMaxDataBytes = 1024;
// A path or a code requirement is longer than a name, but still bounded.
constexpr size_t kMaxTextBytes = 1024;
// The core trusts at most its launcher; a few more is already a mistake.
constexpr uint32_t kMaxTrusted = 4;

enum class Kind { Read, Add, Remove, Tag };

// A program an item in the login keychain trusts, besides the caller.
struct Trusted {
  std::string path;
  std::string requirement;
};

// One call, handed from the calling thread to a worker and back. The worker
// touches only this and the Security framework, never Node-API.
struct Call {
  explicit Call(Kind of) : kind(of) {}
  // The bytes are wiped as the call goes, so the secret doesn't linger in
  // freed memory longer than it must.
  ~Call() {
    if (!data.empty()) std::memset(data.data(), 0, data.size());
  }
  Kind kind;
  napi_async_work work = nullptr;
  napi_deferred deferred = nullptr;
  // True for the login keychain, when no group is named.
  bool login = false;
  std::string group;
  std::string service;
  std::string account;
  // What add puts in the item, or what read found there.
  std::vector<uint8_t> data;
  // For add in the login keychain: whom the item trusts, and its tag.
  std::vector<Trusted> trusted;
  std::string tag;

  // Filled in by the worker.
  OSStatus status = errSecSuccess;
  // For tagOf: the tag found on the item.
  std::string foundTag;
};

CFStringRef cfString(const std::string &text) {
  return CFStringCreateWithBytes(nullptr, reinterpret_cast<const UInt8 *>(text.data()),
                                 static_cast<CFIndex>(text.size()),
                                 kCFStringEncodingUTF8, false);
}

// The Keychain's way of saying "don't ask the person, fail instead". It is
// deprecated in favour of an authentication context, which the file-based
// keychain doesn't read, so it is used knowingly.
void neverAsk(CFMutableDictionaryRef query) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  CFDictionarySetValue(query, kSecUseAuthenticationUI, kSecUseAuthenticationUIFail);
#pragma clang diagnostic pop
}

// The attributes that name the item: its class, service and account, and
// either its access group in the data-protection keychain or, for the login
// keychain, neither, which keeps the query to the file-based keychains.
CFMutableDictionaryRef queryOf(const Call *call) {
  CFMutableDictionaryRef query = CFDictionaryCreateMutable(
      nullptr, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
  if (!query) return nullptr;
  CFStringRef service = cfString(call->service);
  CFStringRef account = cfString(call->account);
  CFStringRef group = call->login ? nullptr : cfString(call->group);
  if (!service || !account || (!call->login && !group)) {
    if (group) CFRelease(group);
    if (service) CFRelease(service);
    if (account) CFRelease(account);
    CFRelease(query);
    return nullptr;
  }
  CFDictionarySetValue(query, kSecClass, kSecClassGenericPassword);
  CFDictionarySetValue(query, kSecAttrService, service);
  CFDictionarySetValue(query, kSecAttrAccount, account);
  if (call->login) {
    // Making an item asks nothing; finding one may, so that is refused.
    if (call->kind != Kind::Add) neverAsk(query);
  } else {
    CFDictionarySetValue(query, kSecAttrAccessGroup, group);
    CFDictionarySetValue(query, kSecUseDataProtectionKeychain, kCFBooleanTrue);
    CFRelease(group);
  }
  CFRelease(service);
  CFRelease(account);
  return query;
}

void readItem(Call *call, CFMutableDictionaryRef query) {
  CFDictionarySetValue(query, kSecReturnData, kCFBooleanTrue);
  CFDictionarySetValue(query, kSecMatchLimit, kSecMatchLimitOne);
  CFTypeRef found = nullptr;
  call->status = SecItemCopyMatching(query, &found);
  if (call->status != errSecSuccess) return;
  if (!found || CFGetTypeID(found) != CFDataGetTypeID()) {
    if (found) CFRelease(found);
    call->status = errSecDecode;
    return;
  }
  CFDataRef data = static_cast<CFDataRef>(found);
  CFIndex length = CFDataGetLength(data);
  if (length < 0 || static_cast<size_t>(length) > kMaxDataBytes) {
    call->status = errSecDecode;
  } else {
    const UInt8 *bytes = CFDataGetBytePtr(data);
    call->data.assign(bytes, bytes + length);
  }
  CFRelease(found);
}

// Whether the code at a path passes a requirement. Asked before a program
// is put in an item's access list, so that only Offlane's own launcher is,
// never whatever else is found where it should be.
OSStatus checkCode(const Trusted &app) {
  CFURLRef url = CFURLCreateFromFileSystemRepresentation(
      nullptr, reinterpret_cast<const UInt8 *>(app.path.data()),
      static_cast<CFIndex>(app.path.size()), false);
  CFStringRef text = cfString(app.requirement);
  if (!url || !text) {
    if (url) CFRelease(url);
    if (text) CFRelease(text);
    return errSecAllocate;
  }
  SecStaticCodeRef code = nullptr;
  SecRequirementRef requirement = nullptr;
  OSStatus status = SecStaticCodeCreateWithPath(url, kSecCSDefaultFlags, &code);
  if (status == errSecSuccess) {
    status = SecRequirementCreateWithString(text, kSecCSDefaultFlags, &requirement);
  }
  if (status == errSecSuccess) {
    status = SecStaticCodeCheckValidity(code, kSecCSCheckAllArchitectures, requirement);
  }
  if (requirement) CFRelease(requirement);
  if (code) CFRelease(code);
  CFRelease(text);
  CFRelease(url);
  return status;
}

// The file-based keychain's access lists are made with SecAccess and
// SecTrustedApplication, which are deprecated with no replacement for that
// keychain; the data-protection keychain, which replaces them, needs a
// provisioning profile to share an item. They are used knowingly.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"

// An access list trusting the calling program and each program listed,
// after its code has passed its requirement.
OSStatus accessFor(const Call *call, SecAccessRef *out) {
  CFMutableArrayRef apps = CFArrayCreateMutable(nullptr, 0, &kCFTypeArrayCallBacks);
  if (!apps) return errSecAllocate;
  // A null path is the calling program itself.
  SecTrustedApplicationRef self = nullptr;
  OSStatus status = SecTrustedApplicationCreateFromPath(nullptr, &self);
  if (status == errSecSuccess) {
    CFArrayAppendValue(apps, self);
    CFRelease(self);
  }
  for (const Trusted &app : call->trusted) {
    if (status != errSecSuccess) break;
    status = checkCode(app);
    if (status != errSecSuccess) break;
    SecTrustedApplicationRef trusted = nullptr;
    status = SecTrustedApplicationCreateFromPath(app.path.c_str(), &trusted);
    if (status == errSecSuccess) {
      CFArrayAppendValue(apps, trusted);
      CFRelease(trusted);
    }
  }
  if (status == errSecSuccess) {
    CFStringRef label = cfString(call->service);
    if (!label) {
      status = errSecAllocate;
    } else {
      status = SecAccessCreate(label, apps, out);
      CFRelease(label);
    }
  }
  CFRelease(apps);
  return status;
}

void addItem(Call *call, CFMutableDictionaryRef query) {
  SecAccessRef access = nullptr;
  if (call->login) {
    call->status = accessFor(call, &access);
    if (call->status != errSecSuccess) return;
    CFDictionarySetValue(query, kSecAttrAccess, access);
    CFDataRef tag = CFDataCreate(nullptr, reinterpret_cast<const UInt8 *>(call->tag.data()),
                                 static_cast<CFIndex>(call->tag.size()));
    if (!tag) {
      CFRelease(access);
      call->status = errSecAllocate;
      return;
    }
    CFDictionarySetValue(query, kSecAttrGeneric, tag);
    CFRelease(tag);
  } else {
    // Kept on this Mac only, and readable once the Mac has been unlocked
    // after starting, as the core may start at login before anyone types a
    // password again. The login keychain has no such setting: it is open
    // while the person is logged in.
    CFDictionarySetValue(query, kSecAttrAccessible,
                         kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly);
    CFDictionarySetValue(query, kSecAttrSynchronizable, kCFBooleanFalse);
  }
  CFDataRef data = CFDataCreate(nullptr, call->data.data(),
                                static_cast<CFIndex>(call->data.size()));
  if (!data) {
    if (access) CFRelease(access);
    call->status = errSecAllocate;
    return;
  }
  CFDictionarySetValue(query, kSecValueData, data);
  CFStringRef label = cfString(call->service);
  if (label) {
    CFDictionarySetValue(query, kSecAttrLabel, label);
    CFRelease(label);
  }
  call->status = SecItemAdd(query, nullptr);
  CFRelease(data);
  if (access) CFRelease(access);
}

#pragma clang diagnostic pop

// The tag of an item in the login keychain. Its attributes are read, never
// its bytes, so this needs no place in the item's access list.
void tagOfItem(Call *call, CFMutableDictionaryRef query) {
  CFDictionarySetValue(query, kSecReturnAttributes, kCFBooleanTrue);
  CFDictionarySetValue(query, kSecMatchLimit, kSecMatchLimitOne);
  CFTypeRef found = nullptr;
  call->status = SecItemCopyMatching(query, &found);
  if (call->status != errSecSuccess) return;
  if (!found || CFGetTypeID(found) != CFDictionaryGetTypeID()) {
    if (found) CFRelease(found);
    call->status = errSecDecode;
    return;
  }
  const void *value =
      CFDictionaryGetValue(static_cast<CFDictionaryRef>(found), kSecAttrGeneric);
  if (value && CFGetTypeID(value) == CFDataGetTypeID()) {
    CFDataRef tag = static_cast<CFDataRef>(value);
    CFIndex length = CFDataGetLength(tag);
    if (length < 0 || static_cast<size_t>(length) > kMaxNameBytes) {
      call->status = errSecDecode;
    } else {
      const UInt8 *bytes = CFDataGetBytePtr(tag);
      call->foundTag.assign(reinterpret_cast<const char *>(bytes),
                            static_cast<size_t>(length));
    }
  }
  CFRelease(found);
}

void execute(napi_env, void *raw) {
  Call *call = static_cast<Call *>(raw);
  CFMutableDictionaryRef query = queryOf(call);
  if (!query) {
    call->status = errSecAllocate;
    return;
  }
  switch (call->kind) {
    case Kind::Read:
      readItem(call, query);
      break;
    case Kind::Add:
      addItem(call, query);
      break;
    case Kind::Remove:
      call->status = SecItemDelete(query);
      break;
    case Kind::Tag:
      tagOfItem(call, query);
      break;
  }
  CFRelease(query);
}

napi_value boolean(napi_env env, bool value) {
  napi_value out;
  napi_get_boolean(env, value, &out);
  return out;
}

napi_value null(napi_env env) {
  napi_value out;
  napi_get_null(env, &out);
  return out;
}

// What a call settles with, or nullptr when it must reject. Not finding the
// item is an answer, not a failure: read gives null and remove false. A
// second add finding one there gives false, so two starts at once agree.
napi_value answerOf(napi_env env, const Call *call) {
  switch (call->kind) {
    case Kind::Read: {
      if (call->status == errSecItemNotFound) return null(env);
      if (call->status != errSecSuccess) return nullptr;
      napi_value buffer;
      if (napi_create_buffer_copy(env, call->data.size(), call->data.data(), nullptr,
                                  &buffer) != napi_ok) {
        return nullptr;
      }
      return buffer;
    }
    case Kind::Add:
      if (call->status == errSecDuplicateItem) return boolean(env, false);
      if (call->status != errSecSuccess) return nullptr;
      return boolean(env, true);
    case Kind::Remove:
      if (call->status == errSecItemNotFound) return boolean(env, false);
      if (call->status != errSecSuccess) return nullptr;
      return boolean(env, true);
    case Kind::Tag: {
      if (call->status == errSecItemNotFound) return null(env);
      if (call->status != errSecSuccess) return nullptr;
      // A tag that isn't plain text is given as one that matches nothing.
      for (char c : call->foundTag) {
        if (c < 0x21 || c > 0x7e) {
          napi_value odd;
          napi_create_string_utf8(env, "?", NAPI_AUTO_LENGTH, &odd);
          return odd;
        }
      }
      napi_value tag;
      if (napi_create_string_utf8(env, call->foundTag.data(), call->foundTag.size(),
                                  &tag) != napi_ok) {
        return nullptr;
      }
      return tag;
    }
  }
  return nullptr;
}

// An error that says what failed in plain words and carries the Keychain's
// status, which is a number and never anything of the item. It is given as
// `code`, where the core's log looks for why something failed, and as
// `status`, which is what it was first called.
napi_value failure(napi_env env, OSStatus status) {
  napi_value message, error, code;
  napi_create_string_utf8(env, "The Keychain couldn't do what was asked.",
                          NAPI_AUTO_LENGTH, &message);
  napi_create_error(env, nullptr, message, &error);
  napi_create_int32(env, status, &code);
  napi_set_named_property(env, error, "code", code);
  napi_set_named_property(env, error, "status", code);
  return error;
}

void complete(napi_env env, napi_status status, void *raw) {
  Call *call = static_cast<Call *>(raw);
  napi_value answer = status == napi_ok ? answerOf(env, call) : nullptr;
  if (answer) {
    napi_resolve_deferred(env, call->deferred, answer);
  } else {
    napi_reject_deferred(env, call->deferred,
                         failure(env, status == napi_ok ? call->status : errSecInternalError));
  }
  napi_delete_async_work(env, call->work);
  delete call;
}

// Queues the call and gives its promise. The call is owned by the work from
// here on, or freed at once if it couldn't be queued.
napi_value start(napi_env env, Call *call) {
  napi_value promise;
  if (napi_create_promise(env, &call->deferred, &promise) != napi_ok) {
    delete call;
    return nullptr;
  }
  napi_value name;
  napi_create_string_utf8(env, "offlane.keychainItem", NAPI_AUTO_LENGTH, &name);
  if (napi_create_async_work(env, nullptr, name, execute, complete, call, &call->work) !=
          napi_ok ||
      napi_queue_async_work(env, call->work) != napi_ok) {
    napi_reject_deferred(env, call->deferred, failure(env, errSecInternalError));
    if (call->work) napi_delete_async_work(env, call->work);
    delete call;
  }
  return promise;
}

// Reads one name. It must be a string, short, and plain printable ASCII: a
// NUL would cut it short where the Keychain reads it, and a name that isn't
// exactly what was meant could reach another item.
bool nameArg(napi_env env, napi_value value, std::string *out) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_string) return false;
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok ||
      length == 0 || length > kMaxNameBytes) {
    return false;
  }
  std::string text(length + 1, '\0');
  size_t copied = 0;
  if (napi_get_value_string_utf8(env, value, text.data(), text.size(), &copied) !=
          napi_ok ||
      copied != length) {
    return false;
  }
  text.resize(length);
  for (char c : text) {
    if (c < 0x21 || c > 0x7e) return false;
  }
  *out = std::move(text);
  return true;
}

// Reads a longer text: a path or a code requirement. It must be a string
// and bounded, with no control characters; a path must be absolute.
bool textArg(napi_env env, napi_value value, bool isPath, std::string *out) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_string) return false;
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok ||
      length == 0 || length > kMaxTextBytes) {
    return false;
  }
  std::string text(length + 1, '\0');
  size_t copied = 0;
  if (napi_get_value_string_utf8(env, value, text.data(), text.size(), &copied) !=
          napi_ok ||
      copied != length) {
    return false;
  }
  text.resize(length);
  for (char c : text) {
    unsigned char u = static_cast<unsigned char>(c);
    if (u < 0x20 || u == 0x7f) return false;
    // A requirement is plain ASCII; a path may hold any other character.
    if (!isPath && u > 0x7e) return false;
  }
  if (isPath && text[0] != '/') return false;
  *out = std::move(text);
  return true;
}

bool isUndefined(napi_env env, napi_value value) {
  napi_valuetype type;
  return napi_typeof(env, value, &type) == napi_ok && type == napi_undefined;
}

// Reads the place: null for the login keychain, or an access group's name.
bool placeArg(napi_env env, napi_value value, Call *call) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok) return false;
  if (type == napi_null) {
    call->login = true;
    return true;
  }
  return nameArg(env, value, &call->group);
}

// Reads the programs an item in the login keychain trusts: a short array of
// { path, requirement }.
bool trustedArg(napi_env env, napi_value value, std::vector<Trusted> *out) {
  bool isArray = false;
  if (napi_is_array(env, value, &isArray) != napi_ok || !isArray) return false;
  uint32_t length = 0;
  if (napi_get_array_length(env, value, &length) != napi_ok || length > kMaxTrusted) {
    return false;
  }
  for (uint32_t i = 0; i < length; i++) {
    napi_value entry, path, requirement;
    napi_valuetype type;
    if (napi_get_element(env, value, i, &entry) != napi_ok ||
        napi_typeof(env, entry, &type) != napi_ok || type != napi_object ||
        napi_get_named_property(env, entry, "path", &path) != napi_ok ||
        napi_get_named_property(env, entry, "requirement", &requirement) != napi_ok) {
      return false;
    }
    Trusted app;
    if (!textArg(env, path, true, &app.path) ||
        !textArg(env, requirement, false, &app.requirement)) {
      return false;
    }
    out->push_back(std::move(app));
  }
  return true;
}

bool dataArg(napi_env env, napi_value value, std::vector<uint8_t> *out) {
  bool isBuffer = false;
  if (napi_is_buffer(env, value, &isBuffer) != napi_ok || !isBuffer) return false;
  void *bytes = nullptr;
  size_t length = 0;
  if (napi_get_buffer_info(env, value, &bytes, &length) != napi_ok || length == 0 ||
      length > kMaxDataBytes) {
    return false;
  }
  const uint8_t *from = static_cast<const uint8_t *>(bytes);
  out->assign(from, from + length);
  return true;
}

napi_value refuse(napi_env env, const char *message) {
  napi_throw_type_error(env, nullptr, message);
  return nullptr;
}

// The place and the two names every export but tagOf takes first, read into
// the call.
bool namesArg(napi_env env, size_t argc, napi_value *args, Call *call) {
  return argc >= 3 && placeArg(env, args[0], call) &&
         nameArg(env, args[1], &call->service) && nameArg(env, args[2], &call->account);
}

napi_value Read(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  Call *call = new Call(Kind::Read);
  if (!namesArg(env, argc, args, call)) {
    delete call;
    return refuse(env, "Expected a place, a service and an account.");
  }
  return start(env, call);
}

// In the login keychain an item must say whom it trusts and carry its tag;
// in an access group it can't, as the group decides that.
bool addArgs(napi_env env, size_t argc, napi_value *args, Call *call) {
  if (!namesArg(env, argc, args, call) || argc < 4 || !dataArg(env, args[3], &call->data)) {
    return false;
  }
  if (!call->login) {
    return (argc < 5 || isUndefined(env, args[4])) && (argc < 6 || isUndefined(env, args[5]));
  }
  return argc >= 6 && trustedArg(env, args[4], &call->trusted) &&
         nameArg(env, args[5], &call->tag);
}

napi_value Add(napi_env env, napi_callback_info info) {
  size_t argc = 6;
  napi_value args[6];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  Call *call = new Call(Kind::Add);
  if (!addArgs(env, argc, args, call)) {
    delete call;
    return refuse(env,
                  "Expected a place, a service, an account, the bytes to keep and, in the "
                  "login keychain, whom it trusts and a tag.");
  }
  return start(env, call);
}

napi_value Remove(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  Call *call = new Call(Kind::Remove);
  if (!namesArg(env, argc, args, call)) {
    delete call;
    return refuse(env, "Expected a place, a service and an account.");
  }
  return start(env, call);
}

napi_value TagOf(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  Call *call = new Call(Kind::Tag);
  call->login = true;
  if (argc < 2 || !nameArg(env, args[0], &call->service) ||
      !nameArg(env, args[1], &call->account)) {
    delete call;
    return refuse(env, "Expected a service and an account.");
  }
  return start(env, call);
}

void exportFunction(napi_env env, napi_value exports, const char *name,
                    napi_callback callback) {
  napi_value function;
  napi_create_function(env, name, NAPI_AUTO_LENGTH, callback, nullptr, &function);
  napi_set_named_property(env, exports, name, function);
}

}  // namespace

NAPI_MODULE_INIT() {
  exportFunction(env, exports, "read", Read);
  exportFunction(env, exports, "add", Add);
  exportFunction(env, exports, "remove", Remove);
  exportFunction(env, exports, "tagOf", TagOf);
  return exports;
}
