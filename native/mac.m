/* The 404's ports on macOS: IOKit, CoreMIDI and AudioQueue. See usb.h. */
#import <AVFoundation/AVFoundation.h>
#import <AudioToolbox/AudioToolbox.h>
#import <CoreAudio/CoreAudio.h>
#import <CoreMIDI/CoreMIDI.h>
#import <Foundation/Foundation.h>
#import <IOKit/IOKitLib.h>
#import <IOKit/serial/IOSerialKeys.h>
#import <IOKit/serial/ioss.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <mach-o/dyld.h>
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <sys/ioctl.h>
#include <sys/select.h>
#include <termios.h>
#include <unistd.h>
#include "usb.h"

extern char **environ;

static void die(int code, NSString *why) { fprintf(stderr, "%s\n", why.UTF8String); exit(code); }

static void put(const void *data, size_t n) {
  for (const char *p = data; n;) {
    ssize_t k = write(1, p, n);
    if (k < 0 && errno == EINTR) continue;
    if (k <= 0) exit(OK); /* nobody is listening any more */
    p += k; n -= (size_t)k;
  }
}

/* ---- what's plugged in */

static id property(io_object_t o, CFStringRef key) {
  return CFBridgingRelease(IORegistryEntrySearchCFProperty(o, kIOServicePlane, key, kCFAllocatorDefault, kIORegistryIterateRecursively | kIORegistryIterateParents));
}

static NSString *clean(NSString *s) {
  return [[(s ?: @"") componentsSeparatedByCharactersInSet:NSCharacterSet.controlCharacterSet] componentsJoinedByString:@" "];
}

static NSString *midi_name(MIDIObjectRef o) {
  CFStringRef s = NULL;
  if (MIDIObjectGetStringProperty(o, kMIDIPropertyDisplayName, &s) != noErr || !s) return @"";
  return clean(CFBridgingRelease(s));
}

static NSString *audio_string(AudioObjectID dev, AudioObjectPropertySelector what) {
  AudioObjectPropertyAddress a = { what, kAudioObjectPropertyScopeGlobal, 0 };
  CFStringRef s = NULL;
  UInt32 size = sizeof s;
  return AudioObjectGetPropertyData(dev, &a, 0, NULL, &size, &s) == noErr && s ? clean(CFBridgingRelease(s)) : @"";
}

/* The sound devices that go one way: kAudioObjectPropertyScopeInput or Output. */
static NSArray<NSNumber *> *audio_devices(AudioObjectPropertyScope way) {
  AudioObjectPropertyAddress a = { kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal, 0 };
  UInt32 size = 0;
  NSMutableArray *out = [NSMutableArray array];
  if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &a, 0, NULL, &size) != noErr || !size) return out;
  NSMutableData *ids = [NSMutableData dataWithLength:size];
  if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &a, 0, NULL, &size, ids.mutableBytes) != noErr) return out;
  for (UInt32 i = 0; i < size / sizeof(AudioObjectID); i++) {
    AudioObjectID dev = ((AudioObjectID *)ids.mutableBytes)[i];
    AudioObjectPropertyAddress in = { kAudioDevicePropertyStreams, way, 0 };
    UInt32 streams = 0;
    if (AudioObjectGetPropertyDataSize(dev, &in, 0, NULL, &streams) == noErr && streams) [out addObject:@(dev)];
  }
  return out;
}

/* What CoreAudio knows the one with this name by. Nil if there's none. */
static NSString *audio_uid(NSString *name, AudioObjectPropertyScope way) {
  for (NSNumber *dev in audio_devices(way)) {
    if (![audio_string(dev.unsignedIntValue, kAudioObjectPropertyName) isEqualToString:name]) continue;
    NSString *uid = audio_string(dev.unsignedIntValue, kAudioDevicePropertyDeviceUID);
    if (uid.length) return uid;
  }
  return nil;
}

