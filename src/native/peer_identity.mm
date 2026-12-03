// SPDX-License-Identifier: GPL-3.0-or-later
// Who is on the other end of a connected Unix socket, and whether their code
// is signed as one of Offlane's own programs. The kernel's audit token for
// the peer names one process occurrence, so a process id that is reused can't
// pass for the one checked. The token is read at once, on the calling thread,
// while the descriptor is certainly still the socket asked about; looking up
// and checking the code's signature can take a quarter of a second the first
// time, so that part runs on a worker thread and the answer comes back as a
// promise. A peer is never looked up by its process id alone.
//
// Exports, each returning a promise:
//   peerOf(fd, requirements?) -> { uid, pid, pidversion, valid, status,
//                                  team?, id?, passes } | null
//   check(fd, requirement)    -> boolean
//   self()                    -> { valid, status, team?, id? } | null
//   checkSelf(requirement)    -> boolean
// `passes` holds, for each requirement given, whether the peer's code met it.
// Null means there was no peer token or no code to look at.

#include <node_api.h>

#include <bsm/libbsm.h>
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <sys/socket.h>
#include <sys/un.h>

#include <cstring>
#include <string>
#include <vector>

namespace {

// A requirement is a short line of text; anything longer is a mistake, and a
// limit keeps a careless caller from handing a worker megabytes to parse.
constexpr size_t kMaxRequirementBytes = 4096;
// The core checks a peer against two requirements, three at most later on.
constexpr uint32_t kMaxRequirements = 8;

enum class Kind { Peer, Check, Self, CheckSelf };

// One lookup, handed from the calling thread to a worker and back. The worker
// touches only this and the Security framework, never Node-API.
struct Lookup {
  explicit Lookup(Kind of) : kind(of) {}
  Kind kind;
  napi_async_work work = nullptr;
  napi_deferred deferred = nullptr;
  audit_token_t token{};
  std::vector<std::string> requirements;

  // Filled in by the worker.
  bool found = false;
  OSStatus status = errSecSuccess;
  bool valid = false;
  bool hasTeam = false;
  bool hasId = false;
  std::string team;
  std::string id;
  std::vector<bool> passes;
};

bool tokenOf(int fd, audit_token_t *token) {
  socklen_t len = sizeof(*token);
  return getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, token, &len) == 0 &&
         len == sizeof(*token);
}

// The running code behind an audit token. Only the token is given, never a
// process id, so the answer is about the process that holds the token.
OSStatus codeOf(const audit_token_t *token, SecCodeRef *code) {
  CFDataRef data = CFDataCreate(nullptr, reinterpret_cast<const UInt8 *>(token),
                                sizeof(*token));
  if (!data) return errSecAllocate;
  const void *keys[] = {kSecGuestAttributeAudit};
  const void *values[] = {data};
  CFDictionaryRef attributes =
      CFDictionaryCreate(nullptr, keys, values, 1, &kCFTypeDictionaryKeyCallBacks,
                         &kCFTypeDictionaryValueCallBacks);
  CFRelease(data);
  if (!attributes) return errSecAllocate;
  OSStatus status =
      SecCodeCopyGuestWithAttributes(nullptr, attributes, kSecCSDefaultFlags, code);
  CFRelease(attributes);
  return status;
}

bool copyString(CFDictionaryRef dict, CFStringRef key, std::string *out) {
  CFTypeRef value = CFDictionaryGetValue(dict, key);
  if (!value || CFGetTypeID(value) != CFStringGetTypeID()) return false;
  char buffer[256];
  if (!CFStringGetCString(static_cast<CFStringRef>(value), buffer, sizeof buffer,
                          kCFStringEncodingUTF8)) {
    return false;
  }
  *out = buffer;
  return true;
}

// The team and identifier the code was signed with, for the core's own
// requirements and for its log. Whether to trust them is decided only by a
// requirement check, never by these strings.
void readSigning(SecCodeRef code, Lookup *lookup) {
  SecStaticCodeRef staticCode = nullptr;
  if (SecCodeCopyStaticCode(code, kSecCSDefaultFlags, &staticCode) != errSecSuccess) {
    return;
  }
  CFDictionaryRef info = nullptr;
  if (SecCodeCopySigningInformation(staticCode, kSecCSSigningInformation, &info) ==
          errSecSuccess &&
      info) {
    lookup->hasTeam = copyString(info, kSecCodeInfoTeamIdentifier, &lookup->team);
    lookup->hasId = copyString(info, kSecCodeInfoIdentifier, &lookup->id);
    CFRelease(info);
  }
  CFRelease(staticCode);
}

