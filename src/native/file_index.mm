// SPDX-License-Identifier: GPL-3.0-or-later
// What the file index's own process needs from macOS, and nothing else: it
// is loaded there alone, never in the core (src/native/fileIndex.ts).
//
// - Reading a folder whole in a few calls (getattrlistbulk), each thing in
//   it with its name, whether it is a folder, and when it last changed,
//   rather than asking after each file on its own. macOS 15 has been seen
//   to give some names twice, so each name is kept once. Read on a worker
//   thread, so the process keeps answering the core meanwhile.
// - Hearing of each change in the folders looked in (FSEvents), carrying on
//   from the number of the last change the index wrote, so that what
//   changed while it was stopped is told first.
// - The number of the latest change on this Mac, and the identity of the
//   volume a folder is on, which says whether those numbers still apply.
// - Asking macOS to put the process's disk reads and writes behind every
//   other program's.
// - Keeping the index's files out of Time Machine: they are made again
//   from the disk.
//
// Exports:
//   readFolder(path)            -> Promise of [name, folder, mtimeMs | null][],
//                                  or 'gone', 'unreadable', or 'failed' when
//                                  the call itself failed (then the caller
//                                  reads the folder the slower way)
//   latestEventId()             -> number
//   volumeId(path)              -> string | null
//   watchEvents(paths, since, latencyMs, heard)
//                               -> a number to stop it by, or null; `since`
//                                  null means from now. `heard` is called
//                                  with [path, flags, id][]
//   unwatchEvents(handle)       -> undefined
//   throttleDisk()              -> whether macOS took it
//   excludeFromBackup(path)     -> whether macOS took it
// Every argument is checked; a wrong one throws a TypeError.

#import <Foundation/Foundation.h>

#include <CoreServices/CoreServices.h>
#include <dispatch/dispatch.h>
#include <fcntl.h>
#include <node_api.h>
#include <sys/attr.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/vnode.h>
#include <unistd.h>

#include <cerrno>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <map>
#include <string>
#include <unordered_set>
#include <vector>

namespace {

// A path longer than macOS allows is a mistake, refused before it reaches
// the system.
constexpr size_t kMaxPathBytes = 1024;
// The most folders one stream watches: the home folder and those added.
constexpr uint32_t kMaxWatched = 64;
// The space each bulk read fills: a few hundred entries at a time.
constexpr size_t kBufferBytes = 256 * 1024;
// The largest change number that a JavaScript number holds exactly.
constexpr double kMaxSafe = 9007199254740991.0;

napi_value Undefined(napi_env env) {
  napi_value value;
  napi_get_undefined(env, &value);
  return value;
}

napi_value Null(napi_env env) {
  napi_value value;
  napi_get_null(env, &value);
  return value;
}

napi_value Bool(napi_env env, bool on) {
  napi_value value;
  napi_get_boolean(env, on, &value);
  return value;
}

napi_value Refuse(napi_env env, const char *why) {
  napi_throw_type_error(env, nullptr, why);
  return nullptr;
}

// A path argument: an absolute path, short, with no NUL in it.
bool PathArg(napi_env env, napi_value value, std::string *out) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_string) {
    return false;
  }
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok ||
      length == 0 || length > kMaxPathBytes) {
    return false;
  }
  std::string text(length, '\0');
  size_t copied = 0;
  if (napi_get_value_string_utf8(env, value, text.data(), length + 1,
                                 &copied) != napi_ok ||
      copied != length) {
    return false;
  }
  if (text[0] != '/' || text.find('\0') != std::string::npos) return false;
  *out = std::move(text);
  return true;
}

// ---- Reading a folder ----------------------------------------------------

struct Entry {
  std::string name;
  bool folder;
  bool timed;
  double mtimeMs;
};

enum class Outcome { Read, Gone, Unreadable, Failed };

struct ReadCall {
  napi_async_work work = nullptr;
  napi_deferred deferred = nullptr;
  std::string path;
  std::vector<Entry> entries;
  Outcome outcome = Outcome::Failed;
};

template <typename T>
T Take(const char *at) {
  T value;
  std::memcpy(&value, at, sizeof(T));
  return value;
}

