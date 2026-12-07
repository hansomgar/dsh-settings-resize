/*
 * window-keeper — remember and restore the DeepSeek Harness window placement.
 *
 * Started by the dsh-settings-resize plugin when DSH boots. Three startup modes, chosen in
 * Settings → General:
 *
 *   restore   apply the saved position, size and maximized state (default)
 *   maximize  maximize on the monitor the window was on when it last closed
 *   native    do not touch the window at all
 *
 * In all three modes the placement keeps being recorded while DSH runs, so switching to
 * "restore" later has a fresh record to work from.
 *
 * Recording is event driven: a WinEvent hook reports location changes on the tracked window,
 * and the placement is read only when it settles. A window that never moves is never touched.
 *
 * It exits when the DSH window is gone, so its lifetime is the app session.
 *
 * Why a separate process at all: the DSH window belongs to the Electron process, while plugin
 * code runs in the separate DSH Host process, and no IPC channel exposes window geometry.
 *
 * Coordinates: read and written exclusively through GetWindowPlacement / SetWindowPlacement.
 * Both use the same workspace coordinate space (relative to the primary monitor's work area),
 * so a saved placement round-trips exactly and a window on a secondary monitor returns there.
 *
 * Build: gcc -O2 -s -o window-keeper.exe window-keeper.c -luser32
 */

#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdarg.h>
#include <tlhelp32.h>

#define MIN_MAIN_WIDTH 900
#define SETTLE_MS      1000
#define PUMP_MS        1000
#define LIVENESS_MS    3000
#define RECONCILE_MS   60000

/* Rotate the diagnostic log past this size; see rotate_log_if_needed. */
#define LOG_MAX_BYTES  (64 * 1024)

#define DEFAULT_TIMEOUT_SECONDS 60
#define DEFAULT_GONE_GRACE_SECONDS 600

/* ------------------------------------------------------------------ placement */

typedef struct {
  int    x, y, w, h;
  int    maximized;
  int    has_monitor;
  int    mx, my, mw, mh;
} Placement;

/* ------------------------------------------------------------------ globals */

static wchar_t g_statePath[MAX_PATH];
static wchar_t g_logPath[MAX_PATH];        /* empty when logging is off */
static int     g_logEnabled = 0;

static HWND      g_target = NULL;
static ULONGLONG g_eventTick = 0;          /* 0 = nothing pending */
static ULONGLONG g_startTick = 0;

/* ------------------------------------------------------------------ helpers */

static ULONGLONG now_ms(void) {
  return GetTickCount64() - g_startTick;
}

/*
 * Rotate the diagnostic log once it passes LOG_MAX_BYTES.
 *
 * The log is only written when -LogPath is passed, so it is diagnostic rather than routine — but
 * a long-running session with a chatty window could still fill a disk over weeks. One previous
 * generation is kept as <path>.old, which is enough to compare "what happened last time".
 */
static void rotate_log_if_needed(void) {
  WIN32_FILE_ATTRIBUTE_DATA info;
  if (!GetFileAttributesExW(g_logPath, GetFileExInfoStandard, &info)) return;
  ULONGLONG size = ((ULONGLONG)info.nFileSizeHigh << 32) | info.nFileSizeLow;
  if (size < LOG_MAX_BYTES) return;

  wchar_t rotated[MAX_PATH];
  _snwprintf(rotated, MAX_PATH - 1, L"%s.old", g_logPath);
  rotated[MAX_PATH - 1] = L'\0';
  DeleteFileW(rotated);
  MoveFileW(g_logPath, rotated);
}

static void log_line(const char *fmt, ...) {
  if (!g_logEnabled) return;
  rotate_log_if_needed();
  /*
   * Narrow stream on purpose: opening with ccs=UTF-8 makes the stream wide, and mixing a wide
   * timestamp with narrow vfprintf on the same stream is undefined — the log came out with
   * timestamps but no messages. One character width throughout keeps it predictable.
   */
  FILE *f = _wfopen(g_logPath, L"a");
  if (f) {
    SYSTEMTIME st;
    GetLocalTime(&st);
    fprintf(f, "%02d:%02d:%02d.%03d ", st.wHour, st.wMinute, st.wSecond, st.wMilliseconds);
    va_list ap;
    va_start(ap, fmt);
    vfprintf(f, fmt, ap);
    va_end(ap);
    fputc('\n', f);
    fclose(f);
  }
}

/* ------------------------------------------------------------------ window search */