static NSString *list(void) {
  NSMutableString *out = [NSMutableString string];
  io_iterator_t it = 0;
  if (IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching(kIOSerialBSDServiceValue), &it) == KERN_SUCCESS) {
    for (io_object_t o; (o = IOIteratorNext(it)); IOObjectRelease(o)) {
      NSString *path = CFBridgingRelease(IORegistryEntryCreateCFProperty(o, CFSTR(kIOCalloutDeviceKey), kCFAllocatorDefault, 0));
      NSNumber *vid = property(o, CFSTR("idVendor")), *pid = property(o, CFSTR("idProduct"));
      if (!path || !vid || !pid) continue;
      [out appendFormat:@"serial\t%@\t%04x:%04x\t%@\n", path, vid.intValue, pid.intValue, clean(property(o, CFSTR("USB Product Name")))];
    }
    IOObjectRelease(it);
  }
  for (ItemCount i = 0, n = MIDIGetNumberOfSources(); i < n; i++) [out appendFormat:@"midi\t%@\t\t\n", midi_name(MIDIGetSource(i))];
  for (NSNumber *dev in audio_devices(kAudioObjectPropertyScopeInput)) [out appendFormat:@"audio\t%@\t\t\n", audio_string(dev.unsignedIntValue, kAudioObjectPropertyName)];
  for (NSNumber *dev in audio_devices(kAudioObjectPropertyScopeOutput)) [out appendFormat:@"speaker\t%@\t\t\n", audio_string(dev.unsignedIntValue, kAudioObjectPropertyName)];
  return out;
}

/* Stop when 404-agent does. */
static void *until_stdin_ends(void *unused) {
  char b[256];
  for (ssize_t n; (n = read(0, b, sizeof b)) != 0;) if (n < 0 && errno != EINTR) break;
  exit(OK);
}
static void leave_with_parent(void) { pthread_t t; pthread_create(&t, NULL, until_stdin_ends, NULL); }

static void *give_up(void *unused) {
  sleep(LIST_SECONDS);
  die(FAILED, @"macOS doesn't answer. Unplug the 404 and plug it in again");
  return NULL;
}

static MIDIClientRef midi_client(void) {
  MIDIClientRef client = 0;
  OSStatus e = MIDIClientCreate(CFSTR("404-agent"), NULL, NULL, &client);
  if (e != noErr) die(FAILED, [NSString stringWithFormat:@"macOS's MIDI service doesn't answer (error %d)", (int)e]);
  return client;
}

static void watch(void) {
  leave_with_parent();
  /* CoreMIDI only hears about new ports with a client, on a run loop. Serial ports don't depend on it. */
  MIDIClientRef client = 0;
  MIDIClientCreate(CFSTR("404-agent"), NULL, NULL, &client);
  for (NSString *last = nil;;) @autoreleasepool {
    NSString *now = list();
    if (![now isEqualToString:last]) { NSString *s = [now stringByAppendingString:@".\n"]; put(s.UTF8String, strlen(s.UTF8String)); }
    last = now;
    CFAbsoluteTime end = CFAbsoluteTimeGetCurrent() + 1;
    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 1, false);
    /* With nothing to run it comes back at once. */
    double left = end - CFAbsoluteTimeGetCurrent();
    if (left > 0) usleep((useconds_t)(left * 1e6));
  }
}

/* ---- serial */

static void cant_open(int e) {
  /* EWOULDBLOCK: somebody else has the lock. */
  if (e == EBUSY || e == EWOULDBLOCK) die(BUSY, @(strerror(EBUSY)));
  die(e == EACCES || e == EPERM ? DENIED : e == ENOENT || e == ENXIO ? MISSING : FAILED, @(strerror(e)));
}

