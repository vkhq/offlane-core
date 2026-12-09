// SPDX-License-Identifier: GPL-3.0-or-later
// The input monitor's matching, in plain C++: no macOS, Node or Objective-C,
// so the same code runs in the event tap (input_tap.mm) and in the unit
// tests' small binding (tests/native/input_engine_binding.cc), and could move
// into another process unchanged.
//
// The core pushes its rules down as one versioned JSON object, checked first
// by shared/input/rules.ts. They are read here a second time, defensively,
// and compiled into lists and a trie that never change once made: a new set
// is swapped in whole, so the tap never sees half of one. Everything that
// changes as keys are pressed (what was typed, keys held down, the double-tap
// timers) is kept by the Engine, which is used only on the tap's own thread.
//
// Nothing here runs JavaScript. Only matches go on to the core.
#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <functional>
#include <initializer_list>
#include <iterator>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <utility>
#include <vector>

namespace input {

// ---- A small JSON reader, enough for the rules

struct Json {
  enum Type { Null, Bool, Number, String, Array, Object } type = Null;
  bool boolean = false;
  double number = 0;
  std::string string;
  std::vector<Json> items;
  std::vector<std::pair<std::string, Json>> fields;

  const Json *Field(const char *name) const {
    for (const auto &field : fields) {
      if (field.first == name) return &field.second;
    }
    return nullptr;
  }
};

class JsonReader {
 public:
  explicit JsonReader(const std::string &text) : text_(text) {}

  // Reads the whole text as one value; false if it isn't JSON, nests too
  // deep, or has anything after the value.
  bool Read(Json *out) {
    if (!Value(out, 0)) return false;
    Space();
    return at_ == text_.size();
  }

 private:
  static constexpr int kMaxDepth = 16;
  const std::string &text_;
  size_t at_ = 0;

  void Space() {
    while (at_ < text_.size() && (text_[at_] == ' ' || text_[at_] == '\t' || text_[at_] == '\n' || text_[at_] == '\r')) at_++;
  }
  bool Literal(const char *word) {
    size_t length = std::char_traits<char>::length(word);
    if (text_.compare(at_, length, word) != 0) return false;
    at_ += length;
    return true;
  }
  static void Utf8(uint32_t c, std::string *out) {
    if (c < 0x80) {
      out->push_back((char)c);
    } else if (c < 0x800) {
      out->push_back((char)(0xC0 | (c >> 6)));
      out->push_back((char)(0x80 | (c & 0x3F)));
    } else if (c < 0x10000) {
      out->push_back((char)(0xE0 | (c >> 12)));
      out->push_back((char)(0x80 | ((c >> 6) & 0x3F)));
      out->push_back((char)(0x80 | (c & 0x3F)));
    } else {
      out->push_back((char)(0xF0 | (c >> 18)));
      out->push_back((char)(0x80 | ((c >> 12) & 0x3F)));
      out->push_back((char)(0x80 | ((c >> 6) & 0x3F)));
      out->push_back((char)(0x80 | (c & 0x3F)));
    }
  }
  bool Hex4(uint32_t *out) {
    if (at_ + 4 > text_.size()) return false;
    uint32_t value = 0;
    for (int i = 0; i < 4; i++) {
      char c = text_[at_++];
      value <<= 4;
      if (c >= '0' && c <= '9') value |= (uint32_t)(c - '0');
      else if (c >= 'a' && c <= 'f') value |= (uint32_t)(c - 'a' + 10);
      else if (c >= 'A' && c <= 'F') value |= (uint32_t)(c - 'A' + 10);
      else return false;
    }
    *out = value;
    return true;
  }
  bool StringValue(std::string *out) {
    if (at_ >= text_.size() || text_[at_] != '"') return false;
    at_++;
    while (at_ < text_.size()) {
      char c = text_[at_++];
      if (c == '"') return true;
      if ((unsigned char)c < 0x20) return false;
      if (c != '\\') {
        out->push_back(c);
        continue;
      }
      if (at_ >= text_.size()) return false;
      char escape = text_[at_++];
      switch (escape) {
        case '"': out->push_back('"'); break;
        case '\\': out->push_back('\\'); break;
        case '/': out->push_back('/'); break;
        case 'b': out->push_back('\b'); break;
        case 'f': out->push_back('\f'); break;
        case 'n': out->push_back('\n'); break;
        case 'r': out->push_back('\r'); break;
        case 't': out->push_back('\t'); break;
        case 'u': {
          uint32_t unit = 0;
          if (!Hex4(&unit)) return false;
          // A pair of surrogates is one character; one alone is refused.
          if (unit >= 0xD800 && unit <= 0xDBFF) {
            uint32_t low = 0;
            if (!Literal("\\u") || !Hex4(&low) || low < 0xDC00 || low > 0xDFFF) return false;
            unit = 0x10000 + ((unit - 0xD800) << 10) + (low - 0xDC00);
          } else if (unit >= 0xDC00 && unit <= 0xDFFF) {
            return false;
          }
          Utf8(unit, out);
          break;
        }
        default: return false;
      }
    }
    return false;
  }
  bool NumberValue(double *out) {
    size_t start = at_;
    if (at_ < text_.size() && text_[at_] == '-') at_++;
    while (at_ < text_.size() && ((text_[at_] >= '0' && text_[at_] <= '9') || text_[at_] == '.' || text_[at_] == 'e' ||
                                  text_[at_] == 'E' || text_[at_] == '+' || text_[at_] == '-')) {
      at_++;
    }
    if (at_ == start) return false;
    std::string part = text_.substr(start, at_ - start);
    char *end = nullptr;
    *out = std::strtod(part.c_str(), &end);
    return end && *end == '\0';
  }
  bool Value(Json *out, int depth) {
    if (depth > kMaxDepth) return false;
    Space();
    if (at_ >= text_.size()) return false;
    char c = text_[at_];
    if (c == 'n') { out->type = Json::Null; return Literal("null"); }
    if (c == 't') { out->type = Json::Bool; out->boolean = true; return Literal("true"); }
    if (c == 'f') { out->type = Json::Bool; out->boolean = false; return Literal("false"); }
    if (c == '"') { out->type = Json::String; return StringValue(&out->string); }
    if (c == '[') {
      out->type = Json::Array;
      at_++;
      Space();
      if (at_ < text_.size() && text_[at_] == ']') { at_++; return true; }
      while (true) {
        out->items.emplace_back();
        if (!Value(&out->items.back(), depth + 1)) return false;
        Space();
        if (at_ >= text_.size()) return false;
        if (text_[at_] == ',') { at_++; continue; }
        if (text_[at_] == ']') { at_++; return true; }
        return false;
      }
    }
    if (c == '{') {
      out->type = Json::Object;
      at_++;
      Space();
      if (at_ < text_.size() && text_[at_] == '}') { at_++; return true; }
      while (true) {
        Space();
        std::string name;
        if (!StringValue(&name)) return false;
        Space();
        if (at_ >= text_.size() || text_[at_] != ':') return false;
        at_++;
        out->fields.emplace_back(std::move(name), Json());
        if (!Value(&out->fields.back().second, depth + 1)) return false;
        Space();
        if (at_ >= text_.size()) return false;
        if (text_[at_] == ',') { at_++; continue; }
        if (text_[at_] == '}') { at_++; return true; }
        return false;
      }
    }
    out->type = Json::Number;
    return NumberValue(&out->number);
  }
};

// ---- Characters

// UTF-8 to code points; false if it isn't valid UTF-8.
inline bool Decode(const std::string &text, std::u32string *out) {
  for (size_t i = 0; i < text.size();) {
    unsigned char c = (unsigned char)text[i];
    uint32_t code = 0;
    int more = 0;
    if (c < 0x80) { code = c; more = 0; }
    else if ((c & 0xE0) == 0xC0) { code = c & 0x1F; more = 1; }
    else if ((c & 0xF0) == 0xE0) { code = c & 0x0F; more = 2; }
    else if ((c & 0xF8) == 0xF0) { code = c & 0x07; more = 3; }
    else return false;
    if (i + more >= text.size() && more > 0) return false;
    for (int k = 1; k <= more; k++) {
      unsigned char next = (unsigned char)text[i + k];
      if ((next & 0xC0) != 0x80) return false;
      code = (code << 6) | (next & 0x3F);
    }
    out->push_back(code);
    i += more + 1;
  }
  return true;
}

// One code point as UTF-8, added to `out`.
inline void Encode(char32_t c, std::string *out) {
  if (c < 0x80) {
    out->push_back((char)c);
  } else if (c < 0x800) {
    out->push_back((char)(0xC0 | (c >> 6)));
    out->push_back((char)(0x80 | (c & 0x3F)));
  } else if (c < 0x10000) {
    out->push_back((char)(0xE0 | (c >> 12)));
    out->push_back((char)(0x80 | ((c >> 6) & 0x3F)));
    out->push_back((char)(0x80 | (c & 0x3F)));
  } else {
    out->push_back((char)(0xF0 | (c >> 18)));
    out->push_back((char)(0x80 | ((c >> 12) & 0x3F)));
    out->push_back((char)(0x80 | ((c >> 6) & 0x3F)));
    out->push_back((char)(0x80 | (c & 0x3F)));
  }
}

// Whether a character is part of a word, for "a trigger starts a word": a
// letter or a digit in any script, but not punctuation or spaces.
inline bool IsWordChar(char32_t c) {
  if (c < 0x80) return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_';
  if (c < 0xC0) return false;  // Latin-1 punctuation and symbols.
  if (c == 0xD7 || c == 0xF7) return false;  // × and ÷.
  if (c >= 0x2000 && c <= 0x2BFF) return false;  // Punctuation, arrows, symbols.
  if (c >= 0x3000 && c <= 0x303F) return false;  // CJK punctuation.
  if (c >= 0xFF00 && c <= 0xFF0F) return false;  // Full-width punctuation.
  return true;
}

// ---- Modifiers and keys

enum Mod : uint32_t { kCmd = 1, kCtrl = 2, kOpt = 4, kShift = 8, kFn = 16 };
// The ones that must match exactly. Fn is set by macOS itself on the arrows
// and function keys, so it is only checked where a rule asks for it.
constexpr uint32_t kExactMods = kCmd | kCtrl | kOpt | kShift;

inline bool ModsMatch(uint32_t want, uint32_t have) {
  if ((want & kExactMods) != (have & kExactMods)) return false;
  return !(want & kFn) || (have & kFn);
}

// Virtual key codes, which are fixed by the hardware, not the layout.
constexpr int kKeyReturn = 36, kKeyTab = 48, kKeyDelete = 51, kKeyEscape = 53;
constexpr int kKeyRightCmd = 54, kKeyCmd = 55, kKeyShift = 56, kKeyCapsLock = 57, kKeyOpt = 58, kKeyCtrl = 59;
constexpr int kKeyRightShift = 60, kKeyRightOpt = 61, kKeyRightCtrl = 62, kKeyFn = 63;

// Which modifier a modifier key is; 0 for any other key.
inline uint32_t ModOfKey(int key) {
  switch (key) {
    case kKeyCmd: case kKeyRightCmd: return kCmd;
    case kKeyShift: case kKeyRightShift: return kShift;
    case kKeyOpt: case kKeyRightOpt: return kOpt;
    case kKeyCtrl: case kKeyRightCtrl: return kCtrl;
    case kKeyFn: return kFn;
    default: return 0;
  }
}

// Modifier keys and Caps Lock: only a double tap can be made of them.
inline bool IsModifierKey(int key) { return ModOfKey(key) != 0 || key == kKeyCapsLock; }

// ---- The rules

struct AppFilter {
  std::vector<std::string> only;
  std::vector<std::string> except;