typedef struct {
  HWND hwnd;
  int  width;
} FindCtx;

/*
 * Process identity is decided up front, not per window.
 *
 * The window class alone is not enough: every Chromium/Electron app uses Chrome_WidgetWin_1, so
 * a width-only match can lock onto Chrome, Edge or an editor window — and then the location hook
 * never matches, because the events come from a different window. That was a real bug here.
 *
 * Asking each candidate window to name its process cost about 27 seconds per enumeration on this
 * machine, because OpenProcess + QueryFullProcessImageName ran for every Chromium window on the
 * desktop. Collecting the pids once and comparing integers is what makes the search instant.
 */
static DWORD g_dshPids[64];
static int   g_dshPidCount = 0;

static void collect_dsh_pids(void) {
  g_dshPidCount = 0;
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE) return;
  PROCESSENTRY32W pe;
  pe.dwSize = sizeof(pe);
  if (Process32FirstW(snap, &pe)) {
    do {
      if (_wcsicmp(pe.szExeFile, L"DeepSeek Harness.exe") == 0) {
        if (g_dshPidCount < (int)(sizeof(g_dshPids) / sizeof(g_dshPids[0]))) {
          g_dshPids[g_dshPidCount++] = pe.th32ProcessID;
        }
      }
    } while (Process32NextW(snap, &pe));
  }
  CloseHandle(snap);
}

static int is_dsh_pid(DWORD pid) {
  for (int i = 0; i < g_dshPidCount; i++) {
    if (g_dshPids[i] == pid) return 1;
  }
  return 0;
}

static BOOL CALLBACK find_proc(HWND hwnd, LPARAM lp) {
  FindCtx *ctx = (FindCtx *)lp;
  wchar_t cls[256];
  if (GetClassNameW(hwnd, cls, 256) == 0) return TRUE;
  if (wcscmp(cls, L"Chrome_WidgetWin_1") != 0) return TRUE;

  DWORD pid = 0;
  GetWindowThreadProcessId(hwnd, &pid);
  if (pid == 0 || !is_dsh_pid(pid)) return TRUE;

  /*
   * Only visible windows count.
   *
   * Electron creates hidden Chrome_WidgetWin_1 windows that can be wider than the real one.
   * Picking the widest regardless of visibility selected such a window and then waited ~26s for
   * it to become visible, while the window that actually emits location events was a different
   * handle. Requiring visibility picks the real one immediately.
   */
  if (!IsWindowVisible(hwnd)) return TRUE;

  RECT r;
  if (!GetWindowRect(hwnd, &r)) return TRUE;
  int w = r.right - r.left;
  if (w < MIN_MAIN_WIDTH) return TRUE;

  if (w > ctx->width) {
    ctx->width = w;
    ctx->hwnd = hwnd;
  }
  return TRUE;
}

static HWND find_main_window(void) {
  FindCtx ctx = { NULL, 0 };
  EnumWindows(find_proc, (LPARAM)&ctx);
  return ctx.hwnd;
}



/* ------------------------------------------------------------------ placement read/write */

static int read_placement(HWND hwnd, Placement *out) {
  WINDOWPLACEMENT wp;
  memset(&wp, 0, sizeof(wp));
  wp.length = sizeof(wp);
  if (!GetWindowPlacement(hwnd, &wp)) return 0;

  out->x = wp.rcNormalPosition.left;
  out->y = wp.rcNormalPosition.top;
  out->w = wp.rcNormalPosition.right - wp.rcNormalPosition.left;
  out->h = wp.rcNormalPosition.bottom - wp.rcNormalPosition.top;
  out->maximized = (wp.showCmd == SW_SHOWMAXIMIZED) ? 1 : 0;
  out->has_monitor = 0;
  out->mx = 0;
  out->my = 0;
  out->mw = 0;
  out->mh = 0;
  return 1;
}

static int read_monitor(HWND hwnd, Placement *out) {
  HMONITOR mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
  MONITORINFO mi;
  memset(&mi, 0, sizeof(mi));
  mi.cbSize = sizeof(mi);
  if (!GetMonitorInfoW(mon, &mi)) return 0;

  /* Workspace coordinates are relative to the primary monitor's work area. */
  POINT origin = { 0, 0 };
  HMONITOR primary = MonitorFromPoint(origin, MONITOR_DEFAULTTOPRIMARY);
  MONITORINFO pmi;
  memset(&pmi, 0, sizeof(pmi));
  pmi.cbSize = sizeof(pmi);
  if (!GetMonitorInfoW(primary, &pmi)) return 0;

  out->mx = mi.rcWork.left - pmi.rcWork.left;
  out->my = mi.rcWork.top - pmi.rcWork.top;
  out->mw = mi.rcWork.right - mi.rcWork.left;
  out->mh = mi.rcWork.bottom - mi.rcWork.top;
  out->has_monitor = 1;
  return 1;
}

