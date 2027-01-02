/*
 * The 404's ports on Windows: SetupAPI, COM ports and WinMM. See usb.h. And the background link, which Windows has no
 * other way to run for one user without an administrator:
 *
 *   keep FILE   run the command in FILE, hidden, and start it again if it fails, like systemd and launchd do. FILE is UTF-8:
 *               the log file, then NAME=VALUE lines, an empty line, and the program and its arguments, a line each
 *   stop FILE   end that, letting the command finish what it's doing. Exits 4 if it wasn't running
 *
 * It's a program without a window, so nothing flashes up. Output only goes to pipes.
 */
#define WIN32_LEAN_AND_MEAN
#define UNICODE
#define _UNICODE
#include <windows.h>
#include <mmsystem.h>
#include <setupapi.h>
#include <shellapi.h>
#include <wchar.h>
#include "usb.h"

static char *utf8(const wchar_t *w) {
  int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
  char *s = malloc((size_t)n + 1);
  WideCharToMultiByte(CP_UTF8, 0, w, -1, s, n, NULL, NULL);
  return s;
}

static wchar_t *wide(const char *s) {
  int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
  wchar_t *w = malloc(sizeof(wchar_t) * (size_t)(n + 1));
  MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n);
  return w;
}

static void die(int code, const wchar_t *why) {
  char *s = utf8(why);
  DWORD n;
  HANDLE err = GetStdHandle(STD_ERROR_HANDLE);
  WriteFile(err, s, (DWORD)strlen(s), &n, NULL);
  WriteFile(err, "\n", 1, &n, NULL);
  ExitProcess((UINT)code);
}

static void die_with(int code, DWORD error) {
  wchar_t text[512] = L"";
  DWORD n = FormatMessageW(FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS, NULL, error, 0, text, 512, NULL);
  while (n && (text[n - 1] == L'\n' || text[n - 1] == L'\r' || text[n - 1] == L'.')) text[--n] = 0;
  if (!n) wsprintfW(text, L"Windows error %lu", error);
  die(code, text);
}

static void put(const void *data, size_t size) {
  DWORD n;
  for (const char *p = data; size; p += n, size -= n)
    if (!WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), p, (DWORD)size, &n, NULL) || !n) ExitProcess(OK); /* nobody is listening */
}

/* ---- what's plugged in */

typedef struct { char *s; size_t len, room; } Text;
static void add(Text *t, const char *s) {
  size_t n = strlen(s);
  if (t->len + n + 1 > t->room) t->s = realloc(t->s, t->room = (t->len + n + 1) * 2);
  memcpy(t->s + t->len, s, n + 1);
  t->len += n;
}
static void line(Text *t, const char *kind, const wchar_t *name, const char *ids, const wchar_t *product) {
  char *n = utf8(name), *p = utf8(product);
  for (char *c = n; *c; c++) if ((unsigned char)*c < 32) *c = ' ';
  for (char *c = p; *c; c++) if ((unsigned char)*c < 32) *c = ' ';
  add(t, kind); add(t, "\t"); add(t, n); add(t, "\t"); add(t, ids); add(t, "\t"); add(t, p); add(t, "\n");
  free(n); free(p);
}

static const GUID COM_PORTS = { 0x86E0D1E0, 0x8089, 0x11D0, { 0x9C, 0xE4, 0x08, 0x00, 0x3E, 0x30, 0x1F, 0x73 } };
/* The name the device gives itself. Windows' own is "USB Serial Device (COM5)". */
static const DEVPROPKEY PRODUCT = { { 0x540B947E, 0x8B40, 0x45BC, { 0xA8, 0xA2, 0x6A, 0x0B, 0x89, 0x4C, 0xBD, 0xA2 } }, 4 };

