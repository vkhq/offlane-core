// What the launcher needs of macOS that Electron doesn't give: the clipboard's
// change counter and everything on it, the app in front and its window,
// selected text, posting ⌘V, dragging, and whether a permission was given.
// Build it with `npm run build:launcher-native`; the result,
// launcher_native.node, is committed beside this file.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <Carbon/Carbon.h>
#include <node_api.h>

#include <string>
#include <vector>

// ---- Node-API helpers

static napi_value Null(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }
static napi_value Bool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }
static napi_value Num(napi_env env, double n) { napi_value v; napi_create_double(env, n, &v); return v; }
static napi_value Str(napi_env env, NSString *s) {
  const char *utf8 = s.UTF8String;
  if (!utf8) return Null(env);
  napi_value v; napi_create_string_utf8(env, utf8, NAPI_AUTO_LENGTH, &v); return v;
}
static void Set(napi_env env, napi_value object, const char *name, napi_value value) {
  napi_set_named_property(env, object, name, value);
}
static size_t Args(napi_env env, napi_callback_info info, napi_value *argv, size_t max) {
  size_t argc = max; napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr); return argc;
}
static NSString *StringOf(napi_env env, napi_value value) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_string) return nil;
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok) return nil;
  NSMutableData *data = [NSMutableData dataWithLength:length + 1];
  napi_get_value_string_utf8(env, value, (char *)data.mutableBytes, length + 1, &length);
  return [[NSString alloc] initWithBytes:data.bytes length:length encoding:NSUTF8StringEncoding];
}
static pid_t PidOf(napi_env env, napi_value value) {
  int32_t pid = 0;
  return napi_get_value_int32(env, value, &pid) == napi_ok && pid > 0 ? pid : 0;
}

// ---- The clipboard

static napi_value ChangeCount(napi_env env, napi_callback_info info) {
  @autoreleasepool { return Num(env, (double)NSPasteboard.generalPasteboard.changeCount); }
}

// readItems(maxBytes): everything on the clipboard, as [[type, Buffer], …]
// for each item; null if it is more than that, or changes as it is read.
static napi_value ReadItems(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value argv[1]; double max = 0;
    if (Args(env, info, argv, 1) < 1 || napi_get_value_double(env, argv[0], &max) != napi_ok) return Null(env);
    NSPasteboard *board = NSPasteboard.generalPasteboard;
    NSInteger count = board.changeCount;
    napi_value items; napi_create_array(env, &items);
    double total = 0; uint32_t place = 0;
    for (NSPasteboardItem *item in board.pasteboardItems) {
      napi_value entries; napi_create_array(env, &entries); uint32_t entry = 0;
      for (NSPasteboardType type in item.types) {
        // Files that would be made only when asked for: not asked for.
        if ([type containsString:@"promised-file"]) return Null(env);
        NSData *data = [item dataForType:type];
        if (!data) continue;
        total += data.length;
        if (total > max) return Null(env);
        napi_value buffer, pair; void *to;
        if (napi_create_buffer_copy(env, data.length, data.bytes, &to, &buffer) != napi_ok) return Null(env);
        napi_create_array_with_length(env, 2, &pair);
        napi_set_element(env, pair, 0, Str(env, type));
        napi_set_element(env, pair, 1, buffer);
        napi_set_element(env, entries, entry++, pair);
      }
      napi_set_element(env, items, place++, entries);
    }
    return board.changeCount == count ? items : Null(env);
  }
}

