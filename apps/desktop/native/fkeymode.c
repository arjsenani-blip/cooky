// fkeymode 0|1 — sets macOS's live F-key mode (1 = standard F1–F12, 0 = media keys).
#include <IOKit/hidsystem/IOHIDLib.h>
#include <IOKit/hidsystem/IOHIDParameter.h>
#include <stdlib.h>
#include <CoreFoundation/CoreFoundation.h>
int main(int argc, char **argv) {
  if (argc != 2) return 2;
  int mode = atoi(argv[1]) ? 1 : 0;
  io_service_t svc = IOServiceGetMatchingService(MACH_PORT_NULL /* the default main port, on macOS 11 too */, IOServiceMatching(kIOHIDSystemClass));
  if (!svc) return 1;
  io_connect_t conn;
  kern_return_t kr = IOServiceOpen(svc, mach_task_self(), kIOHIDParamConnectType, &conn);
  IOObjectRelease(svc);
  if (kr != KERN_SUCCESS) return 1;
  CFNumberRef v = CFNumberCreate(NULL, kCFNumberIntType, &mode);
  kr = IOHIDSetCFTypeParameter(conn, CFSTR(kIOHIDFKeyModeKey), v);
  CFRelease(v);
  IOServiceClose(conn);
  return kr == KERN_SUCCESS ? 0 : 1;
}