static int apply_placement(HWND hwnd, const Placement *p, int maximize) {
  WINDOWPLACEMENT wp;
  memset(&wp, 0, sizeof(wp));
  wp.length = sizeof(wp);
  wp.flags = 0;
  wp.showCmd = maximize ? SW_SHOWMAXIMIZED : SW_SHOWNORMAL;
  wp.rcNormalPosition.left = p->x;
  wp.rcNormalPosition.top = p->y;
  wp.rcNormalPosition.right = p->x + p->w;
  wp.rcNormalPosition.bottom = p->y + p->h;

  /*
   * Un-maximize first, and it is not optional.
   *
   * SetWindowPlacement on a window that is ALREADY maximized silently ignores the new
   * placement: showCmd stays 3 and rcNormalPosition keeps its old value. That is what made a
   * secondary-monitor restore land back on the primary — the saved rectangle still described
   * wherever the window was last normalized.
   */
  if (IsZoomed(hwnd)) {
    ShowWindow(hwnd, SW_SHOWNORMAL);
    Sleep(120);
  }

  return SetWindowPlacement(hwnd, &wp) ? 1 : 0;
}

static void raise_window(HWND hwnd) {
  /* A window placed by a helper process lands visible but can stay behind the foreground one. */
  if (!IsWindowVisible(hwnd)) ShowWindow(hwnd, SW_SHOWNORMAL);
  BringWindowToTop(hwnd);
  SetForegroundWindow(hwnd);
}

/* ------------------------------------------------------------------ state file */

static void ensure_state_dir(void) {
  wchar_t dir[MAX_PATH];
  wcscpy(dir, g_statePath);
  wchar_t *slash = wcsrchr(dir, L'\\');
  if (slash) {
    *slash = L'\0';
    CreateDirectoryW(dir, NULL);
  }
}

static int read_saved_placement(Placement *out) {
  FILE *f = _wfopen(g_statePath, L"r");
  if (!f) return 0;

  char buf[2048];
  size_t n = fread(buf, 1, sizeof(buf) - 1, f);
  fclose(f);
  buf[n] = '\0';

  memset(out, 0, sizeof(*out));
  int got = 0;
  const char *keys[] = { "\"x\"", "\"y\"", "\"w\"", "\"h\"", "\"maximized\"" };
  int *slots[] = { &out->x, &out->y, &out->w, &out->h, &out->maximized };

  for (int i = 0; i < 5; i++) {
    const char *p = strstr(buf, keys[i]);
    if (!p) continue;
    p += strlen(keys[i]);
    while (*p && *p != ':') p++;
    if (*p == ':') p++;
    while (*p == ' ') p++;
    if (i == 4) out->maximized = (strncmp(p, "true", 4) == 0) ? 1 : 0;
    else *slots[i] = atoi(p);
    got++;
  }

  if (got < 4 || out->w < MIN_MAIN_WIDTH) return 0;

  /* Optional monitor block. */
  const char *mp = strstr(buf, "\"monitor\"");
  if (mp) {
    const char *mk[] = { "\"x\"", "\"y\"", "\"w\"", "\"h\"" };
    int mv[4] = { 0, 0, 0, 0 };
    int ok = 0;
    for (int i = 0; i < 4; i++) {
      const char *q = strstr(mp, mk[i]);
      if (q) {
        q += strlen(mk[i]);
        while (*q && *q != ':') q++;
        if (*q == ':') q++;
        mv[i] = atoi(q);
        ok++;
      }
    }
    if (ok == 4 && mv[2] > 0) {
      out->has_monitor = 1;
      out->mx = mv[0];
      out->my = mv[1];
      out->mw = mv[2];
      out->mh = mv[3];
    }
  }
  return 1;
}