// writeItems(items): puts them on the clipboard in place of what is there;
// its change count then, or null if that couldn't be done.
static napi_value WriteItems(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value argv[1]; uint32_t count = 0;
    if (Args(env, info, argv, 1) < 1 || napi_get_array_length(env, argv[0], &count) != napi_ok) return Null(env);
    NSMutableArray<NSPasteboardItem *> *items = [NSMutableArray array];
    for (uint32_t i = 0; i < count; i++) {
      napi_value entries; uint32_t length = 0;
      napi_get_element(env, argv[0], i, &entries);
      if (napi_get_array_length(env, entries, &length) != napi_ok) return Null(env);
      NSPasteboardItem *item = [[NSPasteboardItem alloc] init];
      for (uint32_t j = 0; j < length; j++) {
        napi_value pair, name, buffer; void *bytes; size_t size; bool isBuffer = false;
        napi_get_element(env, entries, j, &pair);
        if (napi_get_element(env, pair, 0, &name) != napi_ok || napi_get_element(env, pair, 1, &buffer) != napi_ok) return Null(env);
        NSString *type = StringOf(env, name);
        if (!type || napi_is_buffer(env, buffer, &isBuffer) != napi_ok || !isBuffer) return Null(env);
        napi_get_buffer_info(env, buffer, &bytes, &size);
        [item setData:[NSData dataWithBytes:bytes length:size] forType:type];
      }
      [items addObject:item];
    }
    NSPasteboard *board = NSPasteboard.generalPasteboard;
    [board clearContents];
    if (items.count > 0 && ![board writeObjects:items]) return Null(env);
    return Num(env, (double)board.changeCount);
  }
}

// The files on the clipboard, as paths. Finder puts them there by reference
// (file:///.file/id=…), which only macOS can turn into a path.
static napi_value FilePaths(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value paths; napi_create_array(env, &paths); uint32_t place = 0;
    NSArray *urls = [NSPasteboard.generalPasteboard readObjectsForClasses:@[ NSURL.class ]
                                                                  options:@{NSPasteboardURLReadingFileURLsOnlyKey : @YES}];
    for (NSURL *url in urls) {
      NSString *path = url.filePathURL.path;
      // One that has gone since has no path.
      if (path) napi_set_element(env, paths, place++, Str(env, path));
    }
    return paths;
  }
}

// ---- The app in front

static napi_value FrontmostApp(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    NSRunningApplication *front = NSWorkspace.sharedWorkspace.frontmostApplication;
    if (!front) return Null(env);
    napi_value app; napi_create_object(env, &app);
    Set(env, app, "pid", Num(env, front.processIdentifier));
    Set(env, app, "bundleId", Str(env, front.bundleIdentifier ?: @""));
    Set(env, app, "name", Str(env, front.localizedName ?: @""));
    return app;
  }
}

// windowBounds(pid): where its frontmost window is, in points from the main
// display's top left, as Electron counts; null if it has none on screen.
static napi_value WindowBounds(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value argv[1];
    pid_t pid = Args(env, info, argv, 1) < 1 ? 0 : PidOf(env, argv[0]);
    if (!pid) return Null(env);
    NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
    for (NSDictionary *window in windows) {
      if ([window[(id)kCGWindowOwnerPID] intValue] != pid || [window[(id)kCGWindowLayer] intValue] != 0) continue;
      CGRect bounds;
      if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)window[(id)kCGWindowBounds], &bounds)) continue;
      // Not a sliver some apps keep.
      if (bounds.size.width < 40 || bounds.size.height < 40) continue;
      napi_value rect; napi_create_object(env, &rect);
      Set(env, rect, "x", Num(env, bounds.origin.x));
      Set(env, rect, "y", Num(env, bounds.origin.y));
      Set(env, rect, "width", Num(env, bounds.size.width));
      Set(env, rect, "height", Num(env, bounds.size.height));
      return rect;
    }
    return Null(env);
  }
}

static napi_value Activate(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value argv[1];
    pid_t pid = Args(env, info, argv, 1) < 1 ? 0 : PidOf(env, argv[0]);
    NSRunningApplication *app = pid ? [NSRunningApplication runningApplicationWithProcessIdentifier:pid] : nil;
    return Bool(env, app && [app activateWithOptions:0]);
  }
}