  bool Allows(const std::string &app) const {
    if (!only.empty() && std::find(only.begin(), only.end(), app) == only.end()) return false;
    return std::find(except.begin(), except.end(), app) == except.end();
  }
};

struct KeyRule {
  std::string id;
  int key = 0;
  uint32_t mods = 0;
  bool up = false;  // Also say when it is let go of.
  AppFilter apps;
};

struct DoubleRule {
  std::string id;
  uint32_t mod = 0;
  double ms = 0;
  AppFilter apps;
};

struct RemapRule {
  std::string id;
  int fromKey = 0;
  uint32_t fromMods = 0;
  int toKey = 0;
  uint32_t toMods = 0;
  AppFilter apps;
};

// One key that, while it is held, adds modifiers to every other key pressed,
// and never reaches the app itself. Let go of quickly with nothing pressed
// meanwhile, it presses another key or turns Caps Lock on or off.
struct ComboRule {
  enum Alone { kNothing, kKey, kCapsLock };
  std::string id;
  int hold = 0;
  uint32_t mods = 0;
  Alone alone = kNothing;
  int aloneKey = 0;
  uint32_t aloneMods = 0;
  double ms = 0;
};

// The media keys, by the number macOS gives each in its system-defined
// events (NX_KEYTYPE_PLAY and those after it), not a virtual key code.
constexpr int kMediaPlay = 16, kMediaNext = 17, kMediaPrevious = 18, kMediaFast = 19, kMediaRewind = 20;

// A media key's number from the name rules give it; -1 for none.
inline int MediaKeyNamed(const std::string &name) {
  if (name == "play") return kMediaPlay;
  if (name == "next") return kMediaNext;
  if (name == "previous") return kMediaPrevious;
  if (name == "fast") return kMediaFast;
  if (name == "rewind") return kMediaRewind;
  return -1;
}

struct SwallowRule {
  std::string id;
  int key = 0;
  uint32_t mods = 0;
  // A media key, matched whatever modifiers are held, in place of `key`;
  // -1 for a key.
  int media = -1;
  // Whether what was typed lately in the app is forgotten as it goes down.
  bool forget = false;
  AppFilter apps;
};

struct Trigger {
  std::string id;
  std::u32string text;
  AppFilter apps;
};

// A word that begins with `lead`, followed as it is typed.
struct WordRule {
  std::string id;
  char32_t lead = 0;
  AppFilter apps;
};

// Mouse buttons are numbered as macOS numbers them: 0 the left, 1 the right,
// 2 the middle, then the extra ones.
constexpr int kLeftButton = 0;
constexpr int kMaxButton = 31;

// What a button rule may be kept to, which the tap looks for under the
// pointer as the button goes down: anywhere, a window's green button where
// it would take the window into full screen, or the Dock icon of the app
// in front while it has a window on screen.
enum ButtonTarget { kAnywhere = 0, kFullScreenButton = 1, kFrontAppDockIcon = 2 };

struct ButtonRule {
  std::string id;
  int button = 0;
  uint32_t mods = 0;
  bool up = false;    // Also say when it is let go of.
  bool drop = false;  // The press, its drags and its release never reach the app.
  ButtonTarget target = kAnywhere;  // Only a press on this; it needs drop.
  AppFilter apps;
};

struct DragRule {
  std::string id;
  int button = 0;
  uint32_t mods = 0;
  double ms = 0;  // Said at most this often.
  AppFilter apps;
};

struct ScrollRule {
  // kEven and kSmooth shape a notch of a wheel, after any of the others has
  // dropped it or turned it round.
  enum Change { kWatch, kDrop, kInvert, kInvertX, kInvertY, kEven, kSmooth };
  std::string id;
  // Only from a trackpad or multi-touch mouse (1), only from a notched wheel
  // (0), or from either (-1).
  int continuous = -1;
  uint32_t mods = 0;
  Change change = kWatch;
  double ms = 0;  // For watching: said at most this often.
  int lines = 0;  // For kEven: the lines each notch moves.
  int points = 0;  // For kSmooth: the points each notch glides.
  double glideMs = 0;  // For kSmooth: how long a glide takes.
  AppFilter apps;

  bool Takes(bool fromContinuous) const { return continuous < 0 || (continuous == 1) == fromContinuous; }
  bool Shapes() const { return change == kEven || change == kSmooth; }
};

// A press too soon after the same key or button came up, dropped with what
// follows from it. For keys, `button` is unused.
struct ChatterRule {
  std::string id;
  int button = 0;
  double ms = 0;
  AppFilter apps;
};

// Every key kept from the apps for a while, so the keyboard can be wiped.
struct LockRule {
  std::string id;
  double ms = 0;
};

// Every trigger, stored backwards, so that what was just typed is walked from
// its end and each trigger it ends with is found in one pass.
class TriggerTrie {
 public:
  TriggerTrie() : nodes_(1) {}

  void Add(const std::u32string &text, int trigger) {
    size_t node = 0;
    for (auto it = text.rbegin(); it != text.rend(); ++it) {
      auto found = nodes_[node].next.find(*it);
      if (found == nodes_[node].next.end()) {
        nodes_.emplace_back();
        size_t made = nodes_.size() - 1;
        nodes_[node].next[*it] = made;
        node = made;
      } else {
        node = found->second;
      }
    }
    nodes_[node].trigger = trigger;
  }

  // Calls `found(trigger, start)` for each trigger that `typed[0, end)` ends
  // with, shortest first, where `start` is the place the trigger begins.
  template <typename Found>
  void Ending(const std::u32string &typed, size_t end, Found found) const {
    size_t node = 0;
    for (size_t at = end; at > 0; at--) {
      auto next = nodes_[node].next.find(typed[at - 1]);
      if (next == nodes_[node].next.end()) return;
      node = next->second;
      if (nodes_[node].trigger >= 0) found(nodes_[node].trigger, at - 1);
    }
  }

 private:
  struct Node {
    std::map<char32_t, size_t> next;
    int trigger = -1;
  };
  std::vector<Node> nodes_;
};

struct Rules {
  std::vector<KeyRule> keys;
  std::vector<DoubleRule> doubles;
  std::vector<RemapRule> remaps;
  std::vector<ComboRule> combos;
  std::vector<SwallowRule> swallow;
  std::vector<Trigger> triggers;
  TriggerTrie trie;
  // Triggers match only once one of these follows them; empty for at once.
  std::u32string delimiters;
  std::vector<ButtonRule> buttons;
  std::vector<DragRule> drags;
  std::vector<ScrollRule> scrolls;
  std::vector<ChatterRule> keyChatter;
  std::vector<ChatterRule> buttonChatter;
  // Whether the keys are locked, and how.
  bool locks = false;
  LockRule lock;
  std::vector<WordRule> words;

