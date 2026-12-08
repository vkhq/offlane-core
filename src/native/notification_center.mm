// SPDX-License-Identifier: GPL-3.0-or-later
// Dismiss All Notifications' part of the native module: Notification
// Center's windows read through Accessibility, as a tree of each element's
// role, subrole, description and action names, and one action pressed on
// the element at a path of child places. Which element is a notification
// and which action closes it are decided in shared/launcher/
// notificationCenter.ts, which checks the tree as macOS lays it out now:
// another app wrote all of it, and a new macOS may lay it out otherwise.
// Both ask another process and wait for its answers, so both are done on a
// worker thread. Built into launcher_native.node with launcher_native.mm,
// which registers it.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#include <node_api.h>

#include <string>
#include <vector>

namespace {

// How deep and how much of the tree is read: a few notifications on screen
// are far less.
constexpr int kMaxDepth = 12;
constexpr size_t kMaxNodes = 600;
// How long one question to Notification Center may take.
constexpr float kAskSeconds = 0.25f;

NSString *const kNotificationCenter = @"com.apple.notificationcenterui";

struct Node {
  std::string role, subrole, description;
  std::vector<std::string> actions;
  std::vector<size_t> children;
};

napi_value NoteNull(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }
napi_value NoteBool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }
napi_value NoteStr(napi_env env, const std::string &s) {
  napi_value v; napi_create_string_utf8(env, s.c_str(), s.size(), &v); return v;
}

std::string Utf8(CFTypeRef value) {
  if (!value || CFGetTypeID(value) != CFStringGetTypeID()) return "";
  const char *text = [(__bridge NSString *)value UTF8String];
  return text ? std::string(text) : std::string();
}

std::string Attribute(AXUIElementRef element, CFStringRef name) {
  CFTypeRef value = nullptr;
  if (AXUIElementCopyAttributeValue(element, name, &value) != kAXErrorSuccess) return "";
  std::string text = Utf8(value);
  if (value) CFRelease(value);
  // Kept short: a notification's text is not needed, only its shape.
  return text.size() > 200 ? text.substr(0, 200) : text;
}

// An element's children, which the caller releases; null for none.
CFArrayRef CopyChildren(AXUIElementRef element, CFStringRef attribute) {
  CFTypeRef value = nullptr;
  if (AXUIElementCopyAttributeValue(element, attribute, &value) != kAXErrorSuccess) return nullptr;
  if (value && CFGetTypeID(value) != CFArrayGetTypeID()) {
    CFRelease(value);
    return nullptr;
  }
  return (CFArrayRef)value;
}

AXUIElementRef ChildAt(CFArrayRef children, CFIndex index) {
  if (!children || index < 0 || index >= CFArrayGetCount(children)) return nullptr;
  CFTypeRef child = CFArrayGetValueAtIndex(children, index);
  return child && CFGetTypeID(child) == AXUIElementGetTypeID() ? (AXUIElementRef)child : nullptr;
}

// Notification Center's process id, or 0 where it isn't running.
pid_t CenterPid() {
  NSArray<NSRunningApplication *> *found =
      [NSRunningApplication runningApplicationsWithBundleIdentifier:kNotificationCenter];
  return found.count > 0 ? found.firstObject.processIdentifier : 0;
}

// ---- Reading

struct Read {
  std::vector<Node> nodes;
  std::vector<size_t> windows;
  bool ok = false;
  napi_deferred deferred = nullptr;
  napi_async_work work = nullptr;
};