// Which mouse buttons are down (bit 0 the left), and the drag clipboard's
// change counter, which moves as a drag begins. Electron tells neither, and a
// window that isn't in front hears nothing of a drag begun elsewhere.
static napi_value DragState(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value state; napi_create_object(env, &state);
    Set(env, state, "buttons", Num(env, (double)NSEvent.pressedMouseButtons));
    Set(env, state, "dragCount", Num(env, (double)[NSPasteboard pasteboardWithName:NSPasteboardNameDrag].changeCount));
    return state;
  }
}

// ---- Selected text and keys, which need Accessibility

// selectedText(pid): what is selected in the app's focused field, "" for
// nothing; null if it doesn't say.
static napi_value SelectedText(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value argv[1];
    pid_t pid = Args(env, info, argv, 1) < 1 ? 0 : PidOf(env, argv[0]);
    if (!pid || !AXIsProcessTrusted()) return Null(env);
    AXUIElementRef app = AXUIElementCreateApplication(pid);
    // An app that hangs must not hang Offlane.
    AXUIElementSetMessagingTimeout(app, 0.25);
    CFTypeRef focused = nullptr, text = nullptr;
    napi_value result = nullptr;
    if (AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute, &focused) == kAXErrorSuccess && focused) {
      if (CFGetTypeID(focused) == AXUIElementGetTypeID()) {
        AXUIElementRef element = (AXUIElementRef)focused;
        AXUIElementSetMessagingTimeout(element, 0.25);
        if (AXUIElementCopyAttributeValue(element, kAXSelectedTextAttribute, &text) == kAXErrorSuccess && text &&
            CFGetTypeID(text) == CFStringGetTypeID()) {
          result = Str(env, (__bridge NSString *)text);
        }
      }
    }
    if (text) CFRelease(text);
    if (focused) CFRelease(focused);
    CFRelease(app);
    return result ?: Null(env);
  }
}

// The key that types a letter with ⌘ held, in the keyboard layout in use: "v"
// isn't in the same place on every one.
static bool KeyFor(UniChar letter, CGKeyCode *key) {
  TISInputSourceRef source = TISCopyCurrentASCIICapableKeyboardLayoutInputSource();
  if (!source) return false;
  bool found = false;
  CFDataRef data = (CFDataRef)TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData);
  if (data) {
    const UCKeyboardLayout *layout = (const UCKeyboardLayout *)CFDataGetBytePtr(data);
    for (CGKeyCode code = 0; code < 128 && !found; code++) {
      UInt32 dead = 0; UniChar typed[4]; UniCharCount length = 0;
      OSStatus status = UCKeyTranslate(layout, code, kUCKeyActionDown, (cmdKey >> 8) & 0xFF, LMGetKbdType(),
                                       kUCKeyTranslateNoDeadKeysMask, &dead, 4, &length, typed);
      if (status == noErr && length == 1 && typed[0] == letter) { *key = code; found = true; }
    }
  }
  CFRelease(source);
  return found;
}

// postKeys("cmd+v" | "cmd+c" | "left" | "delete" | "space" | "tab" |
// "return"): to the app in front; whether it was posted. Only these: the
// page or a template can't choose others. The last four take back what was
// typed and type a delimiter again, for a typed expansion.
static napi_value PostKeys(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value argv[1];
    NSString *keys = Args(env, info, argv, 1) < 1 ? nil : StringOf(env, argv[0]);
    if (!AXIsProcessTrusted() || IsSecureEventInputEnabled()) return Bool(env, false);
    CGKeyCode code = 0; CGEventFlags flags = kCGEventFlagMaskCommand;
    if ([keys isEqualToString:@"cmd+v"]) { if (!KeyFor('v', &code)) code = kVK_ANSI_V; }
    else if ([keys isEqualToString:@"cmd+c"]) { if (!KeyFor('c', &code)) code = kVK_ANSI_C; }
    else if ([keys isEqualToString:@"left"]) { code = kVK_LeftArrow; flags = 0; }
    else if ([keys isEqualToString:@"delete"]) { code = kVK_Delete; flags = 0; }
    else if ([keys isEqualToString:@"space"]) { code = kVK_Space; flags = 0; }
    else if ([keys isEqualToString:@"tab"]) { code = kVK_Tab; flags = 0; }
    else if ([keys isEqualToString:@"return"]) { code = kVK_Return; flags = 0; }
    else return Bool(env, false);
    // Its own state: keys the person still holds (the hotkey's) aren't added.
    CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStatePrivate);
    if (!source) return Bool(env, false);
    CGEventRef down = CGEventCreateKeyboardEvent(source, code, true);
    CGEventRef up = CGEventCreateKeyboardEvent(source, code, false);
    bool made = down && up;
    if (made) {
      CGEventSetFlags(down, flags); CGEventSetFlags(up, flags);
      CGEventPost(kCGHIDEventTap, down); CGEventPost(kCGHIDEventTap, up);
    }
    if (down) CFRelease(down);
    if (up) CFRelease(up);
    CFRelease(source);
    return Bool(env, made);
  }
}

