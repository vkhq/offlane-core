// SPDX-License-Identifier: GPL-3.0-or-later
// A small Node-API binding to the input monitor's matching
// (src/native/input_engine.hpp), for its unit tests: no event tap, no
// permission, nothing from macOS. tests/unit/inputEngine.test.ts builds it
// with the C++ compiler there is, on macOS or Linux, and plays recorded
// events through it.
//
//   parse(rules)          the reason the rules are refused, or null
//   run(rules, events)    plays events (JSON) through one engine, and gives
//                         back what it did with each (JSON): keys, media
//                         keys, mouse buttons, drags and scrolling. The
//                         first rules are pushed at time 0. A press may say
//                         what is `under` it, and is then said to have
//                         `looked` as often as the engine asked. A
//                         "frame" event asks for a smooth notch's glide at
//                         its time, and gives back how far it moves and
//                         whether there is `more`.
//   catchesFullScreen(facts)
//                         whether a click with these facts (JSON) under it
//                         is caught on a window's green button
//                         (src/native/window_button.hpp).
//   hidesFrontApp(facts)  whether a click with these facts (JSON) under it
//                         is caught on the Dock icon of the app in front
//                         (src/native/dock_click.hpp).
#include <node_api.h>

#include <cstdio>
#include <string>

#include "../../src/native/input_engine.hpp"
#include "../../src/native/dock_click.hpp"
#include "../../src/native/window_button.hpp"

namespace {

std::string ArgString(napi_env env, napi_value value) {
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok) return {};
  std::string text(length + 1, '\0');
  napi_get_value_string_utf8(env, value, &text[0], length + 1, &length);
  text.resize(length);
  return text;
}

napi_value MakeString(napi_env env, const std::string &text) {
  napi_value v;
  napi_create_string_utf8(env, text.data(), text.size(), &v);
  return v;
}

void Quote(const std::string &text, std::string *out) {
  out->push_back('"');
  for (unsigned char c : text) {
    if (c == '"' || c == '\\') {
      out->push_back('\\');
      out->push_back((char)c);
    } else if (c < 0x20) {
      char escaped[8];
      snprintf(escaped, sizeof escaped, "\\u%04x", c);
      *out += escaped;
    } else {
      out->push_back((char)c);
    }
  }
  out->push_back('"');
}

std::string Utf8Of(const std::u32string &text) {
  std::string out;
  for (char32_t c : text) {
    if (c < 0x80) {
      out.push_back((char)c);
    } else if (c < 0x800) {
      out.push_back((char)(0xC0 | (c >> 6)));
      out.push_back((char)(0x80 | (c & 0x3F)));
    } else if (c < 0x10000) {
      out.push_back((char)(0xE0 | (c >> 12)));
      out.push_back((char)(0x80 | ((c >> 6) & 0x3F)));
      out.push_back((char)(0x80 | (c & 0x3F)));
    } else {
      out.push_back((char)(0xF0 | (c >> 18)));
      out.push_back((char)(0x80 | ((c >> 12) & 0x3F)));
      out.push_back((char)(0x80 | ((c >> 6) & 0x3F)));
      out.push_back((char)(0x80 | (c & 0x3F)));
    }
  }
  return out;
}

// A number as JSON: the tests use whole numbers and halves, which print
// exactly.
std::string Number(double value) {
  char text[32];
  snprintf(text, sizeof text, "%.17g", value);
  return text;
}

std::string ModNames(uint32_t mods) {
  std::string out = "[";
  const std::pair<uint32_t, const char *> names[] = {
      {input::kCmd, "cmd"}, {input::kCtrl, "ctrl"}, {input::kOpt, "opt"}, {input::kShift, "shift"}, {input::kFn, "fn"}};
  bool first = true;
  for (const auto &name : names) {
    if (!(mods & name.first)) continue;
    if (!first) out += ",";
    out += std::string("\"") + name.second + "\"";
    first = false;
  }
  return out + "]";
}

napi_value Parse(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  std::string error;
  if (argc < 1 || input::ParseRules(ArgString(env, argv[0]), &error)) {
    napi_value null;
    napi_get_null(env, &null);
    return argc < 1 ? MakeString(env, "no rules") : null;
  }
  return MakeString(env, error);
}