// Whether the code meets the requirement. A requirement that doesn't parse
// counts as not met, so a mistake in one can only ever refuse.
bool meets(SecCodeRef code, const std::string &text) {
  CFStringRef string = CFStringCreateWithCString(nullptr, text.c_str(),
                                                 kCFStringEncodingUTF8);
  if (!string) return false;
  SecRequirementRef requirement = nullptr;
  OSStatus status =
      SecRequirementCreateWithString(string, kSecCSDefaultFlags, &requirement);
  CFRelease(string);
  if (status != errSecSuccess || !requirement) return false;
  status = SecCodeCheckValidity(code, kSecCSDefaultFlags, requirement);
  CFRelease(requirement);
  return status == errSecSuccess;
}

void execute(napi_env, void *data) {
  Lookup *lookup = static_cast<Lookup *>(data);
  SecCodeRef code = nullptr;
  if (lookup->kind == Kind::Self || lookup->kind == Kind::CheckSelf) {
    lookup->status = SecCodeCopySelf(kSecCSDefaultFlags, &code);
  } else {
    lookup->status = codeOf(&lookup->token, &code);
  }
  lookup->passes.assign(lookup->requirements.size(), false);
  if (lookup->status != errSecSuccess || !code) {
    if (code) CFRelease(code);
    return;
  }
  lookup->found = true;
  lookup->valid = SecCodeCheckValidity(code, kSecCSDefaultFlags, nullptr) == errSecSuccess;
  if (lookup->kind == Kind::Peer || lookup->kind == Kind::Self) readSigning(code, lookup);
  for (size_t i = 0; i < lookup->requirements.size(); i++) {
    lookup->passes[i] = meets(code, lookup->requirements[i]);
  }
  CFRelease(code);
}

void set(napi_env env, napi_value object, const char *key, napi_value value) {
  napi_set_named_property(env, object, key, value);
}

napi_value number(napi_env env, double value) {
  napi_value out;
  napi_create_double(env, value, &out);
  return out;
}

napi_value boolean(napi_env env, bool value) {
  napi_value out;
  napi_get_boolean(env, value, &out);
  return out;
}

napi_value string(napi_env env, const std::string &value) {
  napi_value out;
  napi_create_string_utf8(env, value.c_str(), value.size(), &out);
  return out;
}

napi_value null(napi_env env) {
  napi_value out;
  napi_get_null(env, &out);
  return out;
}

napi_value answerOf(napi_env env, const Lookup *lookup) {
  switch (lookup->kind) {
    case Kind::Check:
    case Kind::CheckSelf:
      return boolean(env, lookup->found && !lookup->passes.empty() && lookup->passes[0]);
    case Kind::Peer:
    case Kind::Self:
      break;
  }
  if (!lookup->found) return null(env);
  napi_value out;
  napi_create_object(env, &out);
  if (lookup->kind == Kind::Peer) {
    set(env, out, "uid", number(env, audit_token_to_euid(lookup->token)));
    set(env, out, "pid", number(env, audit_token_to_pid(lookup->token)));
    set(env, out, "pidversion", number(env, audit_token_to_pidversion(lookup->token)));
  }
  set(env, out, "valid", boolean(env, lookup->valid));
  set(env, out, "status", number(env, lookup->status));
  if (lookup->hasTeam) set(env, out, "team", string(env, lookup->team));
  if (lookup->hasId) set(env, out, "id", string(env, lookup->id));
  if (lookup->kind == Kind::Peer) {
    napi_value passes;
    napi_create_array_with_length(env, lookup->passes.size(), &passes);
    for (size_t i = 0; i < lookup->passes.size(); i++) {
      napi_set_element(env, passes, static_cast<uint32_t>(i), boolean(env, lookup->passes[i]));
    }
    set(env, out, "passes", passes);
  }
  return out;
}

void complete(napi_env env, napi_status status, void *data) {
  Lookup *lookup = static_cast<Lookup *>(data);
  if (status == napi_ok) {
    napi_resolve_deferred(env, lookup->deferred, answerOf(env, lookup));
  } else {
    napi_value message, error;
    napi_create_string_utf8(env, "The peer couldn't be looked up.", NAPI_AUTO_LENGTH,
                            &message);
    napi_create_error(env, nullptr, message, &error);
    napi_reject_deferred(env, lookup->deferred, error);
  }
  napi_delete_async_work(env, lookup->work);
  delete lookup;
}