static void list_serial(Text *t) {
  HDEVINFO all = SetupDiGetClassDevsW(&COM_PORTS, NULL, NULL, DIGCF_PRESENT | DIGCF_DEVICEINTERFACE);
  if (all == INVALID_HANDLE_VALUE) return;
  SP_DEVINFO_DATA d = { .cbSize = sizeof d };
  for (DWORD i = 0; SetupDiEnumDeviceInfo(all, i, &d); i++) {
    wchar_t id[512] = L"", name[64] = L"", path[80], product[256] = L"";
    SetupDiGetDeviceRegistryPropertyW(all, &d, SPDRP_HARDWAREID, NULL, (BYTE *)id, sizeof id - 4, NULL);
    HKEY key = SetupDiOpenDevRegKey(all, &d, DICS_FLAG_GLOBAL, 0, DIREG_DEV, KEY_READ);
    if (key == INVALID_HANDLE_VALUE) continue;
    DWORD size = sizeof name - 2;
    RegQueryValueExW(key, L"PortName", NULL, NULL, (BYTE *)name, &size);
    RegCloseKey(key);
    _wcsupr(id);
    wchar_t *vid = wcsstr(id, L"VID_"), *pid = wcsstr(id, L"PID_");
    if (!name[0] || !vid || !pid) continue;
    char ids[16];
    sprintf(ids, "%04lx:%04lx", wcstoul(vid + 4, NULL, 16) & 0xFFFF, wcstoul(pid + 4, NULL, 16) & 0xFFFF);
    DEVPROPTYPE type;
    if (!SetupDiGetDevicePropertyW(all, &d, &PRODUCT, &type, (BYTE *)product, sizeof product - 2, NULL, 0))
      SetupDiGetDeviceRegistryPropertyW(all, &d, SPDRP_FRIENDLYNAME, NULL, (BYTE *)product, sizeof product - 2, NULL);
    wsprintfW(path, L"\\\\.\\%s", name);
    line(t, "serial", path, ids, product);
  }
  SetupDiDestroyDeviceInfoList(all);
}

static void list(Text *t) {
  t->len = 0;
  add(t, "");
  list_serial(t);
  MIDIINCAPSW m;
  for (UINT i = 0, n = midiInGetNumDevs(); i < n; i++) if (!midiInGetDevCapsW(i, &m, sizeof m)) line(t, "midi", m.szPname, "", L"");
  WAVEINCAPSW w;
  for (UINT i = 0, n = waveInGetNumDevs(); i < n; i++) if (!waveInGetDevCapsW(i, &w, sizeof w)) line(t, "audio", w.szPname, "", L"");
  WAVEOUTCAPSW o;
  for (UINT i = 0, n = waveOutGetNumDevs(); i < n; i++) if (!waveOutGetDevCapsW(i, &o, sizeof o)) line(t, "speaker", o.szPname, "", L"");
}

/* Stop when 404-agent does. */
static DWORD WINAPI until_stdin_ends(void *unused) {
  char b[256];
  DWORD n;
  while (ReadFile(GetStdHandle(STD_INPUT_HANDLE), b, sizeof b, &n, NULL) && n) {}
  ExitProcess(OK);
}

static DWORD WINAPI give_up(void *unused) {
  Sleep(LIST_SECONDS * 1000);
  die(FAILED, L"Windows doesn't answer. Unplug the 404 and plug it in again");
  return 0;
}

static void watch(void) {
  CreateThread(NULL, 0, until_stdin_ends, NULL, 0, NULL);
  Text now = { 0 }, last = { 0 };
  for (int first = 1;; first = 0) {
    list(&now);
    if (first || strcmp(now.s, last.s)) {
      last.len = 0;
      add(&last, now.s);
      add(&now, ".\n");
      put(now.s, now.len);
    }
    Sleep(1000);
  }
}

/* ---- serial */

static HANDLE port;
static volatile LONG closing;

static BOOL finish(OVERLAPPED *o, BOOL ok, DWORD *n) {
  return ok || GetLastError() == ERROR_IO_PENDING ? GetOverlappedResult(port, o, n, TRUE) : FALSE;
}

static DWORD WINAPI serial_from_stdin(void *unused) {
  static char b[65536];
  OVERLAPPED o = { .hEvent = CreateEventW(NULL, TRUE, FALSE, NULL) };
  DWORD n, sent;
  while (ReadFile(GetStdHandle(STD_INPUT_HANDLE), b, sizeof b, &n, NULL) && n)
    for (DWORD at = 0; at < n; at += sent) {
      if (!finish(&o, WriteFile(port, b + at, n - at, NULL, &o), &sent)) die_with(UNPLUGGED, GetLastError());
      if (!sent) die(UNPLUGGED, L"the port isn't taking data");
    }
  InterlockedExchange(&closing, 1);
  CancelIoEx(port, NULL);
  CloseHandle(port);
  ExitProcess(OK);
}