  // Whether events must be changed or dropped, which needs a tap that may
  // change them, and so Accessibility as well as Input Monitoring.
  bool Active() const {
    if (!remaps.empty() || !combos.empty() || !swallow.empty()) return true;
    if (!keyChatter.empty() || !buttonChatter.empty() || locks) return true;
    for (const auto &rule : buttons) {
      if (rule.drop) return true;
    }
    for (const auto &rule : scrolls) {
      if (rule.change != ScrollRule::kWatch) return true;
    }
    return false;
  }
};

// The limits shared/input/rules.ts holds the core to.
constexpr size_t kMaxRules = 256;
constexpr size_t kMaxTriggers = 4096;
constexpr size_t kMaxTriggerLength = 32;
constexpr size_t kMaxApps = 64;
constexpr size_t kMaxIdLength = 128;
constexpr size_t kMaxDelimiters = 16;
constexpr double kMinDoubleMs = 100, kMaxDoubleMs = 1000;
constexpr size_t kMaxCombos = 1;
constexpr double kMinComboMs = 100, kMaxComboMs = 1000;
// How often a drag or scrolling may be said, and how often when a rule
// doesn't say.
constexpr double kMinReportMs = 8, kMaxReportMs = 1000, kDragMs = 50, kScrollMs = 100;
// How soon after a key or button comes up a press may be dropped, and how
// long the keys may be locked: never more than two minutes.
constexpr double kMinChatterMs = 30, kMaxChatterMs = 150;
constexpr double kMinLockMs = 1000, kMaxLockMs = 120000;
// How far a shaped notch moves, how long a smooth one glides, and how many
// points macOS takes a line of a notched wheel to be.
constexpr int kMinScrollLines = 1, kMaxScrollLines = 20;
constexpr int kMinScrollPoints = 1, kMaxScrollPoints = 400;
constexpr double kMinGlideMs = 120, kMaxGlideMs = 300;
constexpr int kPointsPerLine = 10;
// How many words can be followed, the longest followed word, and how much
// of what was typed before its lead is said with it.
constexpr size_t kMaxWords = 8;
constexpr size_t kMaxWordLength = 32;
constexpr size_t kWordBefore = 16;
// What is kept of what was typed in each app.
constexpr size_t kBufferLength = 64;
// How many apps' typing is kept at once; the one used longest ago goes.
constexpr size_t kBufferApps = 16;

namespace detail {

inline bool Fail(std::string *error, const std::string &why) {
  if (error) *error = why;
  return false;
}

inline bool ReadId(const Json &rule, std::string *id) {
  const Json *value = rule.Field("id");
  if (!value || value->type != Json::String || value->string.empty() || value->string.size() > kMaxIdLength) return false;
  *id = value->string;
  return true;
}

inline bool ReadKey(const Json *value, int *key) {
  if (!value || value->type != Json::Number) return false;
  double n = value->number;
  if (n < 0 || n > 127 || n != (double)(int)n) return false;
  *key = (int)n;
  return true;
}

inline bool ReadMod(const std::string &name, uint32_t *mod) {
  if (name == "cmd") *mod = kCmd;
  else if (name == "ctrl") *mod = kCtrl;
  else if (name == "opt") *mod = kOpt;
  else if (name == "shift") *mod = kShift;
  else if (name == "fn") *mod = kFn;
  else return false;
  return true;
}

inline bool ReadMods(const Json *value, uint32_t *mods) {
  *mods = 0;
  if (!value) return true;
  if (value->type != Json::Array) return false;
  for (const auto &item : value->items) {
    uint32_t mod = 0;
    if (item.type != Json::String || !ReadMod(item.string, &mod) || (*mods & mod)) return false;
    *mods |= mod;
  }
  return true;
}

inline bool ReadApps(const Json &rule, AppFilter *apps) {
  const Json *value = rule.Field("apps");
  if (!value) return true;
  if (value->type != Json::Object) return false;
  const Json *only = value->Field("only");
  const Json *except = value->Field("except");
  if (only && except) return false;
  const Json *list = only ? only : except;
  if (!list) return value->fields.empty();
  if (list->type != Json::Array || list->items.empty() || list->items.size() > kMaxApps) return false;
  for (const auto &item : list->items) {
    if (item.type != Json::String || item.string.empty() || item.string.size() > 255) return false;
    (only ? apps->only : apps->except).push_back(item.string);
  }
  return true;
}

inline const Json *List(const Json &root, const char *name, size_t max) {
  const Json *list = root.Field(name);
  if (!list || list->type != Json::Array || list->items.size() > max) return nullptr;
  return list;
}

// A button rule's target, if it names one.
inline bool ReadTarget(const Json *value, ButtonTarget *target) {
  if (!value) return true;
  if (value->type != Json::String) return false;
  if (value->string == "full-screen-button") {
    *target = kFullScreenButton;
    return true;
  }
  if (value->string == "front-app-dock-icon") {
    *target = kFrontAppDockIcon;
    return true;
  }
  return false;
}

// A whole number within limits.
inline bool ReadWhole(const Json *value, int min, int max, int *out) {
  if (!value || value->type != Json::Number) return false;
  double n = value->number;
  if (n < min || n > max || n != (double)(int)n) return false;
  *out = (int)n;
  return true;
}

inline bool ReadButton(const Json *value, int *button) {
  if (!value || value->type != Json::Number) return false;
  double n = value->number;
  if (n < 0 || n > kMaxButton || n != (double)(int)n) return false;
  *button = (int)n;
  return true;
}

// A time to be said by, or the default where it is left out.
inline bool ReadReportMs(const Json *value, double fallback, double *ms) {
  if (!value) {
    *ms = fallback;
    return true;
  }
  if (value->type != Json::Number || value->number < kMinReportMs || value->number > kMaxReportMs) return false;
  *ms = value->number;
  return true;
}

inline bool ReadFlag(const Json *value, bool *flag) {
  if (!value) return true;
  if (value->type != Json::Bool) return false;
  *flag = value->boolean;
  return true;
}

// A time within limits.
inline bool ReadMs(const Json *value, double min, double max, double *ms) {
  if (!value || value->type != Json::Number || value->number < min || value->number > max) return false;
  *ms = value->number;
  return true;
}

// Whether an object holds only these fields.
inline bool OnlyFields(const Json &object, std::initializer_list<const char *> known) {
  for (const auto &field : object.fields) {
    if (std::find_if(known.begin(), known.end(), [&](const char *k) { return field.first == k; }) == known.end()) {
      return false;
    }
  }
  return true;
}

}  // namespace detail

// Reads and compiles a set of rules; null, with the reason, if they are
// anything but what shared/input/rules.ts would have let through.
inline std::shared_ptr<const Rules> ParseRules(const std::string &text, std::string *error) {
  using detail::Fail;
  Json root;
  if (text.size() > (1u << 20) || !JsonReader(text).Read(&root) || root.type != Json::Object) {
    Fail(error, "not JSON");
    return nullptr;
  }
  const Json *version = root.Field("v");
  if (!version || version->type != Json::Number || version->number != 1) {
    Fail(error, "unknown version");
    return nullptr;
  }
  auto rules = std::make_shared<Rules>();
  std::vector<std::string> ids;
  auto fresh = [&](const std::string &id) {
    if (std::find(ids.begin(), ids.end(), id) != ids.end()) return false;
    ids.push_back(id);
    return true;
  };

  const Json *keys = detail::List(root, "keys", kMaxRules);
  if (!keys) { Fail(error, "keys"); return nullptr; }
  for (const auto &item : keys->items) {
    std::string id;
    if (item.type != Json::Object || !detail::ReadId(item, &id) || !fresh(id)) { Fail(error, "keys"); return nullptr; }
    if (const Json *twice = item.Field("double")) {
      DoubleRule rule;
      rule.id = id;
      const Json *ms = item.Field("ms");
      if (twice->type != Json::String || !detail::ReadMod(twice->string, &rule.mod) || rule.mod == kFn || !ms ||
          ms->type != Json::Number || ms->number < kMinDoubleMs || ms->number > kMaxDoubleMs ||
          !detail::ReadApps(item, &rule.apps)) {
        Fail(error, "keys");
        return nullptr;
      }
      rule.ms = ms->number;
      rules->doubles.push_back(std::move(rule));
      continue;
    }
    KeyRule rule;
    rule.id = id;
    const Json *up = item.Field("up");
    if (!detail::ReadKey(item.Field("key"), &rule.key) || !detail::ReadMods(item.Field("mods"), &rule.mods) ||
        (up && up->type != Json::Bool) || !detail::ReadApps(item, &rule.apps)) {
      Fail(error, "keys");
      return nullptr;
    }
    rule.up = up && up->boolean;
    rules->keys.push_back(std::move(rule));
  }

  const Json *remaps = detail::List(root, "remaps", kMaxRules);
  if (!remaps) { Fail(error, "remaps"); return nullptr; }
  for (const auto &item : remaps->items) {
    if (item.type == Json::Object && item.Field("hold")) {
      ComboRule rule;
      const Json *ms = item.Field("ms");
      const Json *alone = item.Field("alone");
      bool ok = detail::OnlyFields(item, {"id", "hold", "mods", "alone", "ms"}) && detail::ReadId(item, &rule.id) &&
                fresh(rule.id) && detail::ReadKey(item.Field("hold"), &rule.hold) && !IsModifierKey(rule.hold) &&
                detail::ReadMods(item.Field("mods"), &rule.mods) && (rule.mods & kExactMods) && ms &&
                ms->type == Json::Number && ms->number >= kMinComboMs && ms->number <= kMaxComboMs &&
                rules->combos.size() < kMaxCombos;
      if (ok && alone) {
        if (alone->type == Json::String && alone->string == "caps-lock") {
          rule.alone = ComboRule::kCapsLock;
        } else {
          rule.alone = ComboRule::kKey;
          ok = alone->type == Json::Object && detail::OnlyFields(*alone, {"key", "mods"}) &&
               detail::ReadKey(alone->Field("key"), &rule.aloneKey) &&
               detail::ReadMods(alone->Field("mods"), &rule.aloneMods) && !IsModifierKey(rule.aloneKey);
        }
      }
      if (!ok) {
        Fail(error, "remaps");
        return nullptr;
      }
      rule.ms = ms->number;
      rules->combos.push_back(std::move(rule));
      continue;
    }
    RemapRule rule;
    const Json *from = item.type == Json::Object ? item.Field("from") : nullptr;
    const Json *to = item.type == Json::Object ? item.Field("to") : nullptr;
    if (!from || !to || from->type != Json::Object || to->type != Json::Object || !detail::ReadId(item, &rule.id) ||
        !fresh(rule.id) || !detail::ReadKey(from->Field("key"), &rule.fromKey) ||
        !detail::ReadMods(from->Field("mods"), &rule.fromMods) || !detail::ReadKey(to->Field("key"), &rule.toKey) ||
        !detail::ReadMods(to->Field("mods"), &rule.toMods) || !detail::ReadApps(item, &rule.apps) ||
        IsModifierKey(rule.fromKey) || IsModifierKey(rule.toKey)) {
      Fail(error, "remaps");
      return nullptr;
    }
    rules->remaps.push_back(std::move(rule));
  }

  const Json *swallow = detail::List(root, "swallow", kMaxRules);
  if (!swallow) { Fail(error, "swallow"); return nullptr; }
  for (const auto &item : swallow->items) {
    SwallowRule rule;
    const Json *media = item.type == Json::Object ? item.Field("media") : nullptr;
    if (media) {
      if (media->type != Json::String || !detail::ReadId(item, &rule.id) || !fresh(rule.id) ||
          !detail::OnlyFields(item, {"id", "media", "apps"}) || (rule.media = MediaKeyNamed(media->string)) < 0 ||
          !detail::ReadApps(item, &rule.apps)) {
        Fail(error, "swallow");
        return nullptr;
      }
      rules->swallow.push_back(std::move(rule));
      continue;
    }
    if (item.type != Json::Object || !detail::OnlyFields(item, {"id", "key", "mods", "forget", "apps"}) ||
        !detail::ReadId(item, &rule.id) || !fresh(rule.id) || !detail::ReadKey(item.Field("key"), &rule.key) ||
        !detail::ReadMods(item.Field("mods"), &rule.mods) || !detail::ReadFlag(item.Field("forget"), &rule.forget) ||
        !detail::ReadApps(item, &rule.apps) || IsModifierKey(rule.key)) {
      Fail(error, "swallow");
      return nullptr;
    }
    rules->swallow.push_back(std::move(rule));
  }

  const Json *expansions = root.Field("expansions");
  const Json *triggers = expansions && expansions->type == Json::Object ? detail::List(*expansions, "triggers", kMaxTriggers) : nullptr;
  const Json *delimiter = expansions && expansions->type == Json::Object ? expansions->Field("delimiter") : nullptr;
  if (!triggers || !delimiter) { Fail(error, "expansions"); return nullptr; }
  if (delimiter->type == Json::String) {
    if (!Decode(delimiter->string, &rules->delimiters) || rules->delimiters.empty() ||
        rules->delimiters.size() > kMaxDelimiters) {
      Fail(error, "expansions");
      return nullptr;
    }
    for (char32_t c : rules->delimiters) {
      if (IsWordChar(c)) { Fail(error, "expansions"); return nullptr; }
    }
  } else if (delimiter->type != Json::Null) {
    Fail(error, "expansions");
    return nullptr;
  }
  for (const auto &item : triggers->items) {
    Trigger trigger;
    const Json *text = item.type == Json::Object ? item.Field("text") : nullptr;
    if (!text || text->type != Json::String || !detail::ReadId(item, &trigger.id) || !fresh(trigger.id) ||
        !Decode(text->string, &trigger.text) || trigger.text.empty() || trigger.text.size() > kMaxTriggerLength ||
        !detail::ReadApps(item, &trigger.apps)) {
      Fail(error, "expansions");
      return nullptr;
    }
    for (char32_t c : trigger.text) {
      if (c < 0x20 || c == 0x7F) { Fail(error, "expansions"); return nullptr; }
    }
    rules->trie.Add(trigger.text, (int)rules->triggers.size());
    rules->triggers.push_back(std::move(trigger));
  }

  const Json *mouse = root.Field("mouse");
  const Json *buttons = mouse && mouse->type == Json::Object ? detail::List(*mouse, "buttons", kMaxRules) : nullptr;
  const Json *drags = mouse && mouse->type == Json::Object ? detail::List(*mouse, "drags", kMaxRules) : nullptr;
  if (!buttons || !drags || !detail::OnlyFields(*mouse, {"buttons", "drags"})) { Fail(error, "mouse"); return nullptr; }
  for (const auto &item : buttons->items) {
    ButtonRule rule;
    if (item.type != Json::Object || !detail::ReadId(item, &rule.id) || !fresh(rule.id) ||
        !detail::ReadButton(item.Field("button"), &rule.button) || !detail::ReadMods(item.Field("mods"), &rule.mods) ||
        !detail::ReadFlag(item.Field("up"), &rule.up) || !detail::ReadFlag(item.Field("drop"), &rule.drop) ||
        !detail::ReadTarget(item.Field("target"), &rule.target) || !detail::ReadApps(item, &rule.apps)) {
      Fail(error, "mouse");
      return nullptr;
    }
    // A target is looked for only to keep the press from what it is on.
    if (rule.target != kAnywhere && !rule.drop) { Fail(error, "mouse"); return nullptr; }
    // A rule that dropped every plain click would leave no way to click;
    // one kept to a target leaves every other click alone.
    if (rule.drop && rule.target == kAnywhere && rule.button == kLeftButton && !(rule.mods & kExactMods)) {
      Fail(error, "mouse");
      return nullptr;
    }
    rules->buttons.push_back(std::move(rule));
  }
  for (const auto &item : drags->items) {
    DragRule rule;
    if (item.type != Json::Object || !detail::ReadId(item, &rule.id) || !fresh(rule.id) ||
        !detail::ReadButton(item.Field("button"), &rule.button) || !detail::ReadMods(item.Field("mods"), &rule.mods) ||
        !detail::ReadReportMs(item.Field("ms"), kDragMs, &rule.ms) || !detail::ReadApps(item, &rule.apps)) {
      Fail(error, "mouse");
      return nullptr;
    }
    rules->drags.push_back(std::move(rule));
  }

  const Json *scroll = root.Field("scroll");
  const Json *scrolls = scroll && scroll->type == Json::Object ? detail::List(*scroll, "rules", kMaxRules) : nullptr;
  if (!scrolls || !detail::OnlyFields(*scroll, {"rules"})) { Fail(error, "scroll"); return nullptr; }
  for (const auto &item : scrolls->items) {
    ScrollRule rule;
    bool ok = item.type == Json::Object &&
              detail::OnlyFields(item, {"id", "continuous", "mods", "change", "ms", "lines", "points", "glideMs",
                                        "apps"}) &&
              detail::ReadId(item, &rule.id) && fresh(rule.id) && detail::ReadMods(item.Field("mods"), &rule.mods) &&
              detail::ReadApps(item, &rule.apps);
    if (ok) {
      bool continuous = false;
      const Json *kind = item.Field("continuous");
      ok = detail::ReadFlag(kind, &continuous);
      if (kind) rule.continuous = continuous ? 1 : 0;
    }
    if (ok) {
      const Json *change = item.Field("change");
      if (change) {
        // A change isn't said, so it has no time to be said by.
        ok = change->type == Json::String && !item.Field("ms");
        if (change->string == "drop") rule.change = ScrollRule::kDrop;
        else if (change->string == "invert") rule.change = ScrollRule::kInvert;
        else if (change->string == "invert-x") rule.change = ScrollRule::kInvertX;
        else if (change->string == "invert-y") rule.change = ScrollRule::kInvertY;
        else if (change->string == "even") rule.change = ScrollRule::kEven;
        else if (change->string == "smooth") rule.change = ScrollRule::kSmooth;
        else ok = false;
      } else {
        ok = detail::ReadReportMs(item.Field("ms"), kScrollMs, &rule.ms);
      }
    }
    if (ok) {
      // Each shape takes its own amounts, and no other rule takes any; only
      // a notched wheel is shaped.
      bool even = rule.change == ScrollRule::kEven, smooth = rule.change == ScrollRule::kSmooth;
      ok = (item.Field("lines") != nullptr) == even && (item.Field("points") != nullptr) == smooth &&
           (item.Field("glideMs") != nullptr) == smooth && (!rule.Shapes() || rule.continuous == 0);
      if (ok && even) ok = detail::ReadWhole(item.Field("lines"), kMinScrollLines, kMaxScrollLines, &rule.lines);
      if (ok && smooth) {
        ok = detail::ReadWhole(item.Field("points"), kMinScrollPoints, kMaxScrollPoints, &rule.points) &&
             detail::ReadMs(item.Field("glideMs"), kMinGlideMs, kMaxGlideMs, &rule.glideMs);
      }
    }
    if (!ok) { Fail(error, "scroll"); return nullptr; }
    rules->scrolls.push_back(std::move(rule));
  }
  // A key held for modifiers is that rule's alone.
  for (const auto &combo : rules->combos) {
    bool taken = std::any_of(rules->remaps.begin(), rules->remaps.end(),
                             [&](const RemapRule &rule) { return rule.fromKey == combo.hold; }) ||
                 std::any_of(rules->swallow.begin(), rules->swallow.end(),
                             [&](const SwallowRule &rule) { return rule.media < 0 && rule.key == combo.hold; });
    if (taken) {
      Fail(error, "remaps");
      return nullptr;
    }
  }
  // Filters and the lock: either may be left out, for none.
  if (const Json *chatter = root.Field("chatter")) {
    const Json *keyFilters = chatter->type == Json::Object ? detail::List(*chatter, "keys", kMaxRules) : nullptr;
    const Json *buttonFilters = chatter->type == Json::Object ? detail::List(*chatter, "buttons", kMaxRules) : nullptr;
    if (!keyFilters || !buttonFilters || !detail::OnlyFields(*chatter, {"keys", "buttons"})) {
      Fail(error, "chatter");
      return nullptr;
    }
    for (const auto &item : keyFilters->items) {
      ChatterRule rule;
      if (item.type != Json::Object || !detail::ReadId(item, &rule.id) || !fresh(rule.id) ||
          !detail::OnlyFields(item, {"id", "ms", "apps"}) ||
          !detail::ReadMs(item.Field("ms"), kMinChatterMs, kMaxChatterMs, &rule.ms) ||
          !detail::ReadApps(item, &rule.apps)) {
        Fail(error, "chatter");
        return nullptr;
      }
      rules->keyChatter.push_back(std::move(rule));
    }
    for (const auto &item : buttonFilters->items) {
      ChatterRule rule;
      if (item.type != Json::Object || !detail::ReadId(item, &rule.id) || !fresh(rule.id) ||
          !detail::OnlyFields(item, {"id", "button", "ms", "apps"}) ||
          !detail::ReadButton(item.Field("button"), &rule.button) ||
          !detail::ReadMs(item.Field("ms"), kMinChatterMs, kMaxChatterMs, &rule.ms) ||
          !detail::ReadApps(item, &rule.apps)) {
        Fail(error, "chatter");
        return nullptr;
      }
      for (const auto &other : rules->buttonChatter) {
        if (other.button == rule.button) { Fail(error, "chatter"); return nullptr; }
      }
      rules->buttonChatter.push_back(std::move(rule));
    }
  }
  if (const Json *lock = root.Field("lock")) {
    if (lock->type != Json::Object || !detail::ReadId(*lock, &rules->lock.id) || !fresh(rules->lock.id) ||
        !detail::OnlyFields(*lock, {"id", "ms"}) ||
        !detail::ReadMs(lock->Field("ms"), kMinLockMs, kMaxLockMs, &rules->lock.ms)) {
      Fail(error, "lock");
      return nullptr;
    }
    rules->locks = true;
  }
  if (const Json *words = root.Field("words")) {
    const Json *list = words->type == Json::Array && words->items.size() <= kMaxWords ? words : nullptr;
    if (!list) { Fail(error, "words"); return nullptr; }
    for (const auto &item : list->items) {
      WordRule rule;
      const Json *lead = item.type == Json::Object ? item.Field("lead") : nullptr;
      std::u32string chars;
      if (!lead || lead->type != Json::String || !detail::OnlyFields(item, {"id", "lead", "apps"}) ||
          !detail::ReadId(item, &rule.id) || !fresh(rule.id) || !Decode(lead->string, &chars) || chars.size() != 1 ||
          chars[0] <= 0x20 || chars[0] == 0x7F || IsWordChar(chars[0]) || !detail::ReadApps(item, &rule.apps)) {
        Fail(error, "words");
        return nullptr;
      }
      rule.lead = chars[0];
      rules->words.push_back(std::move(rule));
    }
  }
  for (const auto &field : root.fields) {
    static const char *known[] = {"v",      "keys",   "remaps",  "swallow", "expansions",
                                  "mouse",  "scroll", "chatter", "lock",    "words"};
    if (std::find_if(std::begin(known), std::end(known), [&](const char *k) { return field.first == k; }) == std::end(known)) {
      Fail(error, "unknown field");
      return nullptr;
    }
  }
  return rules;
}

// ---- Double taps of a modifier

// A modifier pressed and let go quickly, alone, then pressed again soon
// after. A modifier held with another key, or held too long, doesn't count.
// One of these is kept for each modifier.
class DoubleTap {
 public:
  // The modifier went down, with nothing else held. If that makes a double
  // tap within `ms`, the slower of the first tap's hold and the gap after
  // it, so that each rule can hold it to its own window; otherwise -1.
  double Down(double at, double ms) {
    if (state_ == kReleased && at - since_ <= ms) {
      state_ = kIdle;
      return std::max(held_, at - since_);
    }
    state_ = kPressed;
    since_ = at;
    return -1;
  }
  // The modifier was let go of.
  void Up(double at, double ms) {
    if (state_ == kPressed && at - since_ <= ms) {
      state_ = kReleased;
      held_ = at - since_;
      since_ = at;
    } else {
      state_ = kIdle;
    }
  }
  // Something else happened in between: a key, another modifier, a click.
  void Reset() { state_ = kIdle; }