// Whether some app has the keyboard to itself, as password fields do: then
// posted keys are dropped.
static napi_value SecureInput(napi_env env, napi_callback_info info) {
  return Bool(env, IsSecureEventInputEnabled());
}

// automation(bundleId): whether macOS lets Offlane control an app, without
// asking: "granted", "denied", "unasked", or "unknown" (it isn't running).
static napi_value Automation(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value argv[1];
    NSString *bundleId = Args(env, info, argv, 1) < 1 ? nil : StringOf(env, argv[0]);
    NSString *answer = @"unknown";
    if (bundleId) {
      NSAppleEventDescriptor *target = [NSAppleEventDescriptor descriptorWithBundleIdentifier:bundleId];
      OSStatus status = AEDeterminePermissionToAutomateTarget(target.aeDesc, typeWildCard, typeWildCard, false);
      if (status == noErr) answer = @"granted";
      else if (status == errAEEventNotPermitted) answer = @"denied";
      else if (status == errAEEventWouldRequireUserConsent) answer = @"unasked";
    }
    return Str(env, answer);
  }
}

// ---- What is selected in Finder

// One question at a time: a Finder that hangs holds one worker thread for
// the timeout at most, and further questions are answered "busy" meanwhile
// rather than queued behind it. Set and cleared on Node's thread only.
static bool finderAsking = false;

struct FinderAsk {
  pid_t pid = 0;
  long ticks = 0;
  NSUInteger max = 0;
  std::vector<std::string> paths;
  // Why there are no paths: "refused", "timeout" or "failed"; null with them.
  const char *why = nullptr;
  napi_deferred deferred = nullptr;
  napi_async_work work = nullptr;
};

// Finder's `selection` property of the application itself, as an object
// specifier, which is what `get selection` sends.
static NSAppleEventDescriptor *FinderSelectionSpecifier() {
  NSAppleEventDescriptor *record = [NSAppleEventDescriptor recordDescriptor];
  [record setDescriptor:[NSAppleEventDescriptor descriptorWithTypeCode:cProperty] forKeyword:keyAEDesiredClass];
  [record setDescriptor:[NSAppleEventDescriptor nullDescriptor] forKeyword:keyAEContainer];
  [record setDescriptor:[NSAppleEventDescriptor descriptorWithEnumCode:formPropertyID] forKeyword:keyAEKeyForm];
  // 'sele' is the selection property.
  [record setDescriptor:[NSAppleEventDescriptor descriptorWithTypeCode:'sele'] forKeyword:keyAEKeyData];
  return [record coerceToDescriptorType:typeObjectSpecifier];
}