static void lost(DWORD e) {
  if (closing) Sleep(INFINITE); /* the other thread is ending it */
  die_with(UNPLUGGED, e);
}

static void serial(const wchar_t *path) {
  port = CreateFileW(path, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING, FILE_FLAG_OVERLAPPED, NULL);
  if (port == INVALID_HANDLE_VALUE) {
    DWORD e = GetLastError();
    /* Windows has no permissions on these. "Access is denied" is how it says that another program has the port. */
    die_with(e == ERROR_ACCESS_DENIED || e == ERROR_SHARING_VIOLATION || e == ERROR_PIPE_BUSY ? BUSY : e == ERROR_FILE_NOT_FOUND ? MISSING : FAILED, e);
  }
  BOOL com = GetFileType(port) == FILE_TYPE_CHAR; /* a pipe has no speed to set */
  if (com) {
    DCB d = { .DCBlength = sizeof d };
    if (!GetCommState(port, &d)) die_with(FAILED, GetLastError());
    d.BaudRate = 921600; d.ByteSize = 8; d.Parity = NOPARITY; d.StopBits = ONESTOPBIT;
    d.fBinary = TRUE; d.fParity = FALSE; d.fOutxCtsFlow = d.fOutxDsrFlow = d.fDsrSensitivity = FALSE;
    d.fOutX = d.fInX = d.fErrorChar = d.fNull = d.fAbortOnError = FALSE;
    d.fDtrControl = DTR_CONTROL_ENABLE; d.fRtsControl = RTS_CONTROL_ENABLE;
    if (!SetCommState(port, &d)) die_with(FAILED, GetLastError());
    /* A read ends as soon as something has come in, or after a second with nothing. */
    COMMTIMEOUTS t = { MAXDWORD, MAXDWORD, 1000, 0, 4000 };
    if (!SetCommTimeouts(port, &t)) die_with(FAILED, GetLastError());
    SetupComm(port, 65536, 65536);
    PurgeComm(port, PURGE_RXCLEAR | PURGE_TXCLEAR);
  }
  put("open\n", 5);
  CreateThread(NULL, 0, serial_from_stdin, NULL, 0, NULL);
  static char b[65536];
  OVERLAPPED o = { .hEvent = CreateEventW(NULL, TRUE, FALSE, NULL) };
  for (DWORD n;;) {
    /* What's there, or the next byte. Asking for more, some drivers wait until they have it all. */
    COMSTAT there = { 0 };
    DWORD errors, want = sizeof b;
    if (com && !ClearCommError(port, &errors, &there)) lost(GetLastError());
    if (com) want = !there.cbInQue ? 1 : there.cbInQue < sizeof b ? there.cbInQue : sizeof b;
    if (!finish(&o, ReadFile(port, b, want, NULL, &o), &n)) lost(GetLastError());
    if (n) put(b, n);
    else if (!com) lost(ERROR_HANDLE_EOF);
  }
}

/* ---- MIDI */

static HMIDIOUT midi_out;

static void midi_send(const unsigned char *b, int n) {
  if (n <= 3) {
    midiOutShortMsg(midi_out, b[0] | (n > 1 ? b[1] << 8 : 0) | (n > 2 ? b[2] << 16 : 0));
    return;
  }
  MIDIHDR h = { .lpData = (char *)b, .dwBufferLength = (DWORD)n };
  if (midiOutPrepareHeader(midi_out, &h, sizeof h)) return;
  midiOutLongMsg(midi_out, &h, sizeof h);
  for (int i = 0; i < 4000 && midiOutUnprepareHeader(midi_out, &h, sizeof h) == MIDIERR_STILLPLAYING; i++) Sleep(1);
}

