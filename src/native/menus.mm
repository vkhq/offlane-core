// SPDX-License-Identifier: GPL-3.0-or-later
// Menu Search's part of the native module: the menus of an app's menu bar,
// read through Accessibility, and pressing one of their items. Reading and
// pressing ask the other app and wait for its answers, so both are done on
// a worker thread, never on the one Node runs JavaScript on; Accessibility
// can be asked from any thread. What is read is handed back as plain data
// for shared/launcher/menus.ts to check, since another app wrote all of it.
// Built into launcher_native.node with launcher_native.mm, which registers
// it.
#import <ApplicationServices/ApplicationServices.h>
#import <Foundation/Foundation.h>
#include <node_api.h>

#include <chrono>
#include <deque>
#include <string>
#include <vector>

namespace {

// The most items read of one app, whatever the budget: past this it is a
// menu of documents or bookmarks, not of commands.
constexpr size_t kMaxItems = 6000;
// How long one question to the other app may take before it is given up.
constexpr float kAskSeconds = 0.25f;

napi_value MenuNull(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }
napi_value MenuBool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }

std::string Utf8(CFTypeRef value) {
  if (!value || CFGetTypeID(value) != CFStringGetTypeID()) return "";
  const char *text = [(__bridge NSString *)value UTF8String];
  return text ? std::string(text) : std::string();
}

int IntOf(CFTypeRef value, int otherwise) {
  if (!value || CFGetTypeID(value) != CFNumberGetTypeID()) return otherwise;
  int n = otherwise;
  CFNumberGetValue((CFNumberRef)value, kCFNumberIntType, &n);
  return n;
}

bool BoolOf(CFTypeRef value, bool otherwise) {
  if (!value || CFGetTypeID(value) != CFBooleanGetTypeID()) return otherwise;
  return CFBooleanGetValue((CFBooleanRef)value);
}

// An attribute's value, which the caller releases; null for none.
CFTypeRef Copy(AXUIElementRef element, CFStringRef attribute) {
  CFTypeRef value = nullptr;
  if (AXUIElementCopyAttributeValue(element, attribute, &value) != kAXErrorSuccess) return nullptr;
  return value;
}

// An element's children, which the caller releases; null for none.
CFArrayRef CopyChildren(AXUIElementRef element) {
  CFTypeRef value = Copy(element, kAXChildrenAttribute);
  if (value && CFGetTypeID(value) != CFArrayGetTypeID()) {
    CFRelease(value);
    return nullptr;
  }
  return (CFArrayRef)value;
}

// The element that is a child of `element` at `index`, or null.
AXUIElementRef ChildAt(CFArrayRef children, CFIndex index) {
  if (!children || index < 0 || index >= CFArrayGetCount(children)) return nullptr;
  CFTypeRef child = CFArrayGetValueAtIndex(children, index);
  return child && CFGetTypeID(child) == AXUIElementGetTypeID() ? (AXUIElementRef)child : nullptr;
}

// The menu an item opens, if it opens one: its first child that is a menu.
// The caller releases it.
AXUIElementRef CopySubmenu(AXUIElementRef item) {
  CFArrayRef children = CopyChildren(item);
  if (!children) return nullptr;
  AXUIElementRef found = nullptr;
  for (CFIndex at = 0; at < CFArrayGetCount(children) && !found; at++) {
    AXUIElementRef child = ChildAt(children, at);
    if (!child) continue;
    CFTypeRef role = Copy(child, kAXRoleAttribute);
    if (role && CFEqual(role, kAXMenuRole)) found = (AXUIElementRef)CFRetain(child);
    if (role) CFRelease(role);
  }
  CFRelease(children);
  return found;
}

// The items of the app's menu bar but the first, which is the Apple menu:
// it is the system's, not the app's. The caller releases the list.
CFArrayRef CopyMenuBarItems(AXUIElementRef app) {
  CFTypeRef bar = Copy(app, kAXMenuBarAttribute);
  if (!bar) return nullptr;
  CFArrayRef children = nullptr;
  if (CFGetTypeID(bar) == AXUIElementGetTypeID()) {
    AXUIElementSetMessagingTimeout((AXUIElementRef)bar, kAskSeconds);
    children = CopyChildren((AXUIElementRef)bar);
  }
  CFRelease(bar);
  return children;
}

// ---- Reading

struct Item {
  std::string title;
  bool enabled = true;
  bool checked = false;
  std::string key;
  int modifiers = 0;
  int glyph = 0;
  std::vector<size_t> children;
};

