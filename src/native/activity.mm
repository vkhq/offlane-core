// SPDX-License-Identifier: GPL-3.0-or-later
// What the Activity Board reads beside the menu bar's gauges
// (system_stats.mm): each part's energy and the graphics processor's states
// through macOS's reporting counters, the battery's health from its
// controller, how warm the Mac runs, and every disk's bytes read and
// written. Each is read as it is asked for, as counters since the Mac
// started; the core tells use from two readings (src/system/activity.ts).
//
// The reporting counters are in a library Apple doesn't publish. It is
// opened as the first reading asks for it, never linked, so a macOS without
// it, or without one of its functions, gives null and nothing else is
// affected: the board shows that part as not available. Built into
// launcher_native.node with launcher_native.mm, which registers it.
#import <Foundation/Foundation.h>
#import <IOKit/IOKitLib.h>
#include <dlfcn.h>
#include <mutex>
#include <node_api.h>

static napi_value ActivityNull(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }
static napi_value ActivityNum(napi_env env, double n) { napi_value v; napi_create_double(env, n, &v); return v; }
static napi_value ActivityStr(napi_env env, NSString *s) {
  napi_value v;
  napi_create_string_utf8(env, s ? s.UTF8String : "", NAPI_AUTO_LENGTH, &v);
  return v;
}
static napi_value ActivityObject(napi_env env) { napi_value v; napi_create_object(env, &v); return v; }
static void ActivitySet(napi_env env, napi_value object, const char *name, napi_value value) {
  napi_set_named_property(env, object, name, value);
}

// --- The reporting counters --------------------------------------------------

typedef struct IOReportSubscription *IOReportSubscriptionRef;
typedef CFDictionaryRef (*CopyChannelsInGroupFn)(CFStringRef, CFStringRef, uint64_t, uint64_t, uint64_t);
typedef void (*MergeChannelsFn)(CFDictionaryRef, CFDictionaryRef, CFTypeRef);
typedef IOReportSubscriptionRef (*CreateSubscriptionFn)(void *, CFMutableDictionaryRef, CFMutableDictionaryRef *, uint64_t, CFTypeRef);
typedef CFDictionaryRef (*CreateSamplesFn)(IOReportSubscriptionRef, CFMutableDictionaryRef, CFTypeRef);
typedef CFStringRef (*ChannelStringFn)(CFDictionaryRef);
typedef int (*ChannelFormatFn)(CFDictionaryRef);
typedef int64_t (*SimpleValueFn)(CFDictionaryRef, int32_t);
typedef int32_t (*StateCountFn)(CFDictionaryRef);
typedef CFStringRef (*StateNameFn)(CFDictionaryRef, int32_t);
typedef int64_t (*StateResidencyFn)(CFDictionaryRef, int32_t);

// The formats a channel can have, as the library numbers them.
static const int kSimpleFormat = 1;
static const int kStateFormat = 2;

struct Report {
  CreateSamplesFn createSamples;
  ChannelStringFn group, subgroup, name, unit;
  ChannelFormatFn format;
  SimpleValueFn simpleValue;
  StateCountFn stateCount;
  StateNameFn stateName;
  StateResidencyFn stateResidency;
  IOReportSubscriptionRef subscription;
  CFMutableDictionaryRef subscribed;
};