static DWORD WINAPI midi_from_stdin(void *main_thread) {
  static Midi m;
  unsigned char b[4096];
  DWORD n;
  while (ReadFile(GetStdHandle(STD_INPUT_HANDLE), b, sizeof b, &n, NULL) && n) midi_feed(&m, b, n, midi_send);
  PostThreadMessageW((DWORD)(ULONG_PTR)main_thread, WM_QUIT, 0, 0);
  return 0;
}

static int midi_in_named(const wchar_t *name) {
  MIDIINCAPSW c;
  for (UINT i = 0, n = midiInGetNumDevs(); i < n; i++) if (!midiInGetDevCapsW(i, &c, sizeof c) && !wcscmp(c.szPname, name)) return (int)i;
  return -1;
}

/* The way out of the port with this way in. They usually have the same name, and at least start with the same word. */
static int midi_out_for(const wchar_t *name) {
  MIDIOUTCAPSW c;
  size_t word = wcscspn(name, L" ");
  int like = -1;
  for (UINT i = 0, n = midiOutGetNumDevs(); i < n; i++) {
    if (midiOutGetDevCapsW(i, &c, sizeof c)) continue;
    if (!wcscmp(c.szPname, name)) return (int)i;
    if (like < 0 && !_wcsnicmp(c.szPname, name, word)) like = (int)i;
  }
  return like;
}

static void midi_check(MMRESULT r) {
  if (!r) return;
  wchar_t text[MAXERRORLENGTH] = L"";
  midiInGetErrorTextW(r, text, MAXERRORLENGTH);
  die(r == MMSYSERR_ALLOCATED ? BUSY : r == MMSYSERR_BADDEVICEID || r == MMSYSERR_NODRIVER ? MISSING : FAILED, text[0] ? text : L"MIDI error");
}

static void midi(const wchar_t *name) {
  MSG msg;
  PeekMessageW(&msg, NULL, WM_USER, WM_USER, PM_NOREMOVE); /* makes this thread's message queue */
  int in = midi_in_named(name), out = midi_out_for(name);
  if (in < 0) die(MISSING, L"there's no MIDI port with that name");
  if (out < 0) die(MISSING, L"it takes no MIDI");
  HMIDIIN h;
  midi_check(midiInOpen(&h, (UINT)in, GetCurrentThreadId(), 0, CALLBACK_THREAD));
  midi_check(midiOutOpen(&midi_out, (UINT)out, 0, 0, CALLBACK_NULL));
  static MIDIHDR sysex[4];
  for (int i = 0; i < 4; i++) {
    sysex[i].lpData = malloc(SYSEX_MAX);
    sysex[i].dwBufferLength = SYSEX_MAX;
    if (!midiInPrepareHeader(h, &sysex[i], sizeof sysex[i])) midiInAddBuffer(h, &sysex[i], sizeof sysex[i]);
  }
  put("open\n", 5);
  midi_check(midiInStart(h));
  CreateThread(NULL, 0, midi_from_stdin, (void *)(ULONG_PTR)GetCurrentThreadId(), 0, NULL);
  SetTimer(NULL, 0, 500, NULL);
  while (GetMessageW(&msg, NULL, 0, 0) > 0) {
    if (msg.message == MM_MIM_DATA) {
      unsigned char b[3] = { (unsigned char)msg.lParam, (unsigned char)(msg.lParam >> 8), (unsigned char)(msg.lParam >> 16) };
      put(b, (size_t)midi_size(b[0]));
    } else if (msg.message == MM_MIM_LONGDATA) {
      MIDIHDR *s = (MIDIHDR *)msg.lParam;
      if (s->dwBytesRecorded) put(s->lpData, s->dwBytesRecorded);
      s->dwBytesRecorded = 0;
      midiInAddBuffer(h, s, sizeof *s);
    } else if (msg.message == MM_MIM_CLOSE || (msg.message == WM_TIMER && midi_in_named(name) < 0)) die(UNPLUGGED, L"the MIDI port is gone");
  }
  midiInStop(h);
  midiInReset(h);
  midiInClose(h);
  midiOutClose(midi_out);
}

/* ---- sound */