 private:
  enum State { kIdle, kPressed, kReleased } state_ = kIdle;
  double since_ = 0;
  double held_ = 0;
};

// ---- The engine

struct KeyEvent {
  enum Type { kDown, kUp, kFlags } type = kDown;
  int key = 0;
  // The modifiers held, after this event.
  uint32_t mods = 0;
  bool repeat = false;
  // What it types, as the layout and input method say; empty for none.
  std::u32string chars;
  // Milliseconds on a clock that only goes forward.
  double at = 0;
};

struct MouseEvent {
  enum Type { kDown, kUp, kDrag } type = kDown;
  int button = 0;
  uint32_t mods = 0;
  // Where the pointer is, in points from the top left of the main display.
  double x = 0, y = 0;
  double at = 0;
  // Whether a target is under the pointer. Asked only as a button goes
  // down, only for a rule kept to that target that matches otherwise, and
  // at most once for each target, as it asks macOS and takes time. Left
  // out, nothing is.
  std::function<bool(ButtonTarget)> under;
};

struct ScrollEvent {
  // How far, in points; up and left are positive, as macOS gives them.
  double dx = 0, dy = 0;
  // From a trackpad or multi-touch mouse, rather than a notched wheel.
  bool continuous = false;
  // The device it came from; 0 where macOS doesn't say.
  uint64_t device = 0;
  uint32_t mods = 0;
  double at = 0;
};

// A smooth notch's glide: the points still to move on each axis, eased out
// from when the last notch came. A notch while one glides adds to what is
// left of it and eases from there, so a quick turn of the wheel runs on
// rather than starting over; one the other way leaves what was left. Every
// point added is moved, to the point, by the end of the glide, however late
// or unevenly its frames come. The tap asks for each frame on its own timer.
constexpr int kMaxGlidePoints = 4000;

class Glide {
 public:
  void Add(int dx, int dy, double ms, double at) {
    x_.Add(dx);
    y_.Add(dy);
    start_ = at;
    ms_ = ms;
    running_ = x_.total != 0 || y_.total != 0;
  }