size_t ReadNode(Read &read, AXUIElementRef element, int depth) {
  size_t index = read.nodes.size();
  read.nodes.emplace_back();
  AXUIElementSetMessagingTimeout(element, kAskSeconds);
  Node node;
  node.role = Attribute(element, kAXRoleAttribute);
  node.subrole = Attribute(element, kAXSubroleAttribute);
  node.description = Attribute(element, kAXDescriptionAttribute);
  CFArrayRef names = nullptr;
  if (AXUIElementCopyActionNames(element, &names) == kAXErrorSuccess && names) {
    for (CFIndex at = 0; at < CFArrayGetCount(names) && at < 16; at++) {
      node.actions.push_back(Utf8(CFArrayGetValueAtIndex(names, at)));
    }
    CFRelease(names);
  }
  if (depth < kMaxDepth) {
    CFArrayRef children = CopyChildren(element, kAXChildrenAttribute);
    for (CFIndex at = 0; children && at < CFArrayGetCount(children); at++) {
      if (read.nodes.size() >= kMaxNodes) break;
      AXUIElementRef child = ChildAt(children, at);
      if (child) node.children.push_back(ReadNode(read, child, depth + 1));
    }
    if (children) CFRelease(children);
  }
  read.nodes[index] = std::move(node);
  return index;
}

void ReadCenter(napi_env env, void *data) {
  Read *read = static_cast<Read *>(data);
  @autoreleasepool {
    if (!AXIsProcessTrusted()) return;
    pid_t pid = CenterPid();
    // Not running is no notifications: it starts when there is one.
    read->ok = true;
    if (pid == 0) return;
    AXUIElementRef app = AXUIElementCreateApplication(pid);
    if (!app) return;
    AXUIElementSetMessagingTimeout(app, kAskSeconds);
    CFArrayRef windows = CopyChildren(app, kAXWindowsAttribute);
    CFRelease(app);
    for (CFIndex at = 0; windows && at < CFArrayGetCount(windows); at++) {
      AXUIElementRef window = ChildAt(windows, at);
      if (window && read->nodes.size() < kMaxNodes) read->windows.push_back(ReadNode(*read, window, 0));
    }
    if (windows) CFRelease(windows);
  }
}

napi_value NodeValue(napi_env env, const Read &read, size_t index) {
  const Node &node = read.nodes[index];
  napi_value one; napi_create_object(env, &one);
  napi_set_named_property(env, one, "role", NoteStr(env, node.role));
  napi_set_named_property(env, one, "subrole", NoteStr(env, node.subrole));
  napi_set_named_property(env, one, "description", NoteStr(env, node.description));
  napi_value actions; napi_create_array_with_length(env, node.actions.size(), &actions);
  for (size_t at = 0; at < node.actions.size(); at++) napi_set_element(env, actions, at, NoteStr(env, node.actions[at]));
  napi_set_named_property(env, one, "actions", actions);
  napi_value children; napi_create_array_with_length(env, node.children.size(), &children);
  uint32_t place = 0;
  for (size_t child : node.children) napi_set_element(env, children, place++, NodeValue(env, read, child));
  napi_set_named_property(env, one, "children", children);
  return one;
}

void ReadDone(napi_env env, napi_status status, void *data) {
  Read *read = static_cast<Read *>(data);
  napi_value answer = NoteNull(env);
  if (status == napi_ok && read->ok) {
    napi_create_object(env, &answer);
    napi_value windows; napi_create_array_with_length(env, read->windows.size(), &windows);
    uint32_t place = 0;
    for (size_t index : read->windows) napi_set_element(env, windows, place++, NodeValue(env, *read, index));
    napi_set_named_property(env, answer, "windows", windows);
  }
  napi_resolve_deferred(env, read->deferred, answer);
  napi_delete_async_work(env, read->work);
  delete read;
}

// notificationTree(): a promise of { windows }, each window a tree of
// { role, subrole, description, actions, children }; of { windows: [] }
// while Notification Center isn't running; of null without Accessibility.
napi_value NotificationTree(napi_env env, napi_callback_info info) {
  Read *read = new Read();
  napi_value promise;
  napi_create_promise(env, &read->deferred, &promise);
  napi_value name; napi_create_string_utf8(env, "notificationTree", NAPI_AUTO_LENGTH, &name);
  napi_create_async_work(env, nullptr, name, ReadCenter, ReadDone, read, &read->work);
  napi_queue_async_work(env, read->work);
  return promise;
}

// ---- Pressing

struct Press {
  std::vector<int32_t> path;
  std::string action;
  bool pressed = false;
  napi_deferred deferred = nullptr;
  napi_async_work work = nullptr;
};

