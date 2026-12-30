/* A MIDI port that only exists while this runs, for usb.test.ts: stdin is what it plays, stdout what it's sent. */
#include <CoreMIDI/CoreMIDI.h>
#include <unistd.h>

static void sent(const MIDIPacketList *l, void *a, void *b) {
  const MIDIPacket *p = &l->packet[0];
  for (UInt32 i = 0; i < l->numPackets; i++, p = MIDIPacketNext(p)) write(1, p->data, p->length);
}

int main(int argc, char **argv) {
  CFStringRef name = CFStringCreateWithCString(NULL, argv[1], kCFStringEncodingUTF8);
  MIDIClientRef c; MIDIEndpointRef out, in;
  if (MIDIClientCreate(name, NULL, NULL, &c) || MIDISourceCreate(c, name, &out) || MIDIDestinationCreate(c, name, sent, NULL, &in)) return 1;
  Byte b[256], room[1024];
  for (ssize_t n; (n = read(0, b, sizeof b)) > 0;) {
    MIDIPacketList *l = (MIDIPacketList *)room;
    MIDIPacketListAdd(l, sizeof room, MIDIPacketListInit(l), 0, (ByteCount)n, b);
    MIDIReceived(out, l);
  }
  return 0;
}