napi_value Run(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 2) return MakeString(env, "null");
  input::Engine engine;
  std::string error;
  engine.SetRules(input::ParseRules(ArgString(env, argv[0]), &error));
  input::Json events;
  if (!input::JsonReader(ArgString(env, argv[1])).Read(&events) || events.type != input::Json::Array) {
    return MakeString(env, "null");
  }
  std::string out = "[";
  bool first = true;
  for (const auto &item : events.items) {
    if (!first) out += ",";
    first = false;
    auto text = [&](const char *name) {
      const input::Json *value = item.Field(name);
      return value && value->type == input::Json::String ? value->string : std::string();
    };
    auto number = [&](const char *name) {
      const input::Json *value = item.Field(name);
      return value && value->type == input::Json::Number ? value->number : 0.0;
    };
    std::string type = text("type");
    std::string app = text("app");
    if (type == "pointer") {
      engine.Pointer();
      out += "{}";
      continue;
    }
    if (type == "secure") {
      const input::Json *on = item.Field("on");
      engine.SetSecure(on && on->boolean);
      out += "{}";
      continue;
    }
    if (type == "rules") {
      // Pushed at `at`, which is when a lock in them starts its time.
      engine.SetRules(input::ParseRules(text("rules"), &error), number("at"));
      out += "{}";
      continue;
    }
    if (type == "frame") {
      int dx = 0, dy = 0;
      bool more = engine.GlideFrame(number("at"), &dx, &dy);
      out += "{\"frame\":[" + std::to_string(dx) + "," + std::to_string(dy) + "],\"more\":" +
             (more ? "true" : "false") + "}";
      continue;
    }
    if (type == "stop") {
      // The tap stopped, as it does before it starts again.
      engine.Clear();
      engine.SetRules(nullptr);
      out += "{}";
      continue;
    }
    input::Outcome outcome;
    bool scrolled = false;
    int looked = 0;
    if (type == "mouse-down" || type == "mouse-up" || type == "drag") {
      input::MouseEvent event;
      event.type = type == "mouse-down" ? input::MouseEvent::kDown
                   : type == "mouse-up" ? input::MouseEvent::kUp
                                        : input::MouseEvent::kDrag;
      event.button = (int)number("button");
      input::detail::ReadMods(item.Field("mods"), &event.mods);
      event.x = number("x");
      event.y = number("y");
      event.at = number("at");
      std::string under = text("under");
      event.under = [&under, &looked](input::ButtonTarget target) {
        looked++;
        return (target == input::kFullScreenButton && under == "full-screen-button") ||
               (target == input::kFrontAppDockIcon && under == "front-app-dock-icon");
      };
      outcome = engine.Button(event, app);
    } else if (type == "media") {
      input::MediaEvent event;
      event.key = (int)number("key");
      const input::Json *up = item.Field("up");
      event.down = !(up && up->boolean);
      const input::Json *repeat = item.Field("repeat");
      event.repeat = repeat && repeat->boolean;
      event.at = number("at");
      outcome = engine.Media(event, app);
    } else if (type == "scroll") {
      input::ScrollEvent event;
      event.dx = number("dx");
      event.dy = number("dy");
      const input::Json *continuous = item.Field("continuous");
      event.continuous = continuous && continuous->boolean;
      event.device = (uint64_t)number("device");
      input::detail::ReadMods(item.Field("mods"), &event.mods);
      event.at = number("at");
      outcome = engine.Scroll(event, app);
      scrolled = true;
    } else {
      input::KeyEvent event;
      event.type =
          type == "up" ? input::KeyEvent::kUp : type == "flags" ? input::KeyEvent::kFlags : input::KeyEvent::kDown;
      event.key = (int)number("key");
      input::detail::ReadMods(item.Field("mods"), &event.mods);
      const input::Json *repeat = item.Field("repeat");
      event.repeat = repeat && repeat->boolean;
      input::Decode(text("chars"), &event.chars);
      event.at = number("at");
      outcome = engine.Key(event, app);
    }
    out += "{\"action\":";
    out += outcome.action == input::Outcome::kDrop ? "\"drop\"" : outcome.action == input::Outcome::kChange ? "\"change\"" : "\"pass\"";
    if (outcome.action == input::Outcome::kChange && scrolled && outcome.setLines) {
      out += ",\"lines\":{\"x\":" + std::to_string(outcome.linesX) + ",\"y\":" + std::to_string(outcome.linesY) + "}";
    } else if (outcome.action == input::Outcome::kChange && scrolled) {
      out += std::string(",\"flip\":[") + (outcome.flipX ? "\"x\"" : "") +
             (outcome.flipX && outcome.flipY ? "," : "") + (outcome.flipY ? "\"y\"" : "") + "]";
    } else if (outcome.action == input::Outcome::kChange) {
      out += ",\"key\":" + std::to_string(outcome.key) + ",\"mods\":" + ModNames(outcome.mods);
    }
    if (outcome.glide) out += ",\"glide\":true";
    if (outcome.press == input::Outcome::kPressKey) {
      out += ",\"press\":{\"key\":" + std::to_string(outcome.pressKey) + ",\"mods\":" + ModNames(outcome.pressMods) + "}";
    } else if (outcome.press == input::Outcome::kPressCapsLock) {
      out += ",\"press\":\"caps-lock\"";
    }
    out += ",\"matches\":[";
    for (size_t i = 0; i < outcome.matches.size(); i++) {
      const input::Match &match = outcome.matches[i];
      if (i) out += ",";
      out += "[";
      Quote(match.kind, &out);
      out += ",";
      Quote(match.id, &out);
      if (match.hasPoint) {
        out += ",{\"x\":" + Number(match.x) + ",\"y\":" + Number(match.y) + "}";
      }
      if (match.hasScroll) {
        out += ",{\"dx\":" + Number(match.dx) + ",\"dy\":" + Number(match.dy) +
               ",\"continuous\":" + (match.continuous ? "true" : "false") + ",\"device\":\"" +
               (match.device ? std::to_string(match.device) : std::string()) + "\"}";
      }
      if (!match.ended.empty()) {
        out += ",{\"ended\":";
        Quote(match.ended, &out);
        out += "}";
      }
      if (match.hasWord) {
        out += ",{\"text\":";
        Quote(match.text, &out);
        out += ",\"before\":";
        Quote(match.before, &out);
        out += "}";
      }
      out += "]";
    }
    out += "]";
    if (looked) out += ",\"looked\":" + std::to_string(looked);
    out += ",\"typed\":";
    Quote(Utf8Of(engine.Typed(app)), &out);
    out += "}";
  }
  return MakeString(env, out + "]");
}