static void save_placement(const Placement *p) {
  ensure_state_dir();
  FILE *f = _wfopen(g_statePath, L"w");
  if (!f) return;

  fprintf(f, "{\"x\":%d,\"y\":%d,\"w\":%d,\"h\":%d,\"maximized\":%s",
          p->x, p->y, p->w, p->h, p->maximized ? "true" : "false");
  if (p->has_monitor) {
    fprintf(f, ",\"monitor\":{\"x\":%d,\"y\":%d,\"w\":%d,\"h\":%d}",
            p->mx, p->my, p->mw, p->mh);
  }
  fprintf(f, "}\n");
  fclose(f);
}

/* ------------------------------------------------------------------ restore */

static void rect_on_monitor(const Placement *saved, Placement *out) {
  *out = *saved;
  if (!saved->has_monitor || saved->mw <= 0) return;

  int inside = saved->x >= saved->mx && saved->x < saved->mx + saved->mw &&
               saved->y >= saved->my && saved->y < saved->my + saved->mh;
  if (inside) return;

  /* Centre the saved size in that monitor instead of trusting an off-monitor rectangle. */
  int w = saved->w < saved->mw ? saved->w : saved->mw;
  int h = saved->h < saved->mh ? saved->h : saved->mh;
  out->x = saved->mx + (saved->mw - w) / 2;
  out->y = saved->my + (saved->mh - h) / 2;
  out->w = w;
  out->h = h;
}

static void apply_mode(HWND hwnd, const char *mode) {
  Placement saved;

  if (strcmp(mode, "native") == 0) {
    log_line("mode native: window untouched");
    return;
  }

  int have = read_saved_placement(&saved);
  if (!have) {
    ShowWindow(hwnd, SW_SHOWMAXIMIZED);
    raise_window(hwnd);
    log_line("no record: maximized (first run)");
    return;
  }

  if (strcmp(mode, "maximize") == 0) {
    Placement rect;
    rect_on_monitor(&saved, &rect);
    apply_placement(hwnd, &rect, 1);
    raise_window(hwnd);
    log_line("mode maximize: maximized on saved monitor");
    return;
  }

  apply_placement(hwnd, &saved, saved.maximized);
  raise_window(hwnd);
  log_line("mode restore: applied");
}

/* ------------------------------------------------------------------ event hook */

static void CALLBACK win_event_proc(HWINEVENTHOOK hook, DWORD event, HWND hwnd,
                                    LONG idObject, LONG idChild,
                                    DWORD thread, DWORD time) {
  (void)hook; (void)event; (void)idChild; (void)thread; (void)time;
  /*
   * OBJID_WINDOW (0) is the documented object for a top-level move, but a Win32 window that
   * hosts a client area often reports OBJID_CLIENT (-4) instead — measured here, moving the
   * DSH window produced only -4 and -9 events and never 0. Accepting both is what makes the
   * hook fire at all; the settle window collapses the extra events into one write.
   */
  if (hwnd == g_target && (idObject == OBJID_WINDOW || idObject == OBJID_CLIENT)) {
    if (g_eventTick == 0) log_line("event on target");
    g_eventTick = now_ms() + 1;   /* +1 so the sentinel stays distinct from 0 */
  }
}

/* ------------------------------------------------------------------ main */

static int parse_int_arg(int argc, char **argv, const char *name, int fallback) {
  for (int i = 1; i + 1 < argc; i++) {
    if (strcmp(argv[i], name) == 0) return atoi(argv[i + 1]);
  }
  return fallback;
}

static int parse_str_arg(int argc, char **argv, const char *name,
                         wchar_t *out, int outLen) {
  for (int i = 1; i + 1 < argc; i++) {
    if (strcmp(argv[i], name) == 0) {
      MultiByteToWideChar(CP_UTF8, 0, argv[i + 1], -1, out, outLen);
      out[outLen - 1] = L'\0';
      return 1;
    }
  }
  return 0;
}