  // How far to move in the frame at `at`, on each axis; whether there is
  // more to come after it.
  bool Step(double at, int *dx, int *dy) {
    *dx = *dy = 0;
    if (!running_) return false;
    double t = ms_ > 0 ? (at - start_) / ms_ : 1;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    // Eased out: quick at first, as a notch is, then settling.
    double eased = 1 - (1 - t) * (1 - t) * (1 - t);
    *dx = x_.Step(eased);
    *dy = y_.Step(eased);
    if (t >= 1) *this = Glide();
    return running_;
  }

  bool Running() const { return running_; }

 private:
  struct Axis {
    int total = 0;  // What this glide moves, from where it began.
    int moved = 0;  // What it has moved so far.

    void Add(int d) {
      int left = total - moved;
      total = d == 0 || left == 0 || (left > 0) == (d > 0) ? left + d : d;
      // However fast the wheel turns, a glide never runs away.
      total = std::max(-kMaxGlidePoints, std::min(kMaxGlidePoints, total));
      moved = 0;
    }
    int Step(double eased) {
      // At the end, eased is exactly 1, so all of it has been moved.
      int want = (int)std::lround(total * eased);
      int d = want - moved;
      moved = want;
      return d;
    }
  };
  Axis x_, y_;
  double start_ = 0, ms_ = 0;
  bool running_ = false;
};

// A media key, as macOS sends it in a system-defined event.
struct MediaEvent {
  int key = 0;
  bool down = true;
  bool repeat = false;
  double at = 0;
};

struct Match {
  // "down", "up", "double", "expand", "drag" or "scroll".
  std::string kind;
  std::string id;
  // Mouse buttons and drags: where the pointer was.
  bool hasPoint = false;
  double x = 0, y = 0;
  // Scrolling: how much since it was last said, and from what.
  bool hasScroll = false;
  double dx = 0, dy = 0;
  bool continuous = false;
  uint64_t device = 0;
  // An expansion that matched once a delimiter followed it: that delimiter,
  // as UTF-8, so that it can be typed again after the expansion. Empty for
  // one that matched as its last character was typed.
  std::string ended;
  // A followed word, as UTF-8: what was typed after its lead, and what just
  // before it. A "word" match without one says the word has ended.
  bool hasWord = false;
  std::string text, before;

  Match(std::string kind, std::string id) : kind(std::move(kind)), id(std::move(id)) {}
  static Match At(const char *kind, const std::string &id, const MouseEvent &event) {
    Match match(kind, id);
    match.hasPoint = true;
    match.x = event.x;
    match.y = event.y;
    return match;
  }
};

struct Outcome {
  enum Action { kPass, kDrop, kChange } action = kPass;
  // For kChange of a key: the key and modifiers it becomes.
  int key = 0;
  uint32_t mods = 0;
  // Something to do as well, after this event: press a key and let it go
  // (with these modifiers), or turn Caps Lock on or off. Only a combo key
  // let go of alone asks for one.
  enum Press { kNoPress, kPressKey, kPressCapsLock } press = kNoPress;
  int pressKey = 0;
  uint32_t pressMods = 0;
  // For kChange of scrolling: which way round each axis turns, or, where
  // a notch is made even, the lines it moves on each axis instead, any
  // turning round included.
  bool flipX = false, flipY = false;
  bool setLines = false;
  int linesX = 0, linesY = 0;
  // For kDrop of a smooth notch: a glide is under way in its place, and
  // the tap must ask for its frames (Engine::GlideFrame).
  bool glide = false;
  std::vector<Match> matches;
};

class Engine {
 public:
  // Swaps in a new set of rules whole. Keys held down keep what was decided
  // as they went down, so a key swallowed is also swallowed as it comes up.
  // `now` is on the clock events are timed by: a lock not seen before
  // starts its time then. One seen before keeps the time it had, even
  // across a stop and start, so pushing it again never makes it longer.
  void SetRules(std::shared_ptr<const Rules> rules, double now = 0) {
    if (rules && rules->locks) {
      std::shared_ptr<const LockTime> was = std::atomic_load(&lock_);
      if (!was || was->id != rules->lock.id) {
        std::atomic_store(&lock_, std::make_shared<const LockTime>(LockTime{rules->lock.id, now + rules->lock.ms}));
      }
    }
    std::atomic_store(&rules_, std::move(rules));
  }
  std::shared_ptr<const Rules> GetRules() const { return std::atomic_load(&rules_); }

