// SPDX-License-Identifier: GPL-3.0-or-later
// One generic-password item in the data-protection keychain, shared with
// other programs signed by the same team through an access group: the
// group is an App Group the programs' entitlements list, which macOS lets a
// Developer ID program use without a provisioning profile when it starts
// with the team's id. The core keeps the launcher's secret in such an item,
// and Offlane's launcher reads it from there with the same entitlement.
//
// Which group, service and account are named by the caller each time; this
// file only refuses text that isn't short and plain. The item is kept on
// this Mac only (never synced, never moved to another Mac by a backup) and
// is readable once the Mac has been unlocked after starting, as the core may
// start at login before anyone types a password again. The Keychain can be
// slow or wait on securityd, so each call runs on a worker thread and
// answers with a promise.
//
// Exports, each returning a promise:
//   read(group, service, account)         -> Buffer | null (null: no item)
//   add(group, service, account, bytes)   -> true, or false if one is there
//   remove(group, service, account)       -> true, or false if none was there
// Any other answer from the Keychain rejects with an error that carries the
// Keychain's status as `status` and never the item's bytes.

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

enum class Kind { Read, Add, Remove };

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
  std::string group;
  std::string service;
  std::string account;
  // What add puts in the item, or what read found there.
  std::vector<uint8_t> data;

  // Filled in by the worker.
  OSStatus status = errSecSuccess;
};

CFStringRef cfString(const std::string &text) {
  return CFStringCreateWithBytes(nullptr, reinterpret_cast<const UInt8 *>(text.data()),
                                 static_cast<CFIndex>(text.size()),
                                 kCFStringEncodingUTF8, false);
}

// The attributes that name the item: its class, group, service and account,
// always in the data-protection keychain, never the old file-based one.
CFMutableDictionaryRef queryOf(const Call *call) {
  CFMutableDictionaryRef query = CFDictionaryCreateMutable(
      nullptr, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
  if (!query) return nullptr;
  CFStringRef group = cfString(call->group);
  CFStringRef service = cfString(call->service);
  CFStringRef account = cfString(call->account);
  if (!group || !service || !account) {
    if (group) CFRelease(group);
    if (service) CFRelease(service);
    if (account) CFRelease(account);
    CFRelease(query);
    return nullptr;
  }
  CFDictionarySetValue(query, kSecClass, kSecClassGenericPassword);
  CFDictionarySetValue(query, kSecAttrAccessGroup, group);
  CFDictionarySetValue(query, kSecAttrService, service);
  CFDictionarySetValue(query, kSecAttrAccount, account);
  CFDictionarySetValue(query, kSecUseDataProtectionKeychain, kCFBooleanTrue);
  CFRelease(group);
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

void addItem(Call *call, CFMutableDictionaryRef query) {
  CFDataRef data = CFDataCreate(nullptr, call->data.data(),
                                static_cast<CFIndex>(call->data.size()));
  if (!data) {
    call->status = errSecAllocate;
    return;
  }
  CFDictionarySetValue(query, kSecValueData, data);
  CFDictionarySetValue(query, kSecAttrAccessible,
                       kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly);
  CFDictionarySetValue(query, kSecAttrSynchronizable, kCFBooleanFalse);
  CFStringRef label = cfString(call->service);
  if (label) {
    CFDictionarySetValue(query, kSecAttrLabel, label);
    CFRelease(label);
  }
  call->status = SecItemAdd(query, nullptr);
  CFRelease(data);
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
  }
  return nullptr;
}

// An error that says what failed in plain words and carries the Keychain's
// status, which is a number and never anything of the item.
napi_value failure(napi_env env, OSStatus status) {
  napi_value message, error, code;
  napi_create_string_utf8(env, "The Keychain couldn't do what was asked.",
                          NAPI_AUTO_LENGTH, &message);
  napi_create_error(env, nullptr, message, &error);
  napi_create_int32(env, status, &code);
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

// The three names every export takes first, read into the call.
bool namesArg(napi_env env, size_t argc, napi_value *args, Call *call) {
  return argc >= 3 && nameArg(env, args[0], &call->group) &&
         nameArg(env, args[1], &call->service) && nameArg(env, args[2], &call->account);
}

napi_value Read(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  Call *call = new Call(Kind::Read);
  if (!namesArg(env, argc, args, call)) {
    delete call;
    return refuse(env, "Expected a group, a service and an account.");
  }
  return start(env, call);
}

napi_value Add(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  Call *call = new Call(Kind::Add);
  if (!namesArg(env, argc, args, call) || argc < 4 || !dataArg(env, args[3], &call->data)) {
    delete call;
    return refuse(env, "Expected a group, a service, an account and the bytes to keep.");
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
    return refuse(env, "Expected a group, a service and an account.");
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
  return exports;
}