static void serial(const char *path) {
  /*
   * Nobody else, from here on: another program could take some of the replies. It takes two things to say so. The lock
   * comes with the opening, works on every device and ends with this program, but only counts for programs that ask for it.
   * TIOCEXCL keeps all of them out, but it's up to the driver: USB serial ports do it, and pseudo-terminals only refuse root.
   */
  int fd = open(path, O_RDWR | O_NOCTTY | O_NONBLOCK | O_EXLOCK);
  if (fd < 0) cant_open(errno);
  if (ioctl(fd, TIOCEXCL) < 0) cant_open(errno);
  struct termios t;
  if (tcgetattr(fd, &t) == 0) {
    cfmakeraw(&t);
    t.c_cflag &= ~(tcflag_t)(CSTOPB | PARENB | CRTSCTS);
    t.c_cflag |= CS8 | CLOCAL | CREAD | HUPCL;
    cfsetspeed(&t, B115200);
    if (tcsetattr(fd, TCSANOW, &t) < 0) die(FAILED, [NSString stringWithFormat:@"can't set up the port: %s", strerror(errno)]);
    /* termios stops at 230400. */
    speed_t speed = 921600;
    ioctl(fd, IOSSIOSPEED, &speed);
    ioctl(fd, TIOCSDTR);
  }
  put("open\n", 5);
  static char in[65536], out[65536];
  size_t have = 0, sent = 0;
  for (;;) {
    fd_set r, w;
    FD_ZERO(&r); FD_ZERO(&w);
    FD_SET(fd, &r);
    if (sent < have) FD_SET(fd, &w); else FD_SET(0, &r);
    if (select(fd + 1, &r, &w, NULL, NULL) < 0) { if (errno == EINTR) continue; die(FAILED, @(strerror(errno))); }
    if (FD_ISSET(fd, &r)) {
      ssize_t n = read(fd, in, sizeof in);
      if (n > 0) put(in, (size_t)n);
      else if (n == 0 || (errno != EAGAIN && errno != EINTR)) die(UNPLUGGED, n ? @(strerror(errno)) : @"the port closed");
    }
    if (FD_ISSET(fd, &w)) {
      ssize_t n = write(fd, out + sent, have - sent);
      if (n > 0) sent += (size_t)n;
      else if (n < 0 && errno != EAGAIN && errno != EINTR) die(UNPLUGGED, @(strerror(errno)));
    }
    if (FD_ISSET(0, &r)) {
      ssize_t n = read(0, out, sizeof out);
      if (n < 0 && errno == EINTR) continue;
      if (n <= 0) break;
      have = (size_t)n; sent = 0;
    }
  }
  ioctl(fd, TIOCNXCL);
  close(fd);
}

/* ---- MIDI */

static MIDIPortRef midi_out;
static MIDIEndpointRef midi_dest;

static void midi_send(const unsigned char *b, int n) {
  static unsigned char room[SYSEX_MAX + 4096];
  /* A packet holds 64 KB at most, and a long message may go over several. */
  for (int at = 0; at < n;) {
    int k = n - at > 16384 ? 16384 : n - at;
    MIDIPacketList *packets = (MIDIPacketList *)room;
    MIDIPacket *p = MIDIPacketListInit(packets);
    if (MIDIPacketListAdd(packets, sizeof room, p, 0, (ByteCount)k, b + at)) MIDISend(midi_out, midi_dest, packets);
    at += k;
  }
}

static void midi_heard(const MIDIPacketList *packets, void *a, void *b) {
  const MIDIPacket *p = &packets->packet[0];
  for (UInt32 i = 0; i < packets->numPackets; i++, p = MIDIPacketNext(p)) put(p->data, p->length);
}

static void *midi_from_stdin(void *unused) {
  static Midi m;
  unsigned char b[4096];
  for (ssize_t n; (n = read(0, b, sizeof b)) != 0;) {
    if (n > 0) midi_feed(&m, b, (size_t)n, midi_send);
    else if (errno != EINTR) break;
  }
  exit(OK);
}

static MIDIEndpointRef source_named(NSString *name) {
  for (ItemCount i = 0, n = MIDIGetNumberOfSources(); i < n; i++) if ([midi_name(MIDIGetSource(i)) isEqualToString:name]) return MIDIGetSource(i);
  return 0;
}

static MIDIDeviceRef device_of(MIDIEndpointRef e) {
  MIDIEntityRef entity = 0;
  MIDIDeviceRef dev = 0;
  return MIDIEndpointGetEntity(e, &entity) == noErr && entity && MIDIEntityGetDevice(entity, &dev) == noErr ? dev : 0;
}

/* The way out of the port with this way in. They usually have one name, but always one device. */
static MIDIEndpointRef destination_for(MIDIEndpointRef source, NSString *name) {
  ItemCount n = MIDIGetNumberOfDestinations();
  for (ItemCount i = 0; i < n; i++) if ([midi_name(MIDIGetDestination(i)) isEqualToString:name]) return MIDIGetDestination(i);
  MIDIDeviceRef dev = device_of(source);
  for (ItemCount i = 0; dev && i < n; i++) if (device_of(MIDIGetDestination(i)) == dev) return MIDIGetDestination(i);
  return 0;
}

