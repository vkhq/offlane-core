// SPDX-License-Identifier: GPL-3.0-or-later
// What the Top-Edge Tray asks of macOS: where each display's notch and menu
// bar are, for the place files are dropped on, and bookmarks, which follow a
// file the tray holds as it is moved or renamed, even to another folder.
// Nothing here shows anything. Built into launcher_native.node with
// launcher_native.mm, which registers it.
#import <AppKit/AppKit.h>
#include <node_api.h>

static napi_value TrayNum(napi_env env, double n) { napi_value v; napi_create_double(env, n, &v); return v; }
static napi_value TrayNull(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }
static napi_value TrayStr(napi_env env, NSString *s) {
  napi_value v; napi_create_string_utf8(env, s.UTF8String, NAPI_AUTO_LENGTH, &v); return v;
}

// The first argument as a string; nil if it isn't one, or is too long.
static NSString *TrayArg(napi_env env, napi_callback_info info, size_t most) {
  size_t argc = 1; napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  napi_valuetype type = napi_undefined;
  if (argc < 1 || napi_typeof(env, argv[0], &type) != napi_ok || type != napi_string) return nil;
  size_t length = 0;
  if (napi_get_value_string_utf8(env, argv[0], nullptr, 0, &length) != napi_ok || length == 0 || length > most) return nil;
  char *buffer = (char *)malloc(length + 1);
  if (!buffer) return nil;
  napi_get_value_string_utf8(env, argv[0], buffer, length + 1, &length);
  NSString *text = [[NSString alloc] initWithBytes:buffer length:length encoding:NSUTF8StringEncoding];
  free(buffer);
  return text;
}

// trayDisplays(): [{ id, frame, menuBar, notch }, …], the main display first,
// each frame in points from the main display's top left. `notch` is where
// the notch starts and ends from the display's left edge, and how far down
// it reaches; null without one. Measured from the parts either side of it
// that macOS says are free, whatever their origin.
static napi_value TrayDisplays(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value list; napi_create_array(env, &list);
    NSArray<NSScreen *> *all = NSScreen.screens;
    if (all.count == 0) return list;
    CGFloat top = NSMaxY(all[0].frame);
    uint32_t place = 0;
    for (NSScreen *screen in all) {
      NSNumber *number = screen.deviceDescription[@"NSScreenNumber"];
      if (!number) continue;
      NSRect frame = screen.frame, visible = screen.visibleFrame;
      napi_value one; napi_create_object(env, &one);
      napi_set_named_property(env, one, "id", TrayNum(env, number.unsignedIntValue));
      napi_value rect; napi_create_object(env, &rect);
      napi_set_named_property(env, rect, "x", TrayNum(env, frame.origin.x));
      napi_set_named_property(env, rect, "y", TrayNum(env, top - NSMaxY(frame)));
      napi_set_named_property(env, rect, "width", TrayNum(env, frame.size.width));
      napi_set_named_property(env, rect, "height", TrayNum(env, frame.size.height));
      napi_set_named_property(env, one, "frame", rect);
      napi_set_named_property(env, one, "menuBar", TrayNum(env, NSMaxY(frame) - NSMaxY(visible)));
      napi_value notch = TrayNull(env);
      if (@available(macOS 12.0, *)) {
        CGFloat reach = screen.safeAreaInsets.top;
        NSRect left = screen.auxiliaryTopLeftArea, right = screen.auxiliaryTopRightArea;
        if (reach > 0 && left.size.width > 0 && right.size.width > 0 &&
            left.size.width + right.size.width < frame.size.width) {
          napi_create_object(env, &notch);
          napi_set_named_property(env, notch, "left", TrayNum(env, left.size.width));
          napi_set_named_property(env, notch, "right", TrayNum(env, frame.size.width - right.size.width));
          napi_set_named_property(env, notch, "height", TrayNum(env, reach));
        }
      }
      napi_set_named_property(env, one, "notch", notch);
      napi_set_element(env, list, place++, one);
    }
    return list;
  }
}

// fileBookmark(path): macOS's bookmark of the file, base64; null if none
// could be made (the file isn't there).
static napi_value FileBookmark(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    NSString *where = TrayArg(env, info, 4096);
    if (!where || ![where hasPrefix:@"/"]) return TrayNull(env);
    NSURL *url = [NSURL fileURLWithPath:where];
    NSData *data = [url bookmarkDataWithOptions:0 includingResourceValuesForKeys:nil relativeToURL:nil error:nil];
    if (!data) return TrayNull(env);
    return TrayStr(env, [data base64EncodedStringWithOptions:0]);
  }
}

// followBookmark(base64): where the file a bookmark was made of is now;
// null if it can't be found. Never asks the person, and never mounts a disk.
static napi_value FollowBookmark(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    NSString *text = TrayArg(env, info, 65536);
    if (!text) return TrayNull(env);
    NSData *data = [[NSData alloc] initWithBase64EncodedString:text options:0];
    if (!data) return TrayNull(env);
    BOOL stale = NO;
    NSURL *url = [NSURL URLByResolvingBookmarkData:data
                                           options:NSURLBookmarkResolutionWithoutUI | NSURLBookmarkResolutionWithoutMounting
                                     relativeToURL:nil
                               bookmarkDataIsStale:&stale
                                             error:nil];
    if (!url || !url.isFileURL || !url.path) return TrayNull(env);
    return TrayStr(env, url.path);
  }
}

// Adds these to the module's exports; called from launcher_native.mm.
void RegisterEdgeTray(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"trayDisplays", TrayDisplays},
      {"fileBookmark", FileBookmark},
      {"followBookmark", FollowBookmark}};
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
}