// On a worker thread: NSAppleScript isn't safe off the main thread, so the
// event is built by hand. Sent to Finder's process, never by its bundle id,
// so it can't start Finder; never lets macOS ask the person anything.
static void AskFinder(napi_env env, void *data) {
  FinderAsk *ask = static_cast<FinderAsk *>(data);
  @autoreleasepool {
    NSAppleEventDescriptor *target = [NSAppleEventDescriptor descriptorWithProcessIdentifier:ask->pid];
    NSAppleEventDescriptor *specifier = FinderSelectionSpecifier();
    if (!target || !specifier) { ask->why = "failed"; return; }
    NSAppleEventDescriptor *event = [NSAppleEventDescriptor appleEventWithEventClass:kAECoreSuite
                                                                             eventID:kAEGetData
                                                                    targetDescriptor:target
                                                                            returnID:kAutoGenerateReturnID
                                                                       transactionID:kAnyTransactionID];
    [event setParamDescriptor:specifier forKeyword:keyDirectObject];
    // As an alias list ('alst'), as `selection as alias list` asks: each
    // item a file, not Finder's own description of one.
    [event setParamDescriptor:[NSAppleEventDescriptor descriptorWithTypeCode:'alst'] forKeyword:keyAERequestedType];
    AppleEvent reply = {typeNull, nullptr};
    OSStatus sent = AESendMessage(event.aeDesc, &reply,
                                  kAEWaitReply | kAENeverInteract | kAEDoNotPromptForUserConsent, ask->ticks);
    // Owns the reply from here, and disposes of it.
    NSAppleEventDescriptor *answer = [[NSAppleEventDescriptor alloc] initWithAEDescNoCopy:&reply];
    if (sent == noErr) {
      NSAppleEventDescriptor *error = [answer paramDescriptorForKeyword:keyErrorNumber];
      if (error) sent = error.int32Value;
    }
    if (sent == errAEEventNotPermitted) { ask->why = "refused"; return; }
    if (sent == errAETimeout) { ask->why = "timeout"; return; }
    if (sent != noErr) { ask->why = "failed"; return; }
    // An answer with nothing in it: nothing is selected.
    NSAppleEventDescriptor *list = [answer paramDescriptorForKeyword:keyDirectObject];
    if (!list) return;
    // One file may come on its own, not in a list.
    bool isList = list.descriptorType == typeAEList;
    NSInteger count = isList ? list.numberOfItems : 1;
    for (NSInteger at = 1; at <= count && (NSUInteger)(at - 1) < ask->max; at++) {
      NSAppleEventDescriptor *item = isList ? [list descriptorAtIndex:at] : list;
      NSURL *url = item.fileURLValue;
      NSString *path = url.path;
      if (!path.length || !path.UTF8String) { ask->why = "failed"; ask->paths.clear(); return; }
      // A folder or an app ends in "/", as AppleScript gives it, so the
      // rule against them is kept in one place, beside the script's.
      NSNumber *folder = nil;
      bool isFolder = url.hasDirectoryPath ||
                      ([url getResourceValue:&folder forKey:NSURLIsDirectoryKey error:nil] && folder.boolValue);
      std::string one(path.UTF8String);
      if (isFolder && one.back() != '/') one += '/';
      ask->paths.push_back(one);
    }
  }
}

static void AskedFinder(napi_env env, napi_status status, void *data) {
  FinderAsk *ask = static_cast<FinderAsk *>(data);
  napi_value answer;
  const char *why = status != napi_ok ? "failed" : ask->why;
  if (why) {
    napi_create_string_utf8(env, why, NAPI_AUTO_LENGTH, &answer);
  } else {
    napi_create_array_with_length(env, ask->paths.size(), &answer);
    uint32_t place = 0;
    for (const std::string &one : ask->paths) {
      napi_value path;
      napi_create_string_utf8(env, one.c_str(), one.size(), &path);
      napi_set_element(env, answer, place++, path);
    }
  }
  napi_resolve_deferred(env, ask->deferred, answer);
  napi_delete_async_work(env, ask->work);
  finderAsking = false;
  delete ask;
}