Outcome ReadWhole(const std::string &path, std::vector<Entry> *entries) {
  int fd = open(path.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (fd < 0) {
    if (errno == ENOENT || errno == ENOTDIR) return Outcome::Gone;
    if (errno == EACCES || errno == EPERM) return Outcome::Unreadable;
    return Outcome::Failed;
  }
  struct attrlist wanted;
  std::memset(&wanted, 0, sizeof(wanted));
  wanted.bitmapcount = ATTR_BIT_MAP_COUNT;
  wanted.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME |
                      ATTR_CMN_ERROR | ATTR_CMN_OBJTYPE | ATTR_CMN_MODTIME;
  std::vector<char> buffer(kBufferBytes);
  std::unordered_set<std::string> seen;
  Outcome outcome = Outcome::Read;
  for (;;) {
    int count = getattrlistbulk(fd, &wanted, buffer.data(), buffer.size(), 0);
    if (count == 0) break;
    if (count < 0) {
      if (errno == EINTR) continue;
      // Refused part way, or a disk that doesn't do bulk reads: the caller
      // reads it the slower way, whole.
      outcome = (errno == EACCES || errno == EPERM) ? Outcome::Unreadable
                                                    : Outcome::Failed;
      break;
    }
    const char *entry = buffer.data();
    const char *end = buffer.data() + buffer.size();
    for (int at = 0; at < count; at++) {
      if (entry + sizeof(uint32_t) > end) break;
      uint32_t length = Take<uint32_t>(entry);
      if (length < sizeof(uint32_t) + sizeof(attribute_set_t) ||
          entry + length > end) {
        outcome = Outcome::Failed;
        break;
      }
      const char *field = entry + sizeof(uint32_t);
      attribute_set_t returned = Take<attribute_set_t>(field);
      field += sizeof(attribute_set_t);
      // The error, when asked for, comes straight after what was returned.
      if (returned.commonattr & ATTR_CMN_ERROR) field += sizeof(uint32_t);
      std::string name;
      if (returned.commonattr & ATTR_CMN_NAME) {
        attrreference_t ref = Take<attrreference_t>(field);
        const char *text = field + ref.attr_dataoffset;
        if (ref.attr_length > 0 && text >= entry &&
            text + ref.attr_length <= entry + length) {
          name.assign(text, strnlen(text, ref.attr_length));
        }
        field += sizeof(attrreference_t);
      }
      fsobj_type_t type = VNON;
      if (returned.commonattr & ATTR_CMN_OBJTYPE) {
        type = Take<fsobj_type_t>(field);
        field += sizeof(fsobj_type_t);
      }
      bool timed = false;
      double mtimeMs = 0;
      if (returned.commonattr & ATTR_CMN_MODTIME) {
        struct timespec when = Take<struct timespec>(field);
        field += sizeof(struct timespec);
        timed = true;
        mtimeMs = static_cast<double>(when.tv_sec) * 1000.0 +
                  static_cast<double>(when.tv_nsec) / 1e6;
      }
      entry += length;
      if (name.empty() || name == "." || name == "..") continue;
      if (name.find('/') != std::string::npos) continue;
      // Each name once: macOS 15 has been seen to give some twice.
      if (!seen.insert(name).second) continue;
      // Only a real folder is one: a link to a folder is a file here, and
      // never followed.
      entries->push_back({std::move(name), type == VDIR, timed, mtimeMs});
    }
    if (outcome != Outcome::Read) break;
  }
  close(fd);
  if (outcome != Outcome::Read) entries->clear();
  return outcome;
}

void ReadExecute(napi_env, void *data) {
  ReadCall *call = static_cast<ReadCall *>(data);
  call->outcome = ReadWhole(call->path, &call->entries);
}

napi_value OutcomeText(napi_env env, Outcome outcome) {
  const char *text = outcome == Outcome::Gone         ? "gone"
                     : outcome == Outcome::Unreadable ? "unreadable"
                                                      : "failed";
  napi_value value;
  napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, &value);
  return value;
}