  // Whether these rules lock the keys at this moment: they have a lock, and
  // its time isn't up.
  bool Locked(const Rules &rules, double at) const {
    if (!rules.locks) return false;
    std::shared_ptr<const LockTime> lock = std::atomic_load(&lock_);
    return lock && lock->id == rules.lock.id && at < lock->until;
  }

  // Secure input: nothing typed is kept or matched, and what was is forgotten.
  void SetSecure(bool secure) {
    secure_ = secure;
    if (secure) buffers_.clear();
  }
  bool Secure() const { return secure_; }

  // A click: the caret may have moved, and it breaks a double tap. Made
  // while a combo key is held, it means the key wasn't pressed alone.
  void Pointer() {
    buffers_.clear();
    for (auto &tap : taps_) tap.second.Reset();
    combo_.used = true;
  }

  // Forgets everything typed and held; for stopping.
  void Clear() {
    buffers_.clear();
    taps_.clear();
    swallowed_.clear();
    remapped_.clear();
    watched_.clear();
    droppedButtons_.clear();
    watchedButtons_.clear();
    swallowedMedia_.clear();
    dragSaid_.clear();
    scrolled_.clear();
    glide_ = Glide();
    combo_ = Held();
    lockedKeys_.clear();
    lockedMedia_.clear();
    chatterKeys_.clear();
    chatterButtons_.clear();
    keyUp_.clear();
    buttonUp_.clear();
    words_.clear();
  }

  // A mouse button pressed, let go of, or held while the pointer moves.
  Outcome Button(const MouseEvent &event, const std::string &app) {
    Outcome outcome;
    std::shared_ptr<const Rules> rules = GetRules();
    // A press that came too soon was dropped, and its drags and release go
    // the same way, whatever the rules are now.
    if (chatterButtons_.count(event.button)) {
      outcome.action = Outcome::kDrop;
      if (event.type == MouseEvent::kUp) {
        chatterButtons_.erase(event.button);
        buttonUp_[event.button] = event.at;
      }
      return outcome;
    }
    if (event.type == MouseEvent::kUp) buttonUp_[event.button] = event.at;
    if (event.type == MouseEvent::kDown && rules &&
        TooSoon(rules->buttonChatter, true, event.button, buttonUp_, event.at, app)) {
      // It never reached the app, so the caret didn't move.
      outcome.action = Outcome::kDrop;
      chatterButtons_.insert(event.button);
      return outcome;
    }
    if (event.type == MouseEvent::kDown) {
      // The caret may have moved, and it breaks a double tap.
      Pointer();
      dragSaid_.clear();
    }
    if (event.type == MouseEvent::kUp) {
      // A button held down goes up the way it went down, whatever the rules
      // are now, so an app never sees a release without its press.
      auto dropped = droppedButtons_.find(event.button);
      if (dropped != droppedButtons_.end()) {
        outcome.action = Outcome::kDrop;
        outcome.matches.push_back(Match::At("up", dropped->second, event));
        droppedButtons_.erase(dropped);
        return outcome;
      }
      auto watched = watchedButtons_.find(event.button);
      if (watched != watchedButtons_.end()) {
        for (const auto &id : watched->second) outcome.matches.push_back(Match::At("up", id, event));
        watchedButtons_.erase(watched);
      }
      return outcome;
    }
    if (event.type == MouseEvent::kDrag) {
      if (droppedButtons_.count(event.button)) outcome.action = Outcome::kDrop;
      if (!rules) return outcome;
      for (const auto &rule : rules->drags) {
        if (rule.button != event.button || !ModsMatch(rule.mods, event.mods) || !rule.apps.Allows(app)) continue;
        auto said = dragSaid_.find(rule.id);
        if (said != dragSaid_.end() && event.at - said->second < rule.ms) continue;
        dragSaid_[rule.id] = event.at;
        outcome.matches.push_back(Match::At("drag", rule.id, event));
      }
      return outcome;
    }
    if (!rules) return outcome;
    // A press while the same button is still held as dropped (which macOS
    // shouldn't send) goes the same way.
    if (droppedButtons_.count(event.button)) {
      outcome.action = Outcome::kDrop;
      return outcome;
    }
    // What is under the pointer, asked for once for each target.
    std::map<ButtonTarget, bool> looked;
    auto under = [&event, &looked](ButtonTarget target) {
      auto seen = looked.find(target);
      if (seen != looked.end()) return seen->second;
      bool there = event.under && event.under(target);
      looked[target] = there;
      return there;
    };
    for (const auto &rule : rules->buttons) {
      if (!rule.drop || rule.button != event.button || !ModsMatch(rule.mods, event.mods) || !rule.apps.Allows(app)) {
        continue;
      }
      if (rule.target != kAnywhere && !under(rule.target)) continue;
      outcome.action = Outcome::kDrop;
      droppedButtons_[event.button] = rule.id;
      outcome.matches.push_back(Match::At("down", rule.id, event));
      return outcome;
    }
    for (const auto &rule : rules->buttons) {
      if (rule.drop || rule.button != event.button || !ModsMatch(rule.mods, event.mods) || !rule.apps.Allows(app)) {
        continue;
      }
      outcome.matches.push_back(Match::At("down", rule.id, event));
      if (rule.up) watchedButtons_[event.button].push_back(rule.id);
    }
    return outcome;
  }

  // Scrolling: dropped or turned round by the first rule that does, then
  // shaped by the first rule that shapes it, then watched as the app will
  // see it.
  Outcome Scroll(const ScrollEvent &event, const std::string &app) {
    Outcome outcome;
    std::shared_ptr<const Rules> rules = GetRules();
    if (!rules) return outcome;
    double dx = event.dx, dy = event.dy;
    for (const auto &rule : rules->scrolls) {
      if (rule.change == ScrollRule::kWatch || rule.Shapes() || !rule.Takes(event.continuous) ||
          !ModsMatch(rule.mods, event.mods) || !rule.apps.Allows(app)) {
        continue;
      }
      if (rule.change == ScrollRule::kDrop) {
        outcome.action = Outcome::kDrop;
        return outcome;
      }
      outcome.action = Outcome::kChange;
      outcome.flipX = rule.change == ScrollRule::kInvert || rule.change == ScrollRule::kInvertX;
      outcome.flipY = rule.change == ScrollRule::kInvert || rule.change == ScrollRule::kInvertY;
      if (outcome.flipX) dx = -dx;
      if (outcome.flipY) dy = -dy;
      break;
    }
    for (const auto &rule : rules->scrolls) {
      if (!rule.Shapes() || !rule.Takes(event.continuous) || !ModsMatch(rule.mods, event.mods) ||
          !rule.apps.Allows(app)) {
        continue;
      }
      // Only which way it went is kept of a notch: how far macOS took it,
      // faster as the wheel turns faster, is what is being taken away.
      int signX = dx > 0 ? 1 : dx < 0 ? -1 : 0, signY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
      if (rule.change == ScrollRule::kEven) {
        outcome.action = Outcome::kChange;
        outcome.setLines = true;
        outcome.linesX = signX * rule.lines;
        outcome.linesY = signY * rule.lines;
        dx = outcome.linesX * kPointsPerLine;
        dy = outcome.linesY * kPointsPerLine;
      } else if (signX != 0 || signY != 0) {
        // The notch never reaches the app: the glide moves it instead.
        outcome.action = Outcome::kDrop;
        outcome.glide = true;
        glide_.Add(signX * rule.points, signY * rule.points, rule.glideMs, event.at);
        dx = signX * rule.points;
        dy = signY * rule.points;
      }
      break;
    }
    for (const auto &rule : rules->scrolls) {
      if (rule.change != ScrollRule::kWatch || !rule.Takes(event.continuous) || !ModsMatch(rule.mods, event.mods) ||
          !rule.apps.Allows(app)) {
        continue;
      }
      Scrolled &sum = scrolled_[rule.id];
      // What another device scrolled isn't added to this one's.
      if (sum.started && (sum.device != event.device || sum.continuous != event.continuous)) {
        sum.dx = sum.dy = 0;
      }
      sum.device = event.device;
      sum.continuous = event.continuous;
      sum.dx += dx;
      sum.dy += dy;
      if (sum.started && event.at - sum.said < rule.ms) continue;
      Match match("scroll", rule.id);
      match.hasScroll = true;
      match.dx = sum.dx;
      match.dy = sum.dy;
      match.continuous = event.continuous;
      match.device = event.device;
      outcome.matches.push_back(std::move(match));
      sum.started = true;
      sum.said = event.at;
      sum.dx = sum.dy = 0;
    }
    return outcome;
  }

  // The next frame of a smooth notch's glide, at `at`: how far to scroll on
  // each axis, in points; whether there is more to come.
  bool GlideFrame(double at, int *dx, int *dy) { return glide_.Step(at, dx, dy); }
  bool Gliding() const { return glide_.Running(); }