// Opened once, and kept for the life of the process: a subscription is what
// every reading after it samples.
static Report *OpenReport() {
  static Report *report = nullptr;
  static std::once_flag once;
  std::call_once(once, [] {
    void *lib = dlopen("/usr/lib/libIOReport.dylib", RTLD_NOW | RTLD_LOCAL);
    if (!lib) return;
    auto copyChannels = (CopyChannelsInGroupFn)dlsym(lib, "IOReportCopyChannelsInGroup");
    auto merge = (MergeChannelsFn)dlsym(lib, "IOReportMergeChannels");
    auto subscribe = (CreateSubscriptionFn)dlsym(lib, "IOReportCreateSubscription");
    Report r = {};
    r.createSamples = (CreateSamplesFn)dlsym(lib, "IOReportCreateSamples");
    r.group = (ChannelStringFn)dlsym(lib, "IOReportChannelGetGroup");
    r.subgroup = (ChannelStringFn)dlsym(lib, "IOReportChannelGetSubGroup");
    r.name = (ChannelStringFn)dlsym(lib, "IOReportChannelGetChannelName");
    r.unit = (ChannelStringFn)dlsym(lib, "IOReportChannelGetUnitLabel");
    r.format = (ChannelFormatFn)dlsym(lib, "IOReportChannelGetFormat");
    r.simpleValue = (SimpleValueFn)dlsym(lib, "IOReportSimpleGetIntegerValue");
    r.stateCount = (StateCountFn)dlsym(lib, "IOReportStateGetCount");
    r.stateName = (StateNameFn)dlsym(lib, "IOReportStateGetNameForIndex");
    r.stateResidency = (StateResidencyFn)dlsym(lib, "IOReportStateGetResidency");
    if (!copyChannels || !merge || !subscribe || !r.createSamples || !r.group || !r.subgroup ||
        !r.name || !r.unit || !r.format || !r.simpleValue || !r.stateCount || !r.stateName ||
        !r.stateResidency) {
      return;
    }
    CFDictionaryRef energy = copyChannels(CFSTR("Energy Model"), nullptr, 0, 0, 0);
    CFDictionaryRef gpu = copyChannels(CFSTR("GPU Stats"), CFSTR("GPU Performance States"), 0, 0, 0);
    if (!energy && !gpu) return;
    CFDictionaryRef first = energy ? energy : gpu;
    CFMutableDictionaryRef channels = CFDictionaryCreateMutableCopy(kCFAllocatorDefault, 0, first);
    if (energy && gpu) merge(channels, gpu, nullptr);
    if (energy) CFRelease(energy);
    if (gpu) CFRelease(gpu);
    CFMutableDictionaryRef subscribed = nullptr;
    r.subscription = subscribe(nullptr, channels, &subscribed, 0, nullptr);
    CFRelease(channels);
    if (!r.subscription || !subscribed) return;
    r.subscribed = subscribed;
    report = new Report(r);
  });
  return report;
}

// reportCounters(): { energy: [{ name, unit, value }], gpuStates: [{ name,
// residency }] }, each part's energy and the graphics processor's time in
// each state since the Mac started; null where this macOS has no reporting
// counters.
static napi_value ReportCounters(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    Report *r = OpenReport();
    if (!r) return ActivityNull(env);
    CFDictionaryRef samples = r->createSamples(r->subscription, r->subscribed, nullptr);
    if (!samples) return ActivityNull(env);
    napi_value energy, states;
    napi_create_array(env, &energy);
    napi_create_array(env, &states);
    uint32_t energyAt = 0, stateAt = 0;
    NSArray *channels = ((__bridge NSDictionary *)samples)[@"IOReportChannels"];
    if ([channels isKindOfClass:NSArray.class]) {
      for (id one in channels) {
        if (![one isKindOfClass:NSDictionary.class]) continue;
        CFDictionaryRef channel = (__bridge CFDictionaryRef)one;
        NSString *group = (__bridge NSString *)r->group(channel);
        NSString *name = (__bridge NSString *)r->name(channel);
        int format = r->format(channel);
        if ([group isEqualToString:@"Energy Model"] && format == kSimpleFormat) {
          napi_value entry = ActivityObject(env);
          ActivitySet(env, entry, "name", ActivityStr(env, name));
          ActivitySet(env, entry, "unit", ActivityStr(env, (__bridge NSString *)r->unit(channel)));
          ActivitySet(env, entry, "value", ActivityNum(env, (double)r->simpleValue(channel, 0)));
          napi_set_element(env, energy, energyAt++, entry);
        } else if ([group isEqualToString:@"GPU Stats"] && format == kStateFormat &&
                   [name isEqualToString:@"GPUPH"]) {
          // The graphics processor's performance states: one is idle, the
          // rest are how fast it runs while busy.
          int32_t count = r->stateCount(channel);
          for (int32_t at = 0; at < count; at++) {
            napi_value entry = ActivityObject(env);
            ActivitySet(env, entry, "name", ActivityStr(env, (__bridge NSString *)r->stateName(channel, at)));
            ActivitySet(env, entry, "residency", ActivityNum(env, (double)r->stateResidency(channel, at)));
            napi_set_element(env, states, stateAt++, entry);
          }
        }
      }
    }
    CFRelease(samples);
    napi_value out = ActivityObject(env);
    ActivitySet(env, out, "energy", energy);
    ActivitySet(env, out, "gpuStates", states);
    return out;
  }
}

// --- The battery's health ----------------------------------------------------

static napi_value BatteryNumber(napi_env env, io_service_t service, CFStringRef key) {
  CFTypeRef value = IORegistryEntryCreateCFProperty(service, key, kCFAllocatorDefault, 0);
  if (!value) return ActivityNull(env);
  napi_value out = ActivityNull(env);
  if (CFGetTypeID(value) == CFNumberGetTypeID()) {
    long long n = 0;
    if (CFNumberGetValue((CFNumberRef)value, kCFNumberLongLongType, &n)) out = ActivityNum(env, (double)n);
  }
  CFRelease(value);
  return out;
}

// batteryHealth(): { cycleCount, designCapacity, maxCapacity, temperature },
// as the battery's controller says them, each null where it doesn't; null
// for a Mac without a battery. The capacities are in mAh, the temperature in
// hundredths of a degree.
static napi_value BatteryHealth(napi_env env, napi_callback_info info) {
  io_service_t battery = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("AppleSmartBattery"));
  if (!battery) return ActivityNull(env);
  napi_value out = ActivityObject(env);
  ActivitySet(env, out, "cycleCount", BatteryNumber(env, battery, CFSTR("CycleCount")));
  ActivitySet(env, out, "designCapacity", BatteryNumber(env, battery, CFSTR("DesignCapacity")));
  // On Apple silicon MaxCapacity is a percentage, and the capacity in mAh
  // is under its raw name.
  napi_value raw = BatteryNumber(env, battery, CFSTR("AppleRawMaxCapacity"));
  napi_valuetype type;
  napi_typeof(env, raw, &type);
  ActivitySet(env, out, "maxCapacity", type == napi_number ? raw : BatteryNumber(env, battery, CFSTR("MaxCapacity")));
  ActivitySet(env, out, "temperature", BatteryNumber(env, battery, CFSTR("Temperature")));
  IOObjectRelease(battery);
  return out;
}

// --- How warm it runs, and the disks -----------------------------------------

// thermalState(): macOS's own number for how warm the Mac runs, from 0
// (nominal) to 3 (critical).
static napi_value ThermalState(napi_env env, napi_callback_info info) {
  return ActivityNum(env, (double)NSProcessInfo.processInfo.thermalState);
}

// diskCounts(): { read, written }, every disk's bytes since the Mac started,
// added up over each storage driver; null where none could be read.
static napi_value DiskCounts(napi_env env, napi_callback_info info) {
  io_iterator_t drivers = 0;
  if (IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching("IOBlockStorageDriver"), &drivers) != KERN_SUCCESS) {
    return ActivityNull(env);
  }
  double read = 0, written = 0;
  bool any = false;
  io_registry_entry_t driver;
  while ((driver = IOIteratorNext(drivers))) {
    CFTypeRef stats = IORegistryEntryCreateCFProperty(driver, CFSTR("Statistics"), kCFAllocatorDefault, 0);
    if (stats && CFGetTypeID(stats) == CFDictionaryGetTypeID()) {
      NSDictionary *all = (__bridge NSDictionary *)stats;
      id r = all[@"Bytes (Read)"], w = all[@"Bytes (Write)"];
      if ([r isKindOfClass:NSNumber.class] && [w isKindOfClass:NSNumber.class]) {
        read += [r doubleValue];
        written += [w doubleValue];
        any = true;
      }
    }
    if (stats) CFRelease(stats);
    IOObjectRelease(driver);
  }
  IOObjectRelease(drivers);
  if (!any) return ActivityNull(env);
  napi_value out = ActivityObject(env);
  ActivitySet(env, out, "read", ActivityNum(env, read));
  ActivitySet(env, out, "written", ActivityNum(env, written));
  return out;
}

void RegisterActivity(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"reportCounters", ReportCounters},
      {"batteryHealth", BatteryHealth},
      {"thermalState", ThermalState},
      {"diskCounts", DiskCounts},
  };
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
}