int main(int argc, char **argv) {
  g_startTick = GetTickCount64();

  const char *mode = "restore";
  for (int i = 1; i + 1 < argc; i++) {
    if (strcmp(argv[i], "-Mode") == 0) mode = argv[i + 1];
  }
  int timeoutSeconds = parse_int_arg(argc, argv, "-TimeoutSeconds", DEFAULT_TIMEOUT_SECONDS);
  int goneGrace = parse_int_arg(argc, argv, "-GoneGraceSeconds", DEFAULT_GONE_GRACE_SECONDS);
  int applyOnly = 0;
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "-ApplyOnly") == 0) applyOnly = 1;
  }

  /* Default state path: %LOCALAPPDATA%\dsh-window-keeper\state.json */
  wchar_t localAppData[MAX_PATH];
  if (GetEnvironmentVariableW(L"LOCALAPPDATA", localAppData, MAX_PATH) == 0) {
    wcscpy(localAppData, L".");
  }
  _snwprintf(g_statePath, MAX_PATH, L"%s\\dsh-window-keeper\\state.json", localAppData);
  parse_str_arg(argc, argv, "-StatePath", g_statePath, MAX_PATH);

  if (parse_str_arg(argc, argv, "-LogPath", g_logPath, MAX_PATH)) g_logEnabled = 1;

  log_line("started mode=%s", mode);

  collect_dsh_pids();
  /* --- wait for the window to be shown --- */
  DWORD deadline = GetTickCount() + (DWORD)timeoutSeconds * 1000;
  HWND hwnd = NULL;
  while (GetTickCount() < deadline) {
    HWND candidate = find_main_window();
    if (candidate) { hwnd = candidate; break; }
    Sleep(300);
  }
  if (!hwnd) {
    log_line("exit: window never became visible");
    return 0;
  }
  log_line("found window %p", (void *)hwnd);

  /* Let the shell finish the frame it is building before moving it. */
  Sleep(250);

  apply_mode(hwnd, mode);
  if (applyOnly) return 0;

  /* --- record while the window exists --- */
  g_target = hwnd;

  /*
   * Create this thread's message queue BEFORE installing the hook.
   *
   * WINEVENT_OUTOFCONTEXT delivers events by posting to the hooking thread's queue. A console
   * process starts with no queue, so the hook installs successfully and then never fires — which
   * is exactly what happened here: "hook installed" logged, no events ever arrived. PowerShell
   * hid the problem because its host thread already owns a window message queue.
   */
  MSG msg;
  PeekMessageW(&msg, NULL, 0, 0, PM_NOREMOVE);

  HWINEVENTHOOK hook = SetWinEventHook(EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE,
                                       NULL, win_event_proc, 0, 0, WINEVENT_OUTOFCONTEXT);
  if (!hook) log_line("warn: SetWinEventHook failed; relying on the reconcile pass only");
  else log_line("hook installed");

  char lastSignature[256] = { 0 };
  int haveLast = 0;
  ULONGLONG nextLiveness = now_ms() + LIVENESS_MS;
  ULONGLONG nextReconcile = now_ms() + RECONCILE_MS;
  ULONGLONG missingSince = 0;
  int missing = 0;

  for (;;) {
    /* Drain the queue: this is what delivers the hook callbacks. Capped so a continuously
     * repainting window cannot starve the settle check below. */
    int handled = 0;
    while (handled < 256 && PeekMessageW(&msg, NULL, 0, 0, PM_REMOVE)) {
      handled++;
      if (msg.message == WM_QUIT) break;
      TranslateMessage(&msg);
      DispatchMessageW(&msg);
    }

    ULONGLONG now = now_ms();

    if (now >= nextLiveness) {
      nextLiveness = now + LIVENESS_MS;
      collect_dsh_pids();
      HWND live = find_main_window();
      if (!live) {
        if (!missing) { missing = 1; missingSince = now; log_line("window lookup failed; starting grace"); }
        if ((now - missingSince) / 1000 >= (ULONGLONG)goneGrace) {
          log_line("exit: window missing too long");
          break;
        }
      } else {
        if (missing) { missing = 0; log_line("window is back"); }
        if (live != g_target) {
          log_line("tracked window changed");
          g_target = live;
          g_eventTick = now + 1;
        }
      }
    }

    int due = (g_eventTick != 0 && now >= g_eventTick - 1 + SETTLE_MS);
    if (!due && now >= nextReconcile) due = 1;

    if (due) {
      g_eventTick = 0;
      if (now >= nextReconcile) nextReconcile = now + RECONCILE_MS;

      HWND live = find_main_window();
      if (live) {
        Placement p;
        if (read_placement(live, &p)) {
          read_monitor(live, &p);
          char sig[256];
          _snprintf(sig, sizeof(sig), "%d|%d|%d|%d|%d|%d|%d|%d|%d",
                    p.x, p.y, p.w, p.h, p.maximized, p.mx, p.my, p.mw, p.mh);
          if (!haveLast || strcmp(sig, lastSignature) != 0) {
            strcpy(lastSignature, sig);
            haveLast = 1;
            save_placement(&p);
            log_line("placement saved");
          }
        }
      }
    }

    Sleep(PUMP_MS);
  }

  if (hook) UnhookWinEvent(hook);
  return 0;
}