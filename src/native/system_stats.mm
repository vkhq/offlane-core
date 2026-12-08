// SPDX-License-Identifier: GPL-3.0-or-later
// What the Mac is doing, for the menu bar's gauges and the system alerts:
// the processor's tick counts and the memory's page counts from Mach, the
// power source from IOKit, the bytes each network interface has moved, and
// each of the person's own processes' processor time, memory and energy.
// Each is read as it is asked for and kept nowhere: the core does the maths
// on two readings (src/system/sample.ts). Every call is cheap enough to make
// every couple of seconds. Built into launcher_native.node with
// launcher_native.mm, which registers it.
#import <Foundation/Foundation.h>
#import <IOKit/ps/IOPowerSources.h>
#import <IOKit/ps/IOPSKeys.h>
#include <ifaddrs.h>
#include <libproc.h>
#include <mach/mach.h>
#include <mach/mach_time.h>
#include <net/if.h>
#include <node_api.h>
#include <sys/resource.h>
#include <sys/sysctl.h>
#include <unistd.h>
#include <vector>

static napi_value StatsNull(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }
static napi_value StatsBool(napi_env env, bool b) { napi_value v; napi_get_boolean(env, b, &v); return v; }
static napi_value StatsNum(napi_env env, double n) { napi_value v; napi_create_double(env, n, &v); return v; }
static napi_value StatsStr(napi_env env, const char *s) {
  napi_value v; napi_create_string_utf8(env, s, NAPI_AUTO_LENGTH, &v); return v;
}
static napi_value StatsObject(napi_env env) { napi_value v; napi_create_object(env, &v); return v; }
static void StatsSet(napi_env env, napi_value object, const char *name, napi_value value) {
  napi_set_named_property(env, object, name, value);
}

// cpuTicks(): { user, system, idle, nice }, every core's ticks added up
// since the Mac started; null if Mach won't say.
static napi_value CpuTicks(napi_env env, napi_callback_info info) {
  host_cpu_load_info_data_t load;
  mach_msg_type_number_t count = HOST_CPU_LOAD_INFO_COUNT;
  host_t host = mach_host_self();
  kern_return_t result = host_statistics(host, HOST_CPU_LOAD_INFO, (host_info_t)&load, &count);
  mach_port_deallocate(mach_task_self(), host);
  if (result != KERN_SUCCESS) return StatsNull(env);
  napi_value out = StatsObject(env);
  StatsSet(env, out, "user", StatsNum(env, load.cpu_ticks[CPU_STATE_USER]));
  StatsSet(env, out, "system", StatsNum(env, load.cpu_ticks[CPU_STATE_SYSTEM]));
  StatsSet(env, out, "idle", StatsNum(env, load.cpu_ticks[CPU_STATE_IDLE]));
  StatsSet(env, out, "nice", StatsNum(env, load.cpu_ticks[CPU_STATE_NICE]));
  return out;
}

// memoryCounts(): { total, pageSize, free, internal, purgeable, external,
// wired, compressed }: the memory in bytes and the rest in pages; null if
// Mach won't say.
static napi_value MemoryCounts(napi_env env, napi_callback_info info) {
  uint64_t total = 0; size_t size = sizeof(total);
  if (sysctlbyname("hw.memsize", &total, &size, nullptr, 0) != 0) return StatsNull(env);
  vm_size_t pageSize = 0;
  vm_statistics64_data_t vm;
  mach_msg_type_number_t count = HOST_VM_INFO64_COUNT;
  host_t host = mach_host_self();
  kern_return_t paged = host_page_size(host, &pageSize);
  kern_return_t result = host_statistics64(host, HOST_VM_INFO64, (host_info64_t)&vm, &count);
  mach_port_deallocate(mach_task_self(), host);
  if (paged != KERN_SUCCESS || result != KERN_SUCCESS) return StatsNull(env);
  napi_value out = StatsObject(env);
  StatsSet(env, out, "total", StatsNum(env, (double)total));
  StatsSet(env, out, "pageSize", StatsNum(env, (double)pageSize));
  StatsSet(env, out, "free", StatsNum(env, vm.free_count));
  StatsSet(env, out, "internal", StatsNum(env, vm.internal_page_count));
  StatsSet(env, out, "purgeable", StatsNum(env, vm.purgeable_count));
  StatsSet(env, out, "external", StatsNum(env, vm.external_page_count));
  StatsSet(env, out, "wired", StatsNum(env, vm.wire_count));
  StatsSet(env, out, "compressed", StatsNum(env, vm.compressor_page_count));
  return out;
}

static int PowerInt(NSDictionary *source, NSString *key, int otherwise) {
  id value = source[key];
  return [value isKindOfClass:NSNumber.class] ? [value intValue] : otherwise;
}

// powerSource(): the internal battery as IOKit says it: { onBattery,
// percent, charging, charged, minutesLeft, minutesToFull }, the minutes -1
// while macOS works them out; null for a Mac without one.
static napi_value PowerSource(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    CFTypeRef blob = IOPSCopyPowerSourcesInfo();
    if (!blob) return StatsNull(env);
    CFArrayRef list = IOPSCopyPowerSourcesList(blob);
    napi_value out = StatsNull(env);
    if (list) {
      for (CFIndex at = 0; at < CFArrayGetCount(list); at++) {
        CFDictionaryRef raw = IOPSGetPowerSourceDescription(blob, CFArrayGetValueAtIndex(list, at));
        if (!raw) continue;
        NSDictionary *source = (__bridge NSDictionary *)raw;
        if (![source[@kIOPSTypeKey] isEqual:@kIOPSInternalBatteryType]) continue;
        if (![source[@kIOPSIsPresentKey] boolValue]) continue;
        int current = PowerInt(source, @kIOPSCurrentCapacityKey, -1);
        int max = PowerInt(source, @kIOPSMaxCapacityKey, -1);
        out = StatsObject(env);
        StatsSet(env, out, "onBattery", StatsBool(env, [source[@kIOPSPowerSourceStateKey] isEqual:@kIOPSBatteryPowerValue]));
        StatsSet(env, out, "percent", current >= 0 && max > 0 ? StatsNum(env, 100.0 * current / max) : StatsNull(env));
        StatsSet(env, out, "charging", StatsBool(env, [source[@kIOPSIsChargingKey] boolValue]));
        StatsSet(env, out, "charged", StatsBool(env, [source[@kIOPSIsChargedKey] boolValue]));
        StatsSet(env, out, "minutesLeft", StatsNum(env, PowerInt(source, @kIOPSTimeToEmptyKey, -1)));
        StatsSet(env, out, "minutesToFull", StatsNum(env, PowerInt(source, @kIOPSTimeToFullChargeKey, -1)));
        break;
      }
      CFRelease(list);
    }
    CFRelease(blob);
    return out;
  }
}

// networkCounts(): [{ name, up, loopback, received, sent }], the bytes each
// interface has moved as its 32-bit counters say: the core allows for them
// going round.
static napi_value NetworkCounts(napi_env env, napi_callback_info info) {
  struct ifaddrs *all = nullptr;
  napi_value out;
  napi_create_array(env, &out);
  if (getifaddrs(&all) != 0) return out;
  uint32_t index = 0;
  for (struct ifaddrs *one = all; one; one = one->ifa_next) {
    if (!one->ifa_addr || one->ifa_addr->sa_family != AF_LINK || !one->ifa_data) continue;
    const struct if_data *data = (const struct if_data *)one->ifa_data;
    napi_value entry = StatsObject(env);
    StatsSet(env, entry, "name", StatsStr(env, one->ifa_name));
    StatsSet(env, entry, "up", StatsBool(env, (one->ifa_flags & IFF_UP) != 0));
    StatsSet(env, entry, "loopback", StatsBool(env, (one->ifa_flags & IFF_LOOPBACK) != 0));
    StatsSet(env, entry, "received", StatsNum(env, data->ifi_ibytes));
    StatsSet(env, entry, "sent", StatsNum(env, data->ifi_obytes));
    napi_set_element(env, out, index++, entry);
  }
  freeifaddrs(all);
  return out;
}

// processUsage(): [{ pid, name, path, cpuNs, memory, energyNj }] for each
// process macOS lets this one read, which is the person's own: processor
// time in nanoseconds since it started, its memory footprint in bytes, and
// the energy it has used in nanojoules, null where this macOS doesn't keep
// that.
static napi_value ProcessUsage(napi_env env, napi_callback_info info) {
  napi_value out;
  napi_create_array(env, &out);
  int wanted = proc_listallpids(nullptr, 0);
  if (wanted <= 0) return out;
  // Room for those that start between the two calls.
  std::vector<pid_t> pids((size_t)wanted + 64);
  int got = proc_listallpids(pids.data(), (int)(pids.size() * sizeof(pid_t)));
  if (got <= 0) return out;
  mach_timebase_info_data_t timebase;
  mach_timebase_info(&timebase);
  uint32_t index = 0;
  for (int at = 0; at < got; at++) {
    pid_t pid = pids[(size_t)at];
    if (pid <= 0) continue;
#ifdef RUSAGE_INFO_V6
    struct rusage_info_v6 usage;
    bool energy = proc_pid_rusage(pid, RUSAGE_INFO_V6, (rusage_info_t *)&usage) == 0;
    if (!energy && proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)&usage) != 0) continue;
#else
    struct rusage_info_v4 usage;
    bool energy = false;
    if (proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)&usage) != 0) continue;
#endif
    char name[2 * MAXCOMLEN + 1] = {0};
    proc_name(pid, name, sizeof(name));
    char where[PROC_PIDPATHINFO_MAXSIZE] = {0};
    proc_pidpath(pid, where, sizeof(where));
    // The times are in Mach's units, which are nanoseconds only on Intel.
    double ticks = (double)(usage.ri_user_time + usage.ri_system_time);
    double ns = ticks * timebase.numer / timebase.denom;
    napi_value entry = StatsObject(env);
    StatsSet(env, entry, "pid", StatsNum(env, pid));
    StatsSet(env, entry, "name", StatsStr(env, name));
    StatsSet(env, entry, "path", StatsStr(env, where));
    StatsSet(env, entry, "cpuNs", StatsNum(env, ns));
    StatsSet(env, entry, "memory", StatsNum(env, (double)usage.ri_phys_footprint));
#ifdef RUSAGE_INFO_V6
    StatsSet(env, entry, "energyNj", energy ? StatsNum(env, (double)usage.ri_energy_nj) : StatsNull(env));
#else
    StatsSet(env, entry, "energyNj", StatsNull(env));
#endif
    napi_set_element(env, out, index++, entry);
  }
  return out;
}

void RegisterSystemStats(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } all[] = {
      {"cpuTicks", CpuTicks},
      {"memoryCounts", MemoryCounts},
      {"powerSource", PowerSource},
      {"networkCounts", NetworkCounts},
      {"processUsage", ProcessUsage},
  };
  for (const auto &one : all) {
    napi_value fn;
    napi_create_function(env, one.name, NAPI_AUTO_LENGTH, one.fn, nullptr, &fn);
    napi_set_named_property(env, exports, one.name, fn);
  }
}