void ReadComplete(napi_env env, napi_status status, void *data) {
  ReadCall *call = static_cast<ReadCall *>(data);
  napi_value answer = nullptr;
  if (status != napi_ok || call->outcome != Outcome::Read) {
    answer = OutcomeText(env, status != napi_ok ? Outcome::Failed
                                                : call->outcome);
  } else if (napi_create_array_with_length(env, call->entries.size(),
                                           &answer) == napi_ok) {
    uint32_t index = 0;
    for (const Entry &one : call->entries) {
      napi_value row, name, folder, mtime;
      napi_create_array_with_length(env, 3, &row);
      napi_create_string_utf8(env, one.name.data(), one.name.size(), &name);
      napi_get_boolean(env, one.folder, &folder);
      if (one.timed) {
        napi_create_double(env, one.mtimeMs, &mtime);
      } else {
        napi_get_null(env, &mtime);
      }
      napi_set_element(env, row, 0, name);
      napi_set_element(env, row, 1, folder);
      napi_set_element(env, row, 2, mtime);
      napi_set_element(env, answer, index++, row);
    }
  } else {
    answer = OutcomeText(env, Outcome::Failed);
  }
  napi_resolve_deferred(env, call->deferred, answer);
  napi_delete_async_work(env, call->work);
  delete call;
}

napi_value ReadFolder(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  ReadCall *call = new ReadCall();
  if (argc < 1 || !PathArg(env, args[0], &call->path)) {
    delete call;
    return Refuse(env, "Expected an absolute path.");
  }
  napi_value promise, name;
  if (napi_create_promise(env, &call->deferred, &promise) != napi_ok) {
    delete call;
    return nullptr;
  }
  napi_create_string_utf8(env, "fileIndex.readFolder", NAPI_AUTO_LENGTH, &name);
  if (napi_create_async_work(env, nullptr, name, ReadExecute, ReadComplete,
                             call, &call->work) != napi_ok ||
      napi_queue_async_work(env, call->work) != napi_ok) {
    napi_resolve_deferred(env, call->deferred, OutcomeText(env, Outcome::Failed));
    if (call->work) napi_delete_async_work(env, call->work);
    delete call;
  }
  return promise;
}

// ---- Hearing of changes ---------------------------------------------------

struct Event {
  std::string path;
  uint32_t flags;
  uint64_t id;
};

struct Stream {
  uint32_t handle = 0;
  FSEventStreamRef stream = nullptr;
  dispatch_queue_t queue = nullptr;
  napi_threadsafe_function heard = nullptr;
};

// Every stream running, by the number JavaScript stops it by. Touched only
// on JavaScript's thread.
std::map<uint32_t, Stream *> streams;
uint32_t nextHandle = 1;

// Runs on the stream's own queue: the changes are copied and handed to
// JavaScript's thread.
void Heard(ConstFSEventStreamRef, void *info, size_t count, void *paths,
           const FSEventStreamEventFlags flags[],
           const FSEventStreamEventId ids[]) {
  Stream *stream = static_cast<Stream *>(info);
  char **names = static_cast<char **>(paths);
  auto *batch = new std::vector<Event>();
  batch->reserve(count);
  for (size_t at = 0; at < count; at++) {
    batch->push_back({names[at] ? names[at] : "", flags[at], ids[at]});
  }
  if (napi_call_threadsafe_function(stream->heard, batch,
                                    napi_tsfn_nonblocking) != napi_ok) {
    delete batch;
  }
}

// On JavaScript's thread: calls `heard` with the changes. With no `env`,
// the stream is being let go of, and the changes are only freed.
void CallHeard(napi_env env, napi_value heard, void *, void *data) {
  auto *batch = static_cast<std::vector<Event> *>(data);
  if (env != nullptr && heard != nullptr) {
    napi_value list;
    if (napi_create_array_with_length(env, batch->size(), &list) == napi_ok) {
      uint32_t index = 0;
      for (const Event &one : *batch) {
        napi_value row, path, flags, id;
        napi_create_array_with_length(env, 3, &row);
        napi_create_string_utf8(env, one.path.data(), one.path.size(), &path);
        napi_create_uint32(env, one.flags, &flags);
        napi_create_double(env, static_cast<double>(one.id), &id);
        napi_set_element(env, row, 0, path);
        napi_set_element(env, row, 1, flags);
        napi_set_element(env, row, 2, id);
        napi_set_element(env, list, index++, row);
      }
      // `heard` catches what it throws (src/native/fileIndex.ts).
      napi_value result;
      napi_call_function(env, Undefined(env), heard, 1, &list, &result);
    }
  }
  delete batch;
}