static void record(const wchar_t *name, double seconds) {
  CreateThread(NULL, 0, until_stdin_ends, NULL, 0, NULL);
  int dev = -1;
  WAVEINCAPSW c;
  for (UINT i = 0, n = waveInGetNumDevs(); i < n && dev < 0; i++) if (!waveInGetDevCapsW(i, &c, sizeof c) && !wcscmp(c.szPname, name)) dev = (int)i;
  if (dev < 0) die(MISSING, L"there's no sound input with that name");
  WAVEFORMATEX f = { WAVE_FORMAT_PCM, 2, RATE, RATE * FRAME, FRAME, 16, 0 };
  HWAVEIN h;
  HANDLE full = CreateEventW(NULL, FALSE, FALSE, NULL);
  MMRESULT r = waveInOpen(&h, (UINT)dev, &f, (DWORD_PTR)full, 0, CALLBACK_EVENT);
  if (r) {
    wchar_t text[MAXERRORLENGTH] = L"can't record it";
    waveInGetErrorTextW(r, text, MAXERRORLENGTH);
    die(r == MMSYSERR_ALLOCATED ? BUSY : FAILED, text);
  }
  static WAVEHDR b[8];
  static char room[8][RATE / 20 * FRAME];
  for (int i = 0; i < 8; i++) {
    b[i].lpData = room[i];
    b[i].dwBufferLength = sizeof room[i];
    waveInPrepareHeader(h, &b[i], sizeof b[i]);
    waveInAddBuffer(h, &b[i], sizeof b[i]);
  }
  size_t left = (size_t)(seconds * RATE) * FRAME;
  unsigned char head[44];
  wav_header(head, (unsigned)left);
  put(head, sizeof head);
  if (waveInStart(h)) die(FAILED, L"can't record it. Is the microphone allowed for desktop apps in Settings > Privacy & security > Microphone?");
  for (int next = 0; left;) {
    if (!(b[next].dwFlags & WHDR_DONE)) {
      if (WaitForSingleObject(full, 5000) == WAIT_TIMEOUT) die(FAILED, L"it sends no sound. Is the microphone allowed for desktop apps in Settings > Privacy & security > Microphone?");
      continue;
    }
    size_t k = b[next].dwBytesRecorded < left ? b[next].dwBytesRecorded : left;
    put(b[next].lpData, k);
    left -= k;
    waveInAddBuffer(h, &b[next], sizeof b[next]);
    next = (next + 1) % 8;
  }
}

/* As much of `size` as there is before stdin closes. */
static DWORD take(char *to, DWORD size) {
  DWORD got = 0;
  for (DWORD n; got < size && ReadFile(GetStdHandle(STD_INPUT_HANDLE), to + got, size - got, &n, NULL) && n; got += n) {}
  return got;
}

static void play_check(MMRESULT r) {
  if (!r) return;
  wchar_t text[MAXERRORLENGTH] = L"can't play through it";
  waveOutGetErrorTextW(r, text, MAXERRORLENGTH);
  die(r == MMSYSERR_ALLOCATED ? BUSY : r == MMSYSERR_BADDEVICEID || r == MMSYSERR_NODRIVER ? UNPLUGGED : FAILED, text);
}