static void midi(NSString *name) {
  MIDIClientRef client = midi_client();
  MIDIEndpointRef source = source_named(name);
  if (!source) die(MISSING, [NSString stringWithFormat:@"there's no MIDI port called %@", name]);
  if (!(midi_dest = destination_for(source, name))) die(MISSING, [NSString stringWithFormat:@"%@ takes no MIDI", name]);
  MIDIPortRef in = 0;
  OSStatus e = MIDIOutputPortCreate(client, CFSTR("out"), &midi_out);
  if (e == noErr) e = MIDIInputPortCreate(client, CFSTR("in"), midi_heard, NULL, &in);
  if (e != noErr) die(FAILED, [NSString stringWithFormat:@"MIDI error %d", (int)e]);
  put("open\n", 5);
  if ((e = MIDIPortConnectSource(in, source, NULL)) != noErr) die(FAILED, [NSString stringWithFormat:@"MIDI error %d", (int)e]);
  pthread_t t;
  pthread_create(&t, NULL, midi_from_stdin, NULL);
  for (;;) @autoreleasepool {
    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.5, false);
    if (!source_named(name)) die(UNPLUGGED, @"the MIDI port is gone");
  }
}

/* ---- sound */

/*
 * macOS asks the person before a program may listen, and shows the reason in this program's Info.plist. It would look for
 * that reason in the program that started this one, and a background service has none. So this one starts itself again,
 * answering for itself. Apps that run other programs do this too (Chrome, Qt Creator, LLDB).
 */
static void answer_for_yourself(char **argv) {
  if (getenv("SP404_AGENT_USB_SELF")) return;
  int (*disclaim)(posix_spawnattr_t *, int) = dlsym(RTLD_DEFAULT, "responsibility_spawnattrs_setdisclaim");
  char path[4096];
  uint32_t size = sizeof path;
  if (!disclaim || _NSGetExecutablePath(path, &size)) return;
  setenv("SP404_AGENT_USB_SELF", "1", 1);
  posix_spawnattr_t a;
  posix_spawnattr_init(&a);
  posix_spawnattr_setflags(&a, POSIX_SPAWN_SETEXEC);
  disclaim(&a, 1);
  posix_spawn(NULL, path, NULL, &a, argv, environ);
}

static const AudioStreamBasicDescription SOUND = {
  .mSampleRate = RATE, .mFormatID = kAudioFormatLinearPCM, .mFormatFlags = kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked,
  .mBytesPerPacket = FRAME, .mFramesPerPacket = 1, .mBytesPerFrame = FRAME, .mChannelsPerFrame = 2, .mBitsPerChannel = 16,
};

static _Atomic size_t sound_left;
static void sound_heard(void *q, AudioQueueRef queue, AudioQueueBufferRef b, const AudioTimeStamp *t, UInt32 n, const AudioStreamPacketDescription *d) {
  size_t k = b->mAudioDataByteSize < sound_left ? b->mAudioDataByteSize : sound_left;
  put(b->mAudioData, k);
  if (!(sound_left -= k)) exit(OK);
  AudioQueueEnqueueBuffer(queue, b, 0, NULL);
}

static void record(NSString *name, double seconds) {
  leave_with_parent();
  NSString *uid = audio_uid(name, kAudioObjectPropertyScopeInput);
  if (!uid) die(MISSING, [NSString stringWithFormat:@"there's no sound input called %@", name]);
  dispatch_semaphore_t answered = dispatch_semaphore_create(0);
  __block BOOL allowed = NO;
  [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio completionHandler:^(BOOL yes) { allowed = yes; dispatch_semaphore_signal(answered); }];
  BOOL late = dispatch_semaphore_wait(answered, dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_SEC)) != 0;
  if (late || !allowed) die(DENIED, @"macOS doesn't let 404-agent listen yet. Turn it on in System Settings > Privacy & Security > Microphone");
  AudioQueueRef q;
  OSStatus e = AudioQueueNewInput(&SOUND, sound_heard, NULL, NULL, NULL, 0, &q);
  CFStringRef id = (__bridge CFStringRef)uid;
  if (e == noErr) e = AudioQueueSetProperty(q, kAudioQueueProperty_CurrentDevice, &id, sizeof id);
  if (e != noErr) die(FAILED, [NSString stringWithFormat:@"can't record %@ (error %d)", name, (int)e]);
  sound_left = (size_t)(seconds * RATE) * FRAME;
  unsigned char h[44];
  wav_header(h, (unsigned)sound_left);
  put(h, sizeof h);
  for (int i = 0; i < 4; i++) {
    AudioQueueBufferRef b;
    if ((e = AudioQueueAllocateBuffer(q, RATE / 20 * FRAME, &b)) == noErr) e = AudioQueueEnqueueBuffer(q, b, 0, NULL);
    if (e != noErr) die(FAILED, [NSString stringWithFormat:@"can't record %@ (error %d)", name, (int)e]);
  }
  if ((e = AudioQueueStart(q, NULL)) != noErr) die(FAILED, [NSString stringWithFormat:@"can't record %@ (error %d)", name, (int)e]);
  sleep((unsigned)seconds + 5);
  die(FAILED, [NSString stringWithFormat:@"%@ sends no sound", name]);
}

