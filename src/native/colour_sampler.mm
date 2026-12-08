// SPDX-License-Identifier: GPL-3.0-or-later
// Picking a colour off the screen, for the launcher's Screen Colour Sampler:
// macOS's own magnifier (NSColorSampler), which needs no permission, as the
// person sees only what they point at and picks it themselves. The colour
// comes back in sRGB, whatever the display's own colour space. Built into
// launcher_native.node with launcher_native.mm, which registers it.
#import <AppKit/AppKit.h>
#include <node_api.h>

// What the magnifier gave: a colour, or nothing if Esc was pressed.
struct Picked {
  bool picked;
  double red, green, blue;
};

// The magnifier showing now, kept so it lasts until it answers, and the
// function it answers; both null while none shows.
static NSColorSampler *gSampler = nil;
static napi_threadsafe_function gPicked = nullptr;

static napi_value SamplerBool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }

// Calls the function given with the colour, as { red, green, blue }, or null.
static void CallPicked(napi_env env, napi_value fn, void *context, void *data) {
  Picked *picked = static_cast<Picked *>(data);
  if (env && fn) {
    napi_value arg, undefined;
    napi_get_undefined(env, &undefined);
    if (picked && picked->picked) {
      napi_create_object(env, &arg);
      const struct { const char *name; double value; } parts[] = {
          {"red", picked->red}, {"green", picked->green}, {"blue", picked->blue}};
      for (const auto &part : parts) {
        napi_value value; napi_create_double(env, part.value, &value);
        napi_set_named_property(env, arg, part.name, value);
      }
    } else {
      napi_get_null(env, &arg);
    }
    napi_call_function(env, undefined, fn, 1, &arg, nullptr);
  }
  delete picked;
}

// sampleColour(fn): shows the magnifier, and calls fn once with what was
// picked. Whether it showed: not while one already does.
static napi_value SampleColour(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  napi_valuetype type = napi_undefined;
  if (argc < 1 || napi_typeof(env, argv[0], &type) != napi_ok || type != napi_function) return SamplerBool(env, false);
  if (gSampler || gPicked) return SamplerBool(env, false);
  napi_value name; napi_create_string_utf8(env, "colourPicked", NAPI_AUTO_LENGTH, &name);
  napi_threadsafe_function fn = nullptr;
  if (napi_create_threadsafe_function(env, argv[0], nullptr, name, 0, 1, nullptr, nullptr, nullptr, CallPicked, &fn) != napi_ok) {
    return SamplerBool(env, false);
  }
  gPicked = fn;
  gSampler = [[NSColorSampler alloc] init];
  // The handler is called once, on the main thread, as the magnifier goes.
  [gSampler showSamplerWithSelectionHandler:^(NSColor *colour) {
    Picked *picked = new Picked{false, 0, 0, 0};
    NSColor *srgb = [colour colorUsingColorSpace:[NSColorSpace sRGBColorSpace]];
    if (srgb) {
      picked->picked = true;
      picked->red = srgb.redComponent;
      picked->green = srgb.greenComponent;
      picked->blue = srgb.blueComponent;
    }
    napi_threadsafe_function answer = gPicked;
    gPicked = nullptr;
    gSampler = nil;
    if (!answer || napi_call_threadsafe_function(answer, picked, napi_tsfn_nonblocking) != napi_ok) delete picked;
    if (answer) napi_release_threadsafe_function(answer, napi_tsfn_release);
  }];
  return SamplerBool(env, true);
}

// Adds these to the module's exports; called from launcher_native.mm.
void RegisterColourSampler(napi_env env, napi_value exports) {
  napi_value fn;
  napi_create_function(env, "sampleColour", NAPI_AUTO_LENGTH, SampleColour, nullptr, &fn);
  napi_set_named_property(env, exports, "sampleColour", fn);
}