static void play(const wchar_t *name, unsigned long long left) {
  int dev = -1;
  WAVEOUTCAPSW c;
  for (UINT i = 0, n = waveOutGetNumDevs(); i < n && dev < 0; i++) if (!waveOutGetDevCapsW(i, &c, sizeof c) && !wcscmp(c.szPname, name)) dev = (int)i;
  if (dev < 0) die(MISSING, L"there's no sound output with that name");
  WAVEFORMATEX f = { WAVE_FORMAT_PCM, 2, RATE, RATE * FRAME, FRAME, 16, 0 };
  HWAVEOUT h;
  HANDLE played = CreateEventW(NULL, FALSE, FALSE, NULL);
  play_check(waveOutOpen(&h, (UINT)dev, &f, (DWORD_PTR)played, 0, CALLBACK_EVENT));
  /* It starts once there's enough to go on with. */
  play_check(waveOutPause(h));
  static WAVEHDR b[8];
  static char room[8][RATE / 20 * FRAME];
  int waiting = 0, paused = 1, all_in = !left;
  for (int next = 0; left || waiting; next = (next + 1) % 8) {
    /* The oldest one, unless it has never been used. */
    if (b[next].dwFlags & WHDR_PREPARED) {
      while (!(b[next].dwFlags & WHDR_DONE)) if (WaitForSingleObject(played, 5000) == WAIT_TIMEOUT && !(b[next].dwFlags & WHDR_DONE)) die(UNPLUGGED, L"it stopped playing");
      waveOutUnprepareHeader(h, &b[next], sizeof b[next]);
      b[next].dwFlags = 0;
      waiting--;
    }
    if (left) {
      DWORD size = left < sizeof room[next] ? (DWORD)left : (DWORD)sizeof room[next];
      if (take(room[next], size) < size) ExitProcess(OK); /* 404-agent is gone */
      left -= size;
      b[next].lpData = room[next];
      b[next].dwBufferLength = size;
      play_check(waveOutPrepareHeader(h, &b[next], sizeof b[next]));
      play_check(waveOutWrite(h, &b[next], sizeof b[next]));
      waiting++;
    }
    if (!left && !all_in) { all_in = 1; CreateThread(NULL, 0, until_stdin_ends, NULL, 0, NULL); }
    if (paused && (waiting == 8 || !left)) { paused = 0; play_check(waveOutRestart(h)); }
  }
  waveOutClose(h);
}

/* ---- the background link */

#define STOP_MS 20000

/* What `keep` and `stop` know each other by. */
static void names(const wchar_t *file, wchar_t stop[64], wchar_t running[64]) {
  wchar_t full[32768];
  unsigned long long h = 14695981039346656037ULL;
  if (!GetFullPathNameW(file, 32768, full, NULL)) die_with(FAILED, GetLastError());
  for (wchar_t *c = full; *c; c++) h = (h ^ towlower(*c == L'/' ? L'\\' : *c)) * 1099511628211ULL;
  wsprintfW(stop, L"Global\\404-agent-stop-%08x%08x", (unsigned)(h >> 32), (unsigned)h);
  wsprintfW(running, L"Global\\404-agent-keep-%08x%08x", (unsigned)(h >> 32), (unsigned)h);
}

/* One argument, the way every Windows program takes its command line apart again. */
static void quote(wchar_t *out, const wchar_t *arg) {
  out += wcslen(out);
  *out++ = L'"';
  for (int slashes = 0;; arg++) {
    if (*arg == L'\\') { slashes++; continue; }
    if (!*arg || *arg == L'"') slashes *= 2;
    while (slashes) { *out++ = L'\\'; slashes--; }
    if (!*arg) break;
    if (*arg == L'"') *out++ = L'\\';
    *out++ = *arg;
  }
  *out++ = L'"'; *out++ = L' '; *out = 0;
}