  // A media key pressed or let go of: dropped if a rule swallows it. One
  // held down goes up the way it went down, whatever the rules are now.
  Outcome Media(const MediaEvent &event, const std::string &app) {
    Outcome outcome;
    // One pressed while the keys were locked comes up the same way.
    if (lockedMedia_.count(event.key)) {
      outcome.action = Outcome::kDrop;
      if (!event.down) lockedMedia_.erase(event.key);
      return outcome;
    }
    std::shared_ptr<const Rules> locking = GetRules();
    if (event.down && locking && Locked(*locking, event.at)) {
      outcome.action = Outcome::kDrop;
      // A repeat is of a key held since before the lock.
      if (!event.repeat) lockedMedia_.insert(event.key);
      return outcome;
    }
    auto held = swallowedMedia_.find(event.key);
    if (!event.down) {
      if (held == swallowedMedia_.end()) return outcome;
      outcome.action = Outcome::kDrop;
      outcome.matches.push_back({"up", held->second});
      swallowedMedia_.erase(held);
      return outcome;
    }
    if (held != swallowedMedia_.end()) {
      // Held down: its repeats go the same way, said only once.
      outcome.action = Outcome::kDrop;
      return outcome;
    }
    std::shared_ptr<const Rules> rules = GetRules();
    if (!rules) return outcome;
    for (const auto &rule : rules->swallow) {
      if (rule.media != event.key || rule.media < 0 || !rule.apps.Allows(app)) continue;
      outcome.action = Outcome::kDrop;
      // A repeat whose first press went through before the rule came is
      // dropped too, but isn't said to have gone down.
      if (!event.repeat) {
        swallowedMedia_[event.key] = rule.id;
        outcome.matches.push_back({"down", rule.id});
      }
      return outcome;
    }
    return outcome;
  }

  // What was typed lately in an app, for the tests.
  std::u32string Typed(const std::string &app) const {
    for (const auto &buffer : buffers_) {
      if (buffer.app == app) return buffer.typed;
    }
    return {};
  }

  Outcome Key(const KeyEvent &pressed, const std::string &app) {
    Outcome outcome = KeyAlone(pressed, app);
    // What is typed changes only as a key goes down; each word followed is
    // looked at again then, whatever became of the key.
    if (pressed.type == KeyEvent::kDown) {
      std::shared_ptr<const Rules> rules = GetRules();
      if (rules) Words(*rules, app, &outcome);
    }
    return outcome;
  }

 private:
  Outcome KeyAlone(const KeyEvent &pressed, const std::string &app) {
    Outcome outcome;
    // A key that went down while locked, or too soon, goes up the same way,
    // and its repeats with it, whatever the rules are now.
    if (pressed.type != KeyEvent::kFlags && Kept(pressed, &outcome)) return outcome;
    std::shared_ptr<const Rules> rules = GetRules();
    // While the keys are locked, and for a key pressed again too soon, the
    // combo key too.
    if (rules && Locked(*rules, pressed.at) && Lock(pressed, app, &outcome)) return outcome;
    if (rules && pressed.type == KeyEvent::kDown && !pressed.repeat && !IsModifierKey(pressed.key) &&
        TooSoon(rules->keyChatter, false, pressed.key, keyUp_, pressed.at, app)) {
      outcome.action = Outcome::kDrop;
      chatterKeys_.insert(pressed.key);
      return outcome;
    }
    // A combo key, held or let go of, whatever the rules are now: one held
    // down goes up the way it went down.
    if (pressed.type != KeyEvent::kFlags && Combo(rules.get(), pressed, &outcome)) return outcome;
    if (!rules) return outcome;
    if (pressed.type == KeyEvent::kFlags) {
      // A modifier pressed with a combo key held means it wasn't alone.
      if (combo_.held) combo_.used = true;
      Flags(*rules, pressed, app, &outcome);
      return outcome;
    }
    // While a combo key is held, every other key has its modifiers too, and
    // is matched as the app will see it.
    KeyEvent event = pressed;
    if (combo_.held) {
      event.mods |= combo_.rule.mods;
      if (event.type == KeyEvent::kDown) combo_.used = true;
    }
    // Any other key between two taps of a modifier spoils the double tap.
    if (event.type == KeyEvent::kDown) {
      for (auto &tap : taps_) tap.second.Reset();
    }

    // Swallowed first, as the person pressed it.
    if (Swallow(*rules, event, app, &outcome)) return outcome;

    // Then changed into another key.
    int key = event.key;
    uint32_t mods = event.mods;
    if (Remap(*rules, event, app, &key, &mods)) {
      outcome.action = Outcome::kChange;
      outcome.key = key;
      outcome.mods = mods;
    } else if (event.mods != pressed.mods) {
      outcome.action = Outcome::kChange;
      outcome.key = event.key;
      outcome.mods = event.mods;
    }

    // Then watched, as the app will see it.
    Watch(*rules, event.type, key, mods, event.repeat, app, &outcome);

    // And what it types is kept, unless it was changed into something else.
    if (event.type == KeyEvent::kDown && outcome.action == Outcome::kPass) Type(*rules, event, app, &outcome);
    else if (event.type == KeyEvent::kDown) Forget(app);
    return outcome;
  }

  struct Buffer {
    std::string app;
    std::u32string typed;
  };

  std::shared_ptr<const Rules> rules_;
  bool secure_ = false;
  // Most recently typed in first.
  std::vector<Buffer> buffers_;
  std::map<uint32_t, DoubleTap> taps_;
  // Keys held down that were swallowed or changed, by key code, with the id
  // of the rule, so that they are treated the same as they come up.
  std::map<int, std::string> swallowed_;
  std::map<int, RemapRule> remapped_;
  // Keys held down that a watching rule saw go down and wants to see go up.
  std::map<int, std::vector<std::string>> watched_;
  // The same for mouse buttons, by button number: those dropped, with the
  // rule's id, and those watched.
  std::map<int, std::string> droppedButtons_;
  // Media keys held down that were swallowed, by their number, with the id
  // of the rule.
  std::map<int, std::string> swallowedMedia_;
  std::map<int, std::vector<std::string>> watchedButtons_;
  // Each word last said, by its rule's id: in which app, and what it was.
  struct Word {
    std::string app;
    std::u32string text;
  };
  std::map<std::string, Word> words_;
  // When each drag rule last said where the pointer was, since its button
  // went down.
  std::map<std::string, double> dragSaid_;
  // What each scroll rule has seen since it last said so.
  struct Scrolled {
    bool started = false;
    double said = 0;
    double dx = 0, dy = 0;
    bool continuous = false;
    uint64_t device = 0;
  };
  std::map<std::string, Scrolled> scrolled_;
  // A smooth notch's glide under way.
  Glide glide_;
  // The combo key held down, with the rule it went down by, when, and
  // whether anything else was pressed since.
  struct Held {
    bool held = false;
    ComboRule rule;
    double since = 0;
    bool used = false;
  };
  Held combo_;

  // A combo key going down, repeating or coming up: dropped, and true. A
  // key that isn't one: false. Let go of within its time with nothing else
  // pressed, it asks for what it does alone.
  bool Combo(const Rules *rules, const KeyEvent &event, Outcome *outcome) {
    if (combo_.held && event.key == combo_.rule.hold) {
      outcome->action = Outcome::kDrop;
      if (event.type == KeyEvent::kUp) {
        const ComboRule &rule = combo_.rule;
        if (!combo_.used && event.at - combo_.since <= rule.ms) {
          if (rule.alone == ComboRule::kKey) {
            outcome->press = Outcome::kPressKey;
            outcome->pressKey = rule.aloneKey;
            outcome->pressMods = rule.aloneMods;
          } else if (rule.alone == ComboRule::kCapsLock) {
            outcome->press = Outcome::kPressCapsLock;
          }
        }
        combo_ = Held();
      }
      return true;
    }
    // A repeat, or a release, whose press went through before the rule came
    // goes on as it was.
    if (!rules || event.type != KeyEvent::kDown || event.repeat) return false;
    for (const auto &rule : rules->combos) {
      if (rule.hold != event.key) continue;
      outcome->action = Outcome::kDrop;
      for (auto &tap : taps_) tap.second.Reset();
      combo_.held = true;
      combo_.rule = rule;
      combo_.since = event.at;
      combo_.used = false;
      return true;
    }
    return false;
  }

  // When a lock's time is up, on the clock events are timed by.
  struct LockTime {
    std::string id;
    double until = 0;
  };
  std::shared_ptr<const LockTime> lock_;
  // Keys and media keys that went down while the keys were locked, and keys
  // and buttons pressed too soon, so that each comes up as it went down.
  std::set<int> lockedKeys_;
  std::set<int> lockedMedia_;
  std::set<int> chatterKeys_;
  std::set<int> chatterButtons_;
  // When each key and button last came up.
  std::map<int, double> keyUp_;
  std::map<int, double> buttonUp_;

  // Whether a key or button is pressed again too soon after it came up, as
  // the first filter that takes it in this app says. A key filter takes
  // every key; a button filter only its own button.
  static bool TooSoon(const std::vector<ChatterRule> &filters, bool buttons, int which,
                      const std::map<int, double> &up, double at, const std::string &app) {
    auto last = up.find(which);
    if (last == up.end()) return false;
    for (const auto &rule : filters) {
      if ((buttons && rule.button != which) || !rule.apps.Allows(app)) continue;
      return at - last->second < rule.ms;
    }
    return false;
  }

  // A key that went down while locked, or too soon after it came up: its
  // repeats and its release are dropped too, so an app never sees a key go
  // up that it didn't see go down. Otherwise a release is noted, for the
  // filters.
  bool Kept(const KeyEvent &event, Outcome *outcome) {
    for (std::set<int> *kept : {&lockedKeys_, &chatterKeys_}) {
      if (!kept->count(event.key)) continue;
      outcome->action = Outcome::kDrop;
      if (event.type == KeyEvent::kUp) {
        kept->erase(event.key);
        keyUp_[event.key] = event.at;
      }
      return true;
    }
    if (event.type == KeyEvent::kUp) keyUp_[event.key] = event.at;
    return false;
  }