// finderSelection(max, timeoutMs, warm): a promise of the paths selected in
// Finder, at most `max`, each folder's ending in "/"; none unless Finder is
// in front; or of why not: "refused", "timeout", "busy" or "failed". With
// `warm`, Finder is asked whether or not it is in front, only if it runs,
// to have the first question's cost paid early. Doesn't ask macOS whether
// Offlane may: automation() says that first.
static napi_value FinderSelection(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value argv[3];
    size_t argc = Args(env, info, argv, 3);
    FinderAsk *ask = new FinderAsk();
    napi_value promise;
    napi_create_promise(env, &ask->deferred, &promise);
    double max = 0, timeout = 0;
    bool warm = false;
    bool ok = argc >= 2 && napi_get_value_double(env, argv[0], &max) == napi_ok && max >= 1 &&
              napi_get_value_double(env, argv[1], &timeout) == napi_ok && timeout > 0;
    if (ok && argc >= 3) napi_get_value_bool(env, argv[2], &warm);
    if (ok) {
      ask->max = max < 10000 ? (NSUInteger)max : 10000;
      // Never longer than ten seconds, whatever is asked; in ticks, a
      // sixtieth of a second each.
      double ms = timeout < 10000 ? timeout : 10000;
      ask->ticks = (long)(ms * 60 / 1000) > 0 ? (long)(ms * 60 / 1000) : 1;
    }
    const char *why = !ok ? "failed" : finderAsking ? "busy" : nullptr;
    if (!why) {
      // Asked here, on Node's thread, as frontmostApp is: Finder isn't
      // asked at all unless it is in front, or, to warm up, running.
      NSRunningApplication *finder = nil;
      if (warm) {
        finder = [NSRunningApplication runningApplicationsWithBundleIdentifier:@"com.apple.finder"].firstObject;
      } else {
        NSRunningApplication *front = NSWorkspace.sharedWorkspace.frontmostApplication;
        if ([front.bundleIdentifier isEqualToString:@"com.apple.finder"]) finder = front;
      }
      ask->pid = finder ? finder.processIdentifier : 0;
    }
    if (!why && ask->pid <= 0) {
      napi_value none;
      napi_create_array(env, &none);
      napi_resolve_deferred(env, ask->deferred, none);
      delete ask;
      return promise;
    }
    napi_value name;
    napi_create_string_utf8(env, "finderSelection", NAPI_AUTO_LENGTH, &name);
    if (!why && (napi_create_async_work(env, nullptr, name, AskFinder, AskedFinder, ask, &ask->work) != napi_ok ||
                 napi_queue_async_work(env, ask->work) != napi_ok)) {
      if (ask->work) napi_delete_async_work(env, ask->work);
      why = "failed";
    }
    if (why) {
      napi_value answer;
      napi_create_string_utf8(env, why, NAPI_AUTO_LENGTH, &answer);
      napi_resolve_deferred(env, ask->deferred, answer);
      delete ask;
      return promise;
    }
    // Cleared as the answer is given, on this thread too.
    finderAsking = true;
    return promise;
  }
}