napi_value CatchesFullScreen(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  input::Json json;
  window_button::Facts facts;
  if (argc >= 1 && input::JsonReader(ArgString(env, argv[0])).Read(&json) && json.type == input::Json::Object) {
    auto text = [&](const char *name) {
      const input::Json *value = json.Field(name);
      return value && value->type == input::Json::String ? value->string : std::string();
    };
    auto flag = [&](const char *name) {
      const input::Json *value = json.Field(name);
      return value && value->boolean;
    };
    facts.role = text("role");
    facts.subrole = text("subrole");
    facts.inWindow = flag("inWindow");
    facts.windowSubrole = text("windowSubrole");
    facts.fullScreen = flag("fullScreen");
    facts.sizable = flag("sizable");
    facts.movable = flag("movable");
  }
  napi_value result;
  napi_get_boolean(env, window_button::CatchesFullScreen(facts), &result);
  return result;
}

napi_value HidesFrontApp(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  input::Json json;
  dock_click::Facts facts;
  if (argc >= 1 && input::JsonReader(ArgString(env, argv[0])).Read(&json) && json.type == input::Json::Object) {
    auto text = [&](const char *name) {
      const input::Json *value = json.Field(name);
      return value && value->type == input::Json::String ? value->string : std::string();
    };
    const input::Json *windows = json.Field("frontWindows");
    facts.role = text("role");
    facts.subrole = text("subrole");
    facts.owner = text("owner");
    facts.item = text("item");
    facts.front = text("front");
    facts.frontWindows = windows && windows->type == input::Json::Number ? (int)windows->number : 0;
  }
  napi_value result;
  napi_get_boolean(env, dock_click::HidesFrontApp(facts), &result);
  return result;
}

}  // namespace

NAPI_MODULE_INIT() {
  napi_value fn;
  napi_create_function(env, "parse", NAPI_AUTO_LENGTH, Parse, nullptr, &fn);
  napi_set_named_property(env, exports, "parse", fn);
  napi_create_function(env, "run", NAPI_AUTO_LENGTH, Run, nullptr, &fn);
  napi_set_named_property(env, exports, "run", fn);
  napi_create_function(env, "catchesFullScreen", NAPI_AUTO_LENGTH, CatchesFullScreen, nullptr, &fn);
  napi_set_named_property(env, exports, "catchesFullScreen", fn);
  napi_create_function(env, "hidesFrontApp", NAPI_AUTO_LENGTH, HidesFrontApp, nullptr, &fn);
  napi_set_named_property(env, exports, "hidesFrontApp", fn);
  return exports;
}