  // While the keys are locked: every key going down is dropped, and every
  // modifier pressed. A key or modifier let go of is not, since it went
  // down before the lock began; it goes on as usual.
  bool Lock(const KeyEvent &event, const std::string &app, Outcome *outcome) {
    if (event.type == KeyEvent::kUp) return false;
    if (event.type == KeyEvent::kFlags) {
      uint32_t mod = ModOfKey(event.key);
      if (mod && !(event.mods & mod)) return false;
    } else if (!event.repeat) {
      // A repeat is of a key held since before the lock: dropped, but its
      // release still goes on.
      lockedKeys_.insert(event.key);
    }
    outcome->action = Outcome::kDrop;
    // What was typed before is no longer where the caret is, and a double
    // tap can't span the lock.
    Forget(app);
    for (auto &tap : taps_) tap.second.Reset();
    return true;
  }

  void Flags(const Rules &rules, const KeyEvent &event, const std::string &app, Outcome *outcome) {
    uint32_t mod = ModOfKey(event.key);
    if (!mod || mod == kFn) {
      // Caps Lock and Fn: not part of a double tap, but they break one.
      for (auto &tap : taps_) tap.second.Reset();
      return;
    }
    bool down = (event.mods & mod) != 0;
    // Another modifier held spoils it for every one.
    bool alone = (event.mods & kExactMods & ~mod) == 0;
    for (auto &tap : taps_) {
      if (tap.first != mod) tap.second.Reset();
    }
    double ms = 0;
    for (const auto &rule : rules.doubles) {
      if (rule.mod == mod) ms = std::max(ms, rule.ms);
    }
    if (ms == 0) return;
    DoubleTap &tap = taps_[mod];
    if (!alone) {
      tap.Reset();
      return;
    }
    if (!down) {
      tap.Up(event.at, ms);
      return;
    }
    double slowest = tap.Down(event.at, ms);
    if (slowest < 0) return;
    // Each rule has its own window inside the longest one.
    for (const auto &rule : rules.doubles) {
      if (rule.mod == mod && slowest <= rule.ms && rule.apps.Allows(app)) {
        outcome->matches.push_back({"double", rule.id});
      }
    }
  }

  bool Swallow(const Rules &rules, const KeyEvent &event, const std::string &app, Outcome *outcome) {
    if (event.type == KeyEvent::kUp) {
      auto held = swallowed_.find(event.key);
      if (held == swallowed_.end()) return false;
      outcome->action = Outcome::kDrop;
      outcome->matches.push_back({"up", held->second});
      swallowed_.erase(held);
      return true;
    }
    auto held = swallowed_.find(event.key);
    if (held != swallowed_.end()) {
      // Held down: its repeats go the same way, said only once.
      outcome->action = Outcome::kDrop;
      return true;
    }
    for (const auto &rule : rules.swallow) {
      if (rule.media >= 0 || rule.key != event.key || !ModsMatch(rule.mods, event.mods) || !rule.apps.Allows(app)) continue;
      outcome->action = Outcome::kDrop;
      // A repeat whose first press went through before the rule came is
      // dropped too, but isn't said to have gone down.
      if (!event.repeat) {
        swallowed_[event.key] = rule.id;
        outcome->matches.push_back({"down", rule.id});
      }
      if (rule.forget) Forget(app);
      return true;
    }
    return false;
  }

  // The word a rule follows at the end of what was typed in an app: the
  // word characters after its lead, and up to kWordBefore characters before
  // the lead. False if what was typed doesn't end with one.
  bool WordAt(const WordRule &rule, const std::u32string &typed, std::u32string *text, std::u32string *before) const {
    size_t start = typed.size();
    while (start > 0 && IsWordChar(typed[start - 1]) && typed.size() - start <= kMaxWordLength) start--;
    size_t length = typed.size() - start;
    if (length == 0 || length > kMaxWordLength || start == 0 || typed[start - 1] != rule.lead) return false;
    size_t lead = start - 1;
    size_t from = lead > kWordBefore ? lead - kWordBefore : 0;
    *text = typed.substr(start);
    *before = typed.substr(from, lead - from);
    return true;
  }

  // Says each followed word that changed since it was last said, and each
  // that has ended. Nothing is followed under Secure Input, as nothing
  // typed is kept then.
  void Words(const Rules &rules, const std::string &app, Outcome *outcome) {
    // A rule taken away is forgotten without a word.
    for (auto it = words_.begin(); it != words_.end();) {
      bool kept = std::any_of(rules.words.begin(), rules.words.end(), [&](const WordRule &r) { return r.id == it->first; });
      it = kept ? std::next(it) : words_.erase(it);
    }
    if (rules.words.empty()) return;
    std::u32string typed;
    if (!secure_) {
      for (const auto &buffer : buffers_) {
        if (buffer.app == app) typed = buffer.typed;
      }
    }
    for (const auto &rule : rules.words) {
      std::u32string text, before;
      bool found = rule.apps.Allows(app) && WordAt(rule, typed, &text, &before);
      auto said = words_.find(rule.id);
      if (!found) {
        if (said == words_.end()) continue;
        words_.erase(said);
        outcome->matches.push_back({"word", rule.id});
        continue;
      }
      if (said != words_.end() && said->second.app == app && said->second.text == text) continue;
      words_[rule.id] = Word{app, text};
      Match match("word", rule.id);
      match.hasWord = true;
      for (char32_t c : text) Encode(c, &match.text);
      for (char32_t c : before) Encode(c, &match.before);
      outcome->matches.push_back(std::move(match));
    }
  }

  bool Remap(const Rules &rules, const KeyEvent &event, const std::string &app, int *key, uint32_t *mods) {
    auto held = remapped_.find(event.key);
    if (held != remapped_.end()) {
      *key = held->second.toKey;
      *mods = (event.mods & ~held->second.fromMods) | held->second.toMods;
      if (event.type == KeyEvent::kUp) remapped_.erase(held);
      return true;
    }
    if (event.type == KeyEvent::kUp) return false;
    for (const auto &rule : rules.remaps) {
      if (rule.fromKey != event.key || !ModsMatch(rule.fromMods, event.mods) || !rule.apps.Allows(app)) continue;
      remapped_[event.key] = rule;
      *key = rule.toKey;
      *mods = (event.mods & ~rule.fromMods) | rule.toMods;
      return true;
    }
    return false;
  }

  void Watch(const Rules &rules, KeyEvent::Type type, int key, uint32_t mods, bool repeat, const std::string &app,
             Outcome *outcome) {
    if (type == KeyEvent::kUp) {
      auto held = watched_.find(key);
      if (held == watched_.end()) return;
      for (const auto &id : held->second) outcome->matches.push_back({"up", id});
      watched_.erase(held);
      return;
    }
    if (repeat) return;
    for (const auto &rule : rules.keys) {
      if (rule.key != key || !ModsMatch(rule.mods, mods) || !rule.apps.Allows(app)) continue;
      outcome->matches.push_back({"down", rule.id});
      if (rule.up) watched_[key].push_back(rule.id);
    }
  }

  Buffer &BufferFor(const std::string &app) {
    for (size_t i = 0; i < buffers_.size(); i++) {
      if (buffers_[i].app != app) continue;
      if (i > 0) std::rotate(buffers_.begin(), buffers_.begin() + i, buffers_.begin() + i + 1);
      return buffers_.front();
    }
    if (buffers_.size() >= kBufferApps) buffers_.pop_back();
    buffers_.insert(buffers_.begin(), Buffer{app, {}});
    return buffers_.front();
  }

  void Forget(const std::string &app) {
    for (auto &buffer : buffers_) {
      if (buffer.app == app) buffer.typed.clear();
    }
  }

  void Type(const Rules &rules, const KeyEvent &event, const std::string &app, Outcome *outcome) {
    if (secure_) return;
    // A shortcut, Escape, or a key that moves the caret: what was typed
    // before may no longer be where the caret is.
    if ((event.mods & (kCmd | kCtrl)) || event.key == kKeyEscape) {
      Forget(app);
      return;
    }
    if (event.key == kKeyDelete) {
      Buffer &buffer = BufferFor(app);
      if (!buffer.typed.empty()) buffer.typed.pop_back();
      return;
    }
    if (event.chars.empty()) return;
    for (char32_t c : event.chars) {
      // The arrows and function keys type characters macOS keeps for itself.
      bool kept = c >= 0x20 && c != 0x7F && !(c >= 0xF700 && c <= 0xF8FF);
      if (!kept && c != '\t' && c != '\r') {
        Forget(app);
        return;
      }
    }
    Buffer &buffer = BufferFor(app);
    buffer.typed += event.chars;
    if (buffer.typed.size() > kBufferLength) buffer.typed.erase(0, buffer.typed.size() - kBufferLength);
    if (rules.triggers.empty()) return;

    size_t end = buffer.typed.size();
    if (!rules.delimiters.empty()) {
      // Only once a delimiter follows the trigger.
      if (rules.delimiters.find(buffer.typed.back()) == std::u32string::npos) return;
      end--;
    }
    // The longest trigger that starts a word, if any.
    int best = -1;
    rules.trie.Ending(buffer.typed, end, [&](int index, size_t start) {
      const Trigger &trigger = rules.triggers[index];
      bool startsWord = start == 0 || !IsWordChar(trigger.text.front()) || !IsWordChar(buffer.typed[start - 1]);
      if (startsWord && trigger.apps.Allows(app)) best = index;
    });
    if (best < 0) return;
    Match match("expand", rules.triggers[best].id);
    if (end < buffer.typed.size()) Encode(buffer.typed.back(), &match.ended);
    outcome->matches.push_back(std::move(match));
    // It is about to be replaced; it mustn't match again.
    buffer.typed.clear();
  }
};

}  // namespace input