// The keyboard's input sources (input_source.mm).
void RegisterInputSource(napi_env env, napi_value exports);
// The apps that run, and hiding and quitting one (app_control.mm).
void RegisterAppControl(napi_env env, napi_value exports);
// The window in front, the displays, and moving a window (window_layout.mm).
void RegisterWindowLayout(napi_env env, napi_value exports);
// Every window of every app, and moving one not in front (window_sets.mm).
void RegisterWindowSets(napi_env env, napi_value exports);
// The displays and where each one is (displays.mm).
void RegisterDisplays(napi_env env, napi_value exports);
// The menus of an app's menu bar (menus.mm).
void RegisterMenus(napi_env env, napi_value exports);
// Bluetooth's power (bluetooth.mm).
void RegisterBluetooth(napi_env env, napi_value exports);
// Picking a colour off the screen (colour_sampler.mm).
void RegisterColourSampler(napi_env env, napi_value exports);
// The app in front, what plays sound, and unsaved changes (idle_apps.mm).
void RegisterIdleApps(napi_env env, napi_value exports);
// Every window, and raising, closing and moving one (window_list.mm).
void RegisterWindowList(napi_env env, napi_value exports);
// What the Mac is doing, for the menu bar's gauges (system_stats.mm).
void RegisterSystemStats(napi_env env, napi_value exports);
// Apps' windows opening and closing (window_watch.mm).
void RegisterWindowWatch(napi_env env, napi_value exports);
// Notification Center's notifications (notification_center.mm).
void RegisterNotificationCenter(napi_env env, napi_value exports);
// The input monitor's event tap (input_tap.mm).
void RegisterInputTap(napi_env env, napi_value exports);
// Apps starting or coming forward, for Work Sessions (work_sessions.mm).
void RegisterWorkSessions(napi_env env, napi_value exports);
// What the Activity Board reads beside the gauges (activity.mm).
void RegisterActivity(napi_env env, napi_value exports);
// External displays' brightness over DDC/CI (brightness.mm).
void RegisterBrightness(napi_env env, napi_value exports);
// Play Key Guard's watch on playback and apps (play_key.mm).
void RegisterPlayKey(napi_env env, napi_value exports);
// Caps Lock's state, for Combo Key (caps_lock.mm).
void RegisterCapsLock(napi_env env, napi_value exports);
// The Top-Edge Tray's displays and bookmarks (edge_tray.mm).
void RegisterEdgeTray(napi_env env, napi_value exports);
// Button Mapper's shortcuts and Mission Control (button_mapper.mm).
void RegisterButtonMapper(napi_env env, napi_value exports);
// The modifiers held now, for Window Cycler (window_cycler.mm).
void RegisterWindowCycler(napi_env env, napi_value exports);
// Where the caret is in the field being typed in (caret.mm).
void RegisterCaret(napi_env env, napi_value exports);
// windowAt, setWindowFrameAt and pressFullScreenButtonAt (window_button.mm).
void RegisterWindowButton(napi_env env, napi_value exports);
// focusedRole and activationCount, for Finder Keys (finder_keys.mm).
void RegisterFinderKeys(napi_env env, napi_value exports);
// probeProcess, probeReasons, probeStatus and probeAsk, for Permission
// Check (permission_check.mm).
void RegisterPermissionCheck(napi_env env, napi_value exports);

NAPI_MODULE_INIT() {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"changeCount", ChangeCount}, {"readItems", ReadItems}, {"writeItems", WriteItems}, {"filePaths", FilePaths},
      {"frontmostApp", FrontmostApp}, {"windowBounds", WindowBounds}, {"activate", Activate}, {"dragState", DragState},
      {"selectedText", SelectedText}, {"postKeys", PostKeys}, {"secureInput", SecureInput},
      {"automation", Automation}, {"finderSelection", FinderSelection}};
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
  RegisterInputSource(env, exports);
  RegisterAppControl(env, exports);
  RegisterWindowLayout(env, exports);
  RegisterWindowSets(env, exports);
  RegisterDisplays(env, exports);
  RegisterMenus(env, exports);
  RegisterBluetooth(env, exports);
  RegisterColourSampler(env, exports);
  RegisterIdleApps(env, exports);
  RegisterWindowList(env, exports);
  RegisterSystemStats(env, exports);
  RegisterWindowWatch(env, exports);
  RegisterNotificationCenter(env, exports);
  RegisterInputTap(env, exports);
  RegisterWorkSessions(env, exports);
  RegisterActivity(env, exports);
  RegisterBrightness(env, exports);
  RegisterPlayKey(env, exports);
  RegisterCapsLock(env, exports);
  RegisterEdgeTray(env, exports);
  RegisterButtonMapper(env, exports);
  RegisterWindowCycler(env, exports);
  RegisterCaret(env, exports);
  RegisterWindowButton(env, exports);
  RegisterFinderKeys(env, exports);
  RegisterPermissionCheck(env, exports);
  return exports;
}