// Stops a stream and lets go of it. The stream's queue is waited on, so no
// change is being handed over as it goes.
void Stop(Stream *stream) {
  if (stream->stream) {
    FSEventStreamRef ref = stream->stream;
    dispatch_sync(stream->queue, ^{
      FSEventStreamStop(ref);
      FSEventStreamInvalidate(ref);
      FSEventStreamRelease(ref);
    });
    stream->stream = nullptr;
  }
  if (stream->heard) {
    napi_release_threadsafe_function(stream->heard, napi_tsfn_abort);
    stream->heard = nullptr;
  }
  stream->queue = nullptr;
  delete stream;
}

void StopAll(void *) {
  for (auto &running : streams) Stop(running.second);
  streams.clear();
}

napi_value WatchEvents(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 4) return Refuse(env, "Expected paths, since, latency and heard.");
  bool isArray = false;
  uint32_t count = 0;
  if (napi_is_array(env, args[0], &isArray) != napi_ok || !isArray ||
      napi_get_array_length(env, args[0], &count) != napi_ok || count == 0 ||
      count > kMaxWatched) {
    return Refuse(env, "Expected the folders to watch.");
  }
  std::vector<std::string> paths;
  for (uint32_t at = 0; at < count; at++) {
    napi_value one;
    std::string path;
    if (napi_get_element(env, args[0], at, &one) != napi_ok ||
        !PathArg(env, one, &path)) {
      return Refuse(env, "Expected the folders to watch.");
    }
    paths.push_back(std::move(path));
  }
  FSEventStreamEventId since = kFSEventStreamEventIdSinceNow;
  napi_valuetype type;
  napi_typeof(env, args[1], &type);
  if (type == napi_number) {
    double value = 0;
    napi_get_value_double(env, args[1], &value);
    if (!(value >= 0 && value <= kMaxSafe) || std::floor(value) != value) {
      return Refuse(env, "Expected a change number.");
    }
    since = static_cast<FSEventStreamEventId>(value);
  } else if (type != napi_null) {
    return Refuse(env, "Expected a change number.");
  }
  double latencyMs = 0;
  napi_typeof(env, args[2], &type);
  if (type != napi_number ||
      napi_get_value_double(env, args[2], &latencyMs) != napi_ok ||
      !(latencyMs >= 0 && latencyMs <= 60000)) {
    return Refuse(env, "Expected a latency.");
  }
  napi_typeof(env, args[3], &type);
  if (type != napi_function) return Refuse(env, "Expected a function.");

  Stream *stream = new Stream();
  napi_value name;
  napi_create_string_utf8(env, "fileIndex.heard", NAPI_AUTO_LENGTH, &name);
  if (napi_create_threadsafe_function(env, args[3], nullptr, name, 0, 1,
                                      nullptr, nullptr, nullptr, CallHeard,
                                      &stream->heard) != napi_ok) {
    delete stream;
    return Null(env);
  }
  // Hearing of changes never keeps the process from ending.
  napi_unref_threadsafe_function(env, stream->heard);

  CFMutableArrayRef list =
      CFArrayCreateMutable(kCFAllocatorDefault, count, &kCFTypeArrayCallBacks);
  for (const std::string &path : paths) {
    CFStringRef text = CFStringCreateWithCString(kCFAllocatorDefault,
                                                 path.c_str(),
                                                 kCFStringEncodingUTF8);
    if (text) {
      CFArrayAppendValue(list, text);
      CFRelease(text);
    }
  }
  FSEventStreamContext context;
  std::memset(&context, 0, sizeof(context));
  context.info = stream;
  // File by file, told when a folder watched itself moves, and never of the
  // index's own writes.
  FSEventStreamCreateFlags flags = kFSEventStreamCreateFlagFileEvents |
                                   kFSEventStreamCreateFlagWatchRoot |
                                   kFSEventStreamCreateFlagIgnoreSelf;
  if (CFArrayGetCount(list) == static_cast<CFIndex>(count)) {
    stream->stream = FSEventStreamCreate(kCFAllocatorDefault, Heard, &context,
                                         list, since, latencyMs / 1000.0,
                                         flags);
  }
  CFRelease(list);
  if (!stream->stream) {
    Stop(stream);
    return Null(env);
  }
  stream->queue = dispatch_queue_create("app.offlane.file-index.events",
                                        DISPATCH_QUEUE_SERIAL);
  FSEventStreamSetDispatchQueue(stream->stream, stream->queue);
  if (!FSEventStreamStart(stream->stream)) {
    Stop(stream);
    return Null(env);
  }
  stream->handle = nextHandle++;
  streams[stream->handle] = stream;
  napi_value handle;
  napi_create_uint32(env, stream->handle, &handle);
  return handle;
}