struct Read {
  pid_t pid = 0;
  double budgetMs = 0;
  bool trusted = false;
  bool hasBar = false;
  bool cut = false;
  std::vector<Item> items;
  // The items of the menu bar, in its order.
  std::vector<size_t> top;
  napi_deferred deferred = nullptr;
  napi_async_work work = nullptr;
};

// One item's own attributes, asked for together: one question to the app.
// The menu it opens, if any, is its child, which the caller releases.
AXUIElementRef ReadItem(AXUIElementRef element, Item &item) {
  CFStringRef names[] = {kAXTitleAttribute,           kAXEnabledAttribute,
                         kAXMenuItemCmdCharAttribute, kAXMenuItemCmdModifiersAttribute,
                         kAXMenuItemCmdGlyphAttribute, kAXMenuItemMarkCharAttribute,
                         kAXChildrenAttribute};
  CFArrayRef wanted = CFArrayCreate(nullptr, (const void **)names, 7, &kCFTypeArrayCallBacks);
  CFArrayRef values = nullptr;
  AXUIElementCopyMultipleAttributeValues(element, wanted, 0, &values);
  CFRelease(wanted);
  if (!values) return nullptr;
  // A value that couldn't be had comes back as an AXValue holding the
  // error, which none of these reads as anything.
  auto at = [&](CFIndex i) -> CFTypeRef {
    return i < CFArrayGetCount(values) ? CFArrayGetValueAtIndex(values, i) : nullptr;
  };
  item.title = Utf8(at(0));
  item.enabled = BoolOf(at(1), true);
  item.key = Utf8(at(2));
  item.modifiers = IntOf(at(3), 0);
  item.glyph = IntOf(at(4), 0);
  item.checked = !Utf8(at(5)).empty();
  // An item that opens a menu has that menu as its only child; one that
  // doesn't has none.
  AXUIElementRef submenu = nullptr;
  CFTypeRef children = at(6);
  if (children && CFGetTypeID(children) == CFArrayGetTypeID()) {
    AXUIElementRef child = ChildAt((CFArrayRef)children, 0);
    if (child) submenu = (AXUIElementRef)CFRetain(child);
  }
  CFRelease(values);
  return submenu;
}

// Reads the menus a level at a time: every menu of the menu bar, then
// everything one menu down, and so on. When the budget runs out, what is
// left out is therefore the deepest, and the read is marked as cut.
void ReadMenus(napi_env env, void *data) {
  Read *read = static_cast<Read *>(data);
  @autoreleasepool {
    read->trusted = AXIsProcessTrusted();
    if (!read->trusted) return;
    auto deadline = std::chrono::steady_clock::now() +
                    std::chrono::microseconds((long long)(read->budgetMs * 1000));
    AXUIElementRef app = AXUIElementCreateApplication(read->pid);
    if (!app) return;
    AXUIElementSetMessagingTimeout(app, kAskSeconds);
    CFArrayRef bar = CopyMenuBarItems(app);
    CFRelease(app);
    if (!bar) return;
    read->hasBar = true;
    // What is still to be read: a menu, and the item whose children its
    // items are (or none, for the menu bar's own).
    struct Pending {
      AXUIElementRef menu;
      long parent;
    };
    std::deque<Pending> queue;
    for (CFIndex at = 1; at < CFArrayGetCount(bar); at++) {
      AXUIElementRef element = ChildAt(bar, at);
      if (!element) continue;
      AXUIElementSetMessagingTimeout(element, kAskSeconds);
      Item item;
      AXUIElementRef menu = ReadItem(element, item);
      read->items.push_back(item);
      size_t index = read->items.size() - 1;
      read->top.push_back(index);
      if (menu) queue.push_back({menu, (long)index});
    }
    CFRelease(bar);
    while (!queue.empty()) {
      Pending next = queue.front();
      queue.pop_front();
      if (std::chrono::steady_clock::now() >= deadline || read->items.size() >= kMaxItems) {
        read->cut = true;
        CFRelease(next.menu);
        continue;
      }
      AXUIElementSetMessagingTimeout(next.menu, kAskSeconds);
      CFArrayRef children = CopyChildren(next.menu);
      CFRelease(next.menu);
      if (!children) continue;
      for (CFIndex at = 0; at < CFArrayGetCount(children); at++) {
        if (read->items.size() >= kMaxItems || std::chrono::steady_clock::now() >= deadline) {
          read->cut = true;
          break;
        }
        AXUIElementRef element = ChildAt(children, at);
        if (!element) continue;
        Item item;
        AXUIElementRef menu = ReadItem(element, item);
        // A separator has no title, and does nothing.
        if (item.title.empty()) {
          if (menu) CFRelease(menu);
          continue;
        }
        read->items.push_back(item);
        size_t index = read->items.size() - 1;
        read->items[next.parent].children.push_back(index);
        if (menu) queue.push_back({menu, (long)index});
      }
      CFRelease(children);
    }
  }
}