static void keep(const wchar_t *file) {
  HANDLE f = CreateFileW(file, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING, 0, NULL);
  if (f == INVALID_HANDLE_VALUE) die_with(MISSING, GetLastError());
  static char text[65536];
  DWORD n = 0;
  if (!ReadFile(f, text, sizeof text - 1, &n, NULL)) die_with(FAILED, GetLastError());
  CloseHandle(f);
  wchar_t *log = NULL;
  static wchar_t command[131072];
  int part = 0; /* the log, the environment, the command */
  for (char *l = text, *end; *l; l = end) {
    end = l + strcspn(l, "\n");
    if (*end) *end++ = 0;
    l[strcspn(l, "\r")] = 0;
    if (part == 1 && !*l) { part = 2; continue; }
    wchar_t *w = wide(l), *is;
    if (part == 0) { log = w; part = 1; }
    else if (part == 2) quote(command, w);
    else if ((is = wcschr(w, L'='))) { *is = 0; SetEnvironmentVariableW(w, is + 1); }
  }
  if (part != 2 || !command[0]) die(FAILED, L"that file has no command");

  wchar_t stop_name[64], running_name[64];
  names(file, stop_name, running_name);
  HANDLE stop = CreateEventW(NULL, TRUE, FALSE, stop_name), running = CreateMutexW(NULL, FALSE, running_name);
  if (!stop || !running) die_with(FAILED, GetLastError());
  DWORD got = WaitForSingleObject(running, 0);
  if (got != WAIT_OBJECT_0 && got != WAIT_ABANDONED) return; /* it's running already */
  ResetEvent(stop);

  /*
   * 404-agent starts this in a process group of its own, and Windows turns Ctrl-C off in those, also for every program they
   * start. The command has to hear it, or it can't finish what it's doing when it's stopped.
   */
  SetConsoleCtrlHandler(NULL, FALSE);

  /* Whatever happens to this program, the command goes with it. */
  HANDLE job = CreateJobObjectW(NULL, NULL);
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = { 0 };
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof limits);

  WIN32_FILE_ATTRIBUTE_DATA size;
  if (GetFileAttributesExW(log, GetFileExInfoStandard, &size) && size.nFileSizeLow > 1 << 20) DeleteFileW(log);
  SECURITY_ATTRIBUTES inherit = { sizeof inherit, NULL, TRUE };
  HANDLE out = CreateFileW(log, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, &inherit, OPEN_ALWAYS, 0, NULL);
  HANDLE nothing = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &inherit, OPEN_EXISTING, 0, NULL);
  for (;;) {
    STARTUPINFOW s = { .cb = sizeof s, .dwFlags = STARTF_USESTDHANDLES, .hStdInput = nothing, .hStdOutput = out, .hStdError = out };
    PROCESS_INFORMATION p;
    static wchar_t line[131072];
    wcscpy(line, command);
    if (!CreateProcessW(NULL, line, NULL, NULL, TRUE, CREATE_NO_WINDOW | CREATE_SUSPENDED, NULL, NULL, &s, &p)) die_with(FAILED, GetLastError());
    AssignProcessToJobObject(job, p.hProcess);
    ResumeThread(p.hThread);
    CloseHandle(p.hThread);
    HANDLE both[2] = { stop, p.hProcess };
    if (WaitForMultipleObjects(2, both, FALSE, INFINITE) == WAIT_OBJECT_0) {
      /* Ctrl-C, on the hidden console it has to itself. */
      if (AttachConsole(p.dwProcessId)) {
        SetConsoleCtrlHandler(NULL, TRUE);
        GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0);
      }
      WaitForSingleObject(p.hProcess, STOP_MS);
      return;
    }
    DWORD code = 0;
    GetExitCodeProcess(p.hProcess, &code);
    CloseHandle(p.hProcess);
    if (!code || WaitForSingleObject(stop, 5000) == WAIT_OBJECT_0) return;
  }
}

static int stop(const wchar_t *file) {
  wchar_t stop_name[64], running_name[64];
  names(file, stop_name, running_name);
  HANDLE running = OpenMutexW(SYNCHRONIZE, FALSE, running_name), event = OpenEventW(EVENT_MODIFY_STATE, FALSE, stop_name);
  if (!running || !event) return MISSING;
  SetEvent(event);
  DWORD got = WaitForSingleObject(running, STOP_MS + 5000);
  return got == WAIT_OBJECT_0 || got == WAIT_ABANDONED ? OK : FAILED;
}

int WINAPI WinMain(HINSTANCE a, HINSTANCE b, LPSTR c, int d) {
  int argc;
  wchar_t **argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  const wchar_t *what = argc > 1 ? argv[1] : L"";
  if (!wcscmp(what, L"list")) { Text t = { 0 }; CreateThread(NULL, 0, give_up, NULL, 0, NULL); list(&t); put(t.s, t.len); }
  else if (!wcscmp(what, L"watch")) watch();
  else if (!wcscmp(what, L"serial") && argc > 2) serial(argv[2]);
  else if (!wcscmp(what, L"midi") && argc > 2) midi(argv[2]);
  else if (!wcscmp(what, L"record") && argc > 3) record(argv[2], wcstod(argv[3], NULL));
  else if (!wcscmp(what, L"play") && argc > 3) play(argv[2], _wcstoui64(argv[3], NULL, 10));
  else if (!wcscmp(what, L"keep") && argc > 2) keep(argv[2]);
  else if (!wcscmp(what, L"stop") && argc > 2) return stop(argv[2]);
  else die(FAILED, L"404-agent runs this program to reach the 404's USB ports. Run 404-agent instead.");
  return OK;
}
