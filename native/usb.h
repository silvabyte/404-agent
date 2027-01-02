/*
 * 404-agent-usb: the 404's USB ports, for macOS and Windows. Linux has them as files (src/device/port.ts). These don't, so
 * this program opens them, and 404-agent talks to it over pipes (src/device/usb.ts):
 *
 *   list                 one line per port:  serial|midi|audio|speaker <tab> path or name <tab> vid:pid <tab> product. Fails after
 *                        LIST_SECONDS if a driver or the system's MIDI service hangs, because 404-agent waits for it
 *   watch                the same, again each time something is plugged in or out. Each list ends with a line "."
 *   serial PATH          stdin goes to the port, and what comes in to stdout
 *   midi NAME            the same, for MIDI
 *   record NAME SECONDS  a WAV of what it plays, on stdout
 *   play NAME BYTES      plays that much sound from stdin (48 kHz, 16 bits, stereo), and ends when it has been heard
 *
 * serial and midi say "open\n" before anything else. All of them stop when stdin closes, so nothing is left holding a port
 * when 404-agent is gone. Otherwise the last line on stderr says what went wrong, and the exit code which kind it was.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum { OK = 0, FAILED = 1, BUSY = 2, DENIED = 3, MISSING = 4, UNPLUGGED = 5 };

#define SYSEX_MAX 65536
#define LIST_SECONDS 10

/* Cuts a stream of MIDI bytes into whole messages. Both systems only take those. */
typedef struct {
  unsigned char buf[SYSEX_MAX];
  int len, need;
  unsigned char status;
} Midi;

static int midi_size(unsigned char status) {
  if (status < 0xC0 || (status >= 0xE0 && status < 0xF0) || status == 0xF2) return 3;
  if (status < 0xE0 || status == 0xF1 || status == 0xF3) return 2;
  return 1;
}

static void midi_feed(Midi *m, const unsigned char *b, size_t n, void (*emit)(const unsigned char *, int)) {
  for (size_t i = 0; i < n; i++) {
    unsigned char c = b[i];
    if (c >= 0xF8) { emit(&c, 1); continue; } /* clock and such may come in the middle of another message */
    if (c == 0xF7) {
      if (m->status == 0xF0 && m->len < SYSEX_MAX) { m->buf[m->len++] = c; emit(m->buf, m->len); }
      m->status = 0; m->len = 0;
      continue;
    }
    if (c & 0x80) {
      m->status = c; m->buf[0] = c; m->len = 1;
      m->need = c == 0xF0 ? 0 : midi_size(c);
    } else if (!m->status) continue;
    else if (m->status == 0xF0) {
      if (m->len < SYSEX_MAX) m->buf[m->len++] = c;
      continue;
    } else {
      if (!m->len) { m->buf[0] = m->status; m->len = 1; } /* running status */
      m->buf[m->len++] = c;
    }
    if (m->need && m->len == m->need) {
      emit(m->buf, m->len);
      m->len = 0;
      if (m->status >= 0xF0) m->status = 0;
    }
  }
}

static void le(unsigned char *p, unsigned v, int n) { for (int i = 0; i < n; i++) p[i] = (unsigned char)(v >> (8 * i)); }

/* 48 kHz, 16 bits, stereo: what the 404 sends and takes. */
#define RATE 48000
#define FRAME 4
static void wav_header(unsigned char h[44], unsigned bytes) {
  memcpy(h, "RIFF\0\0\0\0WAVEfmt ", 16);
  le(h + 4, 36 + bytes, 4); le(h + 16, 16, 4); le(h + 20, 1, 2); le(h + 22, 2, 2);
  le(h + 24, RATE, 4); le(h + 28, RATE * FRAME, 4); le(h + 32, FRAME, 2); le(h + 34, 16, 2);
  memcpy(h + 36, "data", 4); le(h + 40, bytes, 4);
}