napi_value ItemValue(napi_env env, const Read &read, size_t index) {
  const Item &item = read.items[index];
  napi_value one; napi_create_object(env, &one);
  napi_value value;
  napi_create_string_utf8(env, item.title.c_str(), item.title.size(), &value);
  napi_set_named_property(env, one, "title", value);
  napi_set_named_property(env, one, "enabled", MenuBool(env, item.enabled));
  napi_set_named_property(env, one, "checked", MenuBool(env, item.checked));
  if (!item.key.empty()) {
    napi_create_string_utf8(env, item.key.c_str(), item.key.size(), &value);
    napi_set_named_property(env, one, "key", value);
  }
  napi_create_int32(env, item.modifiers, &value);
  napi_set_named_property(env, one, "modifiers", value);
  if (item.glyph) {
    napi_create_int32(env, item.glyph, &value);
    napi_set_named_property(env, one, "glyph", value);
  }
  if (!item.children.empty()) {
    napi_value children; napi_create_array_with_length(env, item.children.size(), &children);
    uint32_t place = 0;
    for (size_t child : item.children) napi_set_element(env, children, place++, ItemValue(env, read, child));
    napi_set_named_property(env, one, "children", children);
  }
  return one;
}

void ReadDone(napi_env env, napi_status status, void *data) {
  Read *read = static_cast<Read *>(data);
  napi_value answer = MenuNull(env);
  if (status == napi_ok && read->trusted && read->hasBar) {
    napi_create_object(env, &answer);
    napi_value menus; napi_create_array_with_length(env, read->top.size(), &menus);
    uint32_t place = 0;
    for (size_t index : read->top) napi_set_element(env, menus, place++, ItemValue(env, *read, index));
    napi_set_named_property(env, answer, "menus", menus);
    napi_set_named_property(env, answer, "cut", MenuBool(env, read->cut));
  }
  napi_resolve_deferred(env, read->deferred, answer);
  napi_delete_async_work(env, read->work);
  delete read;
}

bool PidArg(napi_env env, napi_value value, pid_t *pid) {
  int32_t n = 0;
  if (napi_get_value_int32(env, value, &n) != napi_ok || n <= 0) return false;
  *pid = n;
  return true;
}

// menuItems(pid, budgetMs): a promise of { menus, cut }, or of null.
napi_value MenuItems(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  Read *read = new Read();
  napi_value promise;
  napi_create_promise(env, &read->deferred, &promise);
  double budget = 0;
  if (argc < 2 || !PidArg(env, argv[0], &read->pid) || napi_get_value_double(env, argv[1], &budget) != napi_ok ||
      !(budget > 0)) {
    napi_resolve_deferred(env, read->deferred, MenuNull(env));
    delete read;
    return promise;
  }
  // Never longer than ten seconds, whatever is asked.
  read->budgetMs = budget < 10000 ? budget : 10000;
  napi_value name; napi_create_string_utf8(env, "menuItems", NAPI_AUTO_LENGTH, &name);
  napi_create_async_work(env, nullptr, name, ReadMenus, ReadDone, read, &read->work);
  napi_queue_async_work(env, read->work);
  return promise;
}

// ---- Pressing

struct Press {
  pid_t pid = 0;
  std::vector<std::string> path;
  bool pressed = false;
  napi_deferred deferred = nullptr;
  napi_async_work work = nullptr;
};

// The item among `children` with this title, or null; one that is enabled
// before one that isn't, where an app has two of the same name.
AXUIElementRef FindItem(CFArrayRef children, const std::string &title, CFIndex from) {
  AXUIElementRef disabled = nullptr;
  for (CFIndex at = from; at < CFArrayGetCount(children); at++) {
    AXUIElementRef element = ChildAt(children, at);
    if (!element) continue;
    AXUIElementSetMessagingTimeout(element, kAskSeconds);
    CFTypeRef value = Copy(element, kAXTitleAttribute);
    bool same = Utf8(value) == title;
    if (value) CFRelease(value);
    if (!same) continue;
    CFTypeRef enabled = Copy(element, kAXEnabledAttribute);
    bool on = BoolOf(enabled, true);
    if (enabled) CFRelease(enabled);
    if (on) return element;
    if (!disabled) disabled = element;
  }
  return disabled;
}