// Queues the lookup and gives its promise. The lookup is owned by the work
// from here on, or freed at once if it couldn't be queued.
napi_value start(napi_env env, Lookup *lookup) {
  napi_value promise;
  if (napi_create_promise(env, &lookup->deferred, &promise) != napi_ok) {
    delete lookup;
    return nullptr;
  }
  napi_value name;
  napi_create_string_utf8(env, "offlane.peerIdentity", NAPI_AUTO_LENGTH, &name);
  if (napi_create_async_work(env, nullptr, name, execute, complete, lookup,
                             &lookup->work) != napi_ok ||
      napi_queue_async_work(env, lookup->work) != napi_ok) {
    napi_value message, error;
    napi_create_string_utf8(env, "The peer couldn't be looked up.", NAPI_AUTO_LENGTH,
                            &message);
    napi_create_error(env, nullptr, message, &error);
    napi_reject_deferred(env, lookup->deferred, error);
    if (lookup->work) napi_delete_async_work(env, lookup->work);
    delete lookup;
  }
  return promise;
}

// A promise that is already settled with the lookup's empty answer, for a
// socket with no peer token.
napi_value settled(napi_env env, Lookup *lookup) {
  napi_value promise;
  napi_deferred deferred;
  napi_create_promise(env, &deferred, &promise);
  napi_resolve_deferred(env, deferred, answerOf(env, lookup));
  delete lookup;
  return promise;
}

bool fdArg(napi_env env, napi_value value, int *fd) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_number) return false;
  double number;
  if (napi_get_value_double(env, value, &number) != napi_ok) return false;
  if (!(number >= 0 && number <= INT32_MAX) || number != static_cast<int>(number)) {
    return false;
  }
  *fd = static_cast<int>(number);
  return true;
}

// Reads one requirement's text. It must be a string, short, and free of NUL
// bytes: a NUL would cut the text short where Security reads it, and a cut
// requirement could ask for less than the whole one.
bool requirementArg(napi_env env, napi_value value, std::string *out) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_string) return false;
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok ||
      length == 0 || length > kMaxRequirementBytes) {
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
  if (std::strlen(text.c_str()) != length) return false;
  *out = std::move(text);
  return true;
}

bool requirementsArg(napi_env env, napi_value value, std::vector<std::string> *out) {
  bool isArray = false;
  if (napi_is_array(env, value, &isArray) != napi_ok || !isArray) return false;
  uint32_t count = 0;
  if (napi_get_array_length(env, value, &count) != napi_ok || count > kMaxRequirements) {
    return false;
  }
  for (uint32_t i = 0; i < count; i++) {
    napi_value item;
    std::string text;
    if (napi_get_element(env, value, i, &item) != napi_ok ||
        !requirementArg(env, item, &text)) {
      return false;
    }
    out->push_back(std::move(text));
  }
  return true;
}

napi_value refuse(napi_env env, const char *message) {
  napi_throw_type_error(env, nullptr, message);
  return nullptr;
}

napi_value PeerOf(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  int fd = -1;
  if (argc < 1 || !fdArg(env, args[0], &fd)) return refuse(env, "Expected a socket.");
  Lookup *lookup = new Lookup(Kind::Peer);
  if (argc >= 2) {
    napi_valuetype type;
    napi_typeof(env, args[1], &type);
    if (type != napi_undefined && !requirementsArg(env, args[1], &lookup->requirements)) {
      delete lookup;
      return refuse(env, "Expected a list of requirements.");
    }
  }
  if (!tokenOf(fd, &lookup->token)) return settled(env, lookup);
  return start(env, lookup);
}

napi_value Check(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  int fd = -1;
  std::string text;
  if (argc < 2 || !fdArg(env, args[0], &fd) || !requirementArg(env, args[1], &text)) {
    return refuse(env, "Expected a socket and a requirement.");
  }
  Lookup *lookup = new Lookup(Kind::Check);
  lookup->requirements.push_back(std::move(text));
  if (!tokenOf(fd, &lookup->token)) return settled(env, lookup);
  return start(env, lookup);
}

napi_value Self(napi_env env, napi_callback_info) {
  return start(env, new Lookup(Kind::Self));
}

napi_value CheckSelf(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  std::string text;
  if (argc < 1 || !requirementArg(env, args[0], &text)) {
    return refuse(env, "Expected a requirement.");
  }
  Lookup *lookup = new Lookup(Kind::CheckSelf);
  lookup->requirements.push_back(std::move(text));
  return start(env, lookup);
}

void exportFunction(napi_env env, napi_value exports, const char *name,
                    napi_callback callback) {
  napi_value function;
  napi_create_function(env, name, NAPI_AUTO_LENGTH, callback, nullptr, &function);
  set(env, exports, name, function);
}

}  // namespace

NAPI_MODULE_INIT() {
  exportFunction(env, exports, "peerOf", PeerOf);
  exportFunction(env, exports, "check", Check);
  exportFunction(env, exports, "self", Self);
  exportFunction(env, exports, "checkSelf", CheckSelf);
  return exports;
}