static _Atomic int sound_taken;
/* Fill a buffer from stdin, and hand it over. */
static void sound_wanted(void *u, AudioQueueRef queue, AudioQueueBufferRef b) {
  if (!sound_left) return;
  size_t size = sound_left < b->mAudioDataBytesCapacity ? sound_left : b->mAudioDataBytesCapacity;
  for (size_t got = 0; got < size;) {
    ssize_t n = read(0, (char *)b->mAudioData + got, size - got);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) exit(OK); /* 404-agent is gone */
    got += (size_t)n;
  }
  b->mAudioDataByteSize = (UInt32)size;
  OSStatus e = AudioQueueEnqueueBuffer(queue, b, 0, NULL);
  if (e != noErr) die(UNPLUGGED, [NSString stringWithFormat:@"it stopped playing (error %d)", (int)e]);
  sound_left -= size;
  sound_taken++;
}

static BOOL is_running(AudioQueueRef q) {
  UInt32 yes = 0, n = sizeof yes;
  return AudioQueueGetProperty(q, kAudioQueueProperty_IsRunning, &yes, &n) == noErr && yes;
}

static void play(NSString *name, size_t size) {
  NSString *uid = audio_uid(name, kAudioObjectPropertyScopeOutput);
  if (!uid) die(MISSING, [NSString stringWithFormat:@"there's no sound output called %@", name]);
  if (!(sound_left = size)) return;
  AudioQueueRef q;
  OSStatus e = AudioQueueNewOutput(&SOUND, sound_wanted, NULL, NULL, NULL, 0, &q);
  CFStringRef id = (__bridge CFStringRef)uid;
  if (e == noErr) e = AudioQueueSetProperty(q, kAudioQueueProperty_CurrentDevice, &id, sizeof id);
  for (int i = 0; e == noErr && i < 8; i++) {
    AudioQueueBufferRef b;
    if ((e = AudioQueueAllocateBuffer(q, RATE / 20 * FRAME, &b)) == noErr) sound_wanted(NULL, q, b);
  }
  if (e == noErr) e = AudioQueueStart(q, NULL);
  if (e != noErr) die(FAILED, [NSString stringWithFormat:@"can't play through %@ (error %d)", name, (int)e]);
  /* It takes a buffer each time it has played one. */
  for (int before = -1, still = 0; sound_left; usleep(50000)) {
    still = sound_taken == before ? still + 1 : 0;
    before = sound_taken;
    if (still > 100) die(UNPLUGGED, [NSString stringWithFormat:@"%@ stopped playing", name]);
  }
  leave_with_parent();
  /* Plays what it has, then stops. A short sound can be all in before it has started. */
  for (int i = 0; i < 40 && !is_running(q); i++) usleep(50000);
  AudioQueueStop(q, false);
  for (int i = 0; i < 100; i++) {
    if (!is_running(q)) return;
    usleep(50000);
  }
  die(UNPLUGGED, [NSString stringWithFormat:@"%@ stopped playing", name]);
}

int main(int argc, char **argv) {
  @autoreleasepool {
    signal(SIGPIPE, SIG_IGN);
    /* Ctrl-C reaches every program in the terminal. 404-agent decides when this one is done. */
    signal(SIGINT, SIG_IGN);
    const char *what = argc > 1 ? argv[1] : "";
    if (!strcmp(what, "list")) { pthread_t t; pthread_create(&t, NULL, give_up, NULL); NSString *s = list(); put(s.UTF8String, strlen(s.UTF8String)); }
    else if (!strcmp(what, "watch")) watch();
    else if (!strcmp(what, "serial") && argc > 2) serial(argv[2]);
    else if (!strcmp(what, "midi") && argc > 2) midi(@(argv[2]));
    else if (!strcmp(what, "record") && argc > 3) { answer_for_yourself(argv); record(@(argv[2]), atof(argv[3])); }
    else if (!strcmp(what, "play") && argc > 3) play(@(argv[2]), strtoull(argv[3], NULL, 10));
    else die(FAILED, @"404-agent runs this program to reach the 404's USB ports. Run 404-agent instead.");
  }
  return OK;
}