void PressItem(napi_env env, void *data) {
  Press *press = static_cast<Press *>(data);
  @autoreleasepool {
    if (!AXIsProcessTrusted() || press->path.size() < 2) return;
    AXUIElementRef app = AXUIElementCreateApplication(press->pid);
    if (!app) return;
    AXUIElementSetMessagingTimeout(app, kAskSeconds);
    CFArrayRef children = CopyMenuBarItems(app);
    CFRelease(app);
    // The Apple menu is never searched, so never pressed either.
    CFIndex from = 1;
    for (size_t level = 0; children && level < press->path.size(); level++) {
      AXUIElementRef item = FindItem(children, press->path[level], from);
      from = 0;
      if (!item) break;
      if (level + 1 == press->path.size()) {
        CFTypeRef enabled = Copy(item, kAXEnabledAttribute);
        bool on = BoolOf(enabled, true);
        if (enabled) CFRelease(enabled);
        // The app may take a moment to do what the item does.
        AXUIElementSetMessagingTimeout(item, 1.0f);
        press->pressed = on && AXUIElementPerformAction(item, kAXPressAction) == kAXErrorSuccess;
        break;
      }
      AXUIElementRef menu = CopySubmenu(item);
      CFRelease(children);
      children = nullptr;
      if (!menu) break;
      AXUIElementSetMessagingTimeout(menu, kAskSeconds);
      children = CopyChildren(menu);
      CFRelease(menu);
    }
    if (children) CFRelease(children);
  }
}

void PressDone(napi_env env, napi_status status, void *data) {
  Press *press = static_cast<Press *>(data);
  napi_resolve_deferred(env, press->deferred, MenuBool(env, status == napi_ok && press->pressed));
  napi_delete_async_work(env, press->work);
  delete press;
}

// pressMenuItem(pid, path): a promise of whether it was pressed.
napi_value PressMenuItem(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  Press *press = new Press();
  napi_value promise;
  napi_create_promise(env, &press->deferred, &promise);
  bool ok = argc >= 2 && PidArg(env, argv[0], &press->pid);
  bool isArray = false;
  if (ok) napi_is_array(env, argv[1], &isArray);
  uint32_t length = 0;
  if (ok && isArray) napi_get_array_length(env, argv[1], &length);
  ok = ok && isArray && length >= 2 && length <= 16;
  for (uint32_t at = 0; ok && at < length; at++) {
    napi_value part; napi_get_element(env, argv[1], at, &part);
    size_t size = 0;
    if (napi_get_value_string_utf8(env, part, nullptr, 0, &size) != napi_ok || size == 0 || size > 1024) {
      ok = false;
      break;
    }
    std::string text(size, '\0');
    napi_get_value_string_utf8(env, part, text.data(), size + 1, &size);
    press->path.push_back(text);
  }
  if (!ok) {
    napi_resolve_deferred(env, press->deferred, MenuBool(env, false));
    delete press;
    return promise;
  }
  napi_value name; napi_create_string_utf8(env, "pressMenuItem", NAPI_AUTO_LENGTH, &name);
  napi_create_async_work(env, nullptr, name, PressItem, PressDone, press, &press->work);
  napi_queue_async_work(env, press->work);
  return promise;
}

// ---- The window

// windowTitle(pid): the title of the app's focused window, or null. Asked
// on Node's thread, as selectedText is, so it waits a moment at most.
napi_value WindowTitle(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 1; napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    pid_t pid = 0;
    if (argc < 1 || !PidArg(env, argv[0], &pid) || !AXIsProcessTrusted()) return MenuNull(env);
    AXUIElementRef app = AXUIElementCreateApplication(pid);
    if (!app) return MenuNull(env);
    AXUIElementSetMessagingTimeout(app, kAskSeconds);
    CFTypeRef window = Copy(app, kAXFocusedWindowAttribute);
    CFRelease(app);
    if (!window) return MenuNull(env);
    napi_value answer = MenuNull(env);
    if (CFGetTypeID(window) == AXUIElementGetTypeID()) {
      AXUIElementSetMessagingTimeout((AXUIElementRef)window, kAskSeconds);
      CFTypeRef title = Copy((AXUIElementRef)window, kAXTitleAttribute);
      if (title && CFGetTypeID(title) == CFStringGetTypeID()) {
        std::string text = Utf8(title);
        napi_create_string_utf8(env, text.c_str(), text.size(), &answer);
      }
      if (title) CFRelease(title);
    }
    CFRelease(window);
    return answer;
  }
}

}  // namespace

// Adds these to the module's exports; called from launcher_native.mm.
void RegisterMenus(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"menuItems", MenuItems}, {"pressMenuItem", PressMenuItem}, {"windowTitle", WindowTitle}};
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
}