void PressAction(napi_env env, void *data) {
  Press *press = static_cast<Press *>(data);
  @autoreleasepool {
    if (!AXIsProcessTrusted() || press->path.empty()) return;
    pid_t pid = CenterPid();
    if (pid == 0) return;
    AXUIElementRef app = AXUIElementCreateApplication(pid);
    if (!app) return;
    AXUIElementSetMessagingTimeout(app, kAskSeconds);
    // The first place is among the windows, the rest among children.
    CFArrayRef list = CopyChildren(app, kAXWindowsAttribute);
    CFRelease(app);
    AXUIElementRef element = nullptr;
    for (size_t level = 0; list && level < press->path.size(); level++) {
      AXUIElementRef found = ChildAt(list, press->path[level]);
      if (!found) break;
      if (level + 1 == press->path.size()) {
        element = (AXUIElementRef)CFRetain(found);
        break;
      }
      AXUIElementSetMessagingTimeout(found, kAskSeconds);
      CFArrayRef next = CopyChildren(found, kAXChildrenAttribute);
      CFRelease(list);
      list = next;
    }
    if (list) CFRelease(list);
    if (!element) return;
    // Pressed only where the element has that action now.
    CFArrayRef names = nullptr;
    bool has = false;
    if (AXUIElementCopyActionNames(element, &names) == kAXErrorSuccess && names) {
      for (CFIndex at = 0; at < CFArrayGetCount(names) && !has; at++) {
        has = Utf8(CFArrayGetValueAtIndex(names, at)) == press->action;
      }
      CFRelease(names);
    }
    if (has) {
      NSString *action = [NSString stringWithUTF8String:press->action.c_str()];
      AXUIElementSetMessagingTimeout(element, 1.0f);
      press->pressed = action && AXUIElementPerformAction(element, (__bridge CFStringRef)action) == kAXErrorSuccess;
    }
    CFRelease(element);
  }
}

void PressDone(napi_env env, napi_status status, void *data) {
  Press *press = static_cast<Press *>(data);
  napi_resolve_deferred(env, press->deferred, NoteBool(env, status == napi_ok && press->pressed));
  napi_delete_async_work(env, press->work);
  delete press;
}

// pressNotificationAction(path, action): a promise of whether the element
// at that path of places had that action, and it was done.
napi_value PressNotificationAction(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  Press *press = new Press();
  napi_value promise;
  napi_create_promise(env, &press->deferred, &promise);
  bool isArray = false;
  bool ok = argc >= 2 && napi_is_array(env, argv[0], &isArray) == napi_ok && isArray;
  uint32_t length = 0;
  if (ok) napi_get_array_length(env, argv[0], &length);
  ok = ok && length >= 1 && length <= (uint32_t)kMaxDepth + 1;
  for (uint32_t at = 0; ok && at < length; at++) {
    napi_value part; napi_get_element(env, argv[0], at, &part);
    int32_t place = -1;
    if (napi_get_value_int32(env, part, &place) != napi_ok || place < 0) ok = false;
    else press->path.push_back(place);
  }
  size_t size = 0;
  if (ok && (napi_get_value_string_utf8(env, argv[1], nullptr, 0, &size) != napi_ok || size == 0 || size > 1024)) ok = false;
  if (ok) {
    std::string text(size, '\0');
    napi_get_value_string_utf8(env, argv[1], text.data(), size + 1, &size);
    press->action = text;
  }
  if (!ok) {
    napi_resolve_deferred(env, press->deferred, NoteBool(env, false));
    delete press;
    return promise;
  }
  napi_value name; napi_create_string_utf8(env, "pressNotificationAction", NAPI_AUTO_LENGTH, &name);
  napi_create_async_work(env, nullptr, name, PressAction, PressDone, press, &press->work);
  napi_queue_async_work(env, press->work);
  return promise;
}

}  // namespace

// Adds these to the module's exports; called from launcher_native.mm.
void RegisterNotificationCenter(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"notificationTree", NotificationTree}, {"pressNotificationAction", PressNotificationAction}};
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
}