napi_value UnwatchEvents(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  uint32_t handle = 0;
  if (argc < 1 || napi_get_value_uint32(env, args[0], &handle) != napi_ok) {
    return Refuse(env, "Expected a number.");
  }
  auto found = streams.find(handle);
  if (found != streams.end()) {
    Stream *stream = found->second;
    streams.erase(found);
    Stop(stream);
  }
  return Undefined(env);
}

napi_value LatestEventId(napi_env env, napi_callback_info) {
  napi_value value;
  napi_create_double(env, static_cast<double>(FSEventsGetCurrentEventId()),
                     &value);
  return value;
}

napi_value VolumeId(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  std::string path;
  if (argc < 1 || !PathArg(env, args[0], &path)) {
    return Refuse(env, "Expected an absolute path.");
  }
  struct stat onDisk;
  if (stat(path.c_str(), &onDisk) != 0) return Null(env);
  CFUUIDRef uuid = FSEventsCopyUUIDForDevice(onDisk.st_dev);
  if (!uuid) return Null(env);
  CFStringRef text = CFUUIDCreateString(kCFAllocatorDefault, uuid);
  CFRelease(uuid);
  if (!text) return Null(env);
  char bytes[64];
  bool ok = CFStringGetCString(text, bytes, sizeof(bytes),
                               kCFStringEncodingUTF8);
  CFRelease(text);
  if (!ok) return Null(env);
  napi_value value;
  napi_create_string_utf8(env, bytes, NAPI_AUTO_LENGTH, &value);
  return value;
}

napi_value ThrottleDisk(napi_env env, napi_callback_info) {
  return Bool(env, setiopolicy_np(IOPOL_TYPE_DISK, IOPOL_SCOPE_PROCESS,
                                  IOPOL_THROTTLE) == 0);
}

napi_value ExcludeFromBackup(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  std::string path;
  if (argc < 1 || !PathArg(env, args[0], &path)) {
    return Refuse(env, "Expected an absolute path.");
  }
  bool done = false;
  @autoreleasepool {
    NSString *text = [NSString stringWithUTF8String:path.c_str()];
    if (text) {
      NSURL *url = [NSURL fileURLWithPath:text];
      done = [url setResourceValue:@YES
                            forKey:NSURLIsExcludedFromBackupKey
                             error:nullptr];
    }
  }
  return Bool(env, done);
}

void Export(napi_env env, napi_value exports, const char *name,
            napi_callback callback) {
  napi_value function;
  napi_create_function(env, name, NAPI_AUTO_LENGTH, callback, nullptr,
                       &function);
  napi_set_named_property(env, exports, name, function);
}

}  // namespace

NAPI_MODULE_INIT() {
  Export(env, exports, "readFolder", ReadFolder);
  Export(env, exports, "latestEventId", LatestEventId);
  Export(env, exports, "volumeId", VolumeId);
  Export(env, exports, "watchEvents", WatchEvents);
  Export(env, exports, "unwatchEvents", UnwatchEvents);
  Export(env, exports, "throttleDisk", ThrottleDisk);
  Export(env, exports, "excludeFromBackup", ExcludeFromBackup);
  // Every stream is stopped as the process ends, before Node goes.
  napi_add_env_cleanup_hook(env, StopAll, nullptr);
  return exports;
}
