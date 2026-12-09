// tmux/vim-style per-pane copy mode embedded in each pane's header.
// Toggle with ctrl-shift-[ (`copy-mode.toggle` in keys.json) or Command Palette "Copy mode".
// Full key list: README.md beside this file. Logic lives in motion.js (node motion.test.mjs).
import { View, div, svg, image } from "gpui-kit";
import { h_flex, InputState, Input } from "gpui-base";
import {
  run, props, closeOverlay, theme, focused, terminals, panes,
  terminalRows, notify, checking, shared, setShared, settings, appHome, home,
  readTextFile, writeTextFile, nextCommand,
} from "herdr";
import * as M from "./motion.js";

const HISTORY = "copy-mode.history";
const LAST_SEARCH = "copy-mode.search";
const MARKS = "copy-mode.marks";
const SETTINGS_BACKUP = "copy-mode.settings-backup";
const PENDING = Symbol("pending");

// Selection highlight colors while focused on a copy-mode pane: [dark, light].
const COLORS = {
  cursor: ["#7a5410", "#f3d27a"],
  visual: ["#2b5ea8", "#a9c8f5"],
};

const NAMED = new Set(["escape", "enter", "backspace", "tab", "up", "down", "left", "right", "pageup", "pagedown", "home", "end", "delete"]);
const CTRL_USED = new Set(["ctrl-c", "ctrl-d", "ctrl-u", "ctrl-f", "ctrl-b", "ctrl-e", "ctrl-y", "ctrl-n", "ctrl-j", "ctrl-p"]);
const SHIFTED = { 1: "!", 2: "@", 3: "#", 4: "$", 5: "%", 6: "^", 7: "&", 8: "*", 9: "(", 0: ")", "-": "_", "=": "+", "[": "{", "]": "}", ";": ":", "'": '"', ",": "<", ".": ">", "/": "?", "`": "~", "\\": "|" };
const OBJECTS = { "(": "(", ")": "(", b: "(", "[": "[", "]": "[", "{": "{", "}": "{", B: "{", "<": "<", ">": "<" };

// ---- module-scoped shared state across all mounted pane headers -----------
const sessions = new Map(); // termId -> CopySession
const mountedHeaders = new Map(); // paneId -> CopyMode instance
const paneSignals = new Map(); // paneId -> { queue: [], resolve: fn | null }

let wantColor = null;
let appliedColor = null;
let colorJob = null;

function alpha(hex, a) {
  return (hex || "#888888").slice(0, 7) + a;
}

function keyName(e) {
  const k = e.key || "";
  const m = e.modifiers || {};
  if (m.control) return (e.keystroke || "").replace("shift-", "");
  if (k === "space") return " ";
  if (NAMED.has(k)) return k;
  const kc = e.key_char;
  if (kc && !/[ㄱ-ㆎ가-힣]/u.test(kc)) return kc;
  if (k.length === 1) return m.shift ? (SHIFTED[k] ?? k.toUpperCase()) : k;
  return k;
}

function isToggleShortcut(e) {
  const m = e.modifiers || {};
  if (!m.control || m.alt || m.platform) return false;
  const ks = e.keystroke || "";
  if (ks === "ctrl-shift-[" || ks === "ctrl-{" || ks === "ctrl-shift-{") return true;
  const k = e.key || "";
  const kc = e.key_char || "";
  return (m.shift && (k === "[" || k === "{")) || k === "{" || kc === "{";
}

function single(key) {
  return [...key].length === 1;
}

function createSession(term, pane) {
  return {
    term,
    pane,
    buf: new M.Buffer((from, count) => terminalRows(term, from, count)),
    mode: "normal", // normal | visual | line
    cur: { row: 0, col: 0 },
    anchor: null,
    want: 0,
    count: "",
    op: null,
    pending: null,
    hl: null,
    msg: "",
    countInfo: "",
    matchCache: null,
    lastFind: null,
    prevJump: null,
    origin: null,
    ready: false,
    cleaned: false,
  };
}

function readScroll(term) {
  return panes().find((p) => p.terminal === term)?.scroll ?? null;
}

function modeColor(s) {
  if (!s || !s.ready) return null;
  const i = settings()?.dark === false ? 1 : 0;
  return (s.mode === "normal" ? COLORS.cursor : COLORS.visual)[i];
}

// ---- shared-promise wakeups (no timers in render, zero idle CPU) ----------

function signalPane(paneId, ev) {
  let slot = paneSignals.get(paneId);
  if (!slot) {
    slot = { queue: [], resolve: null };
    paneSignals.set(paneId, slot);
  }
  if (slot.resolve) {
    const r = slot.resolve;
    slot.resolve = null;
    r(ev);
  } else {
    slot.queue.push(ev);
  }
}

function waitPaneSignal(paneId) {
  let slot = paneSignals.get(paneId);
  if (!slot) {
    slot = { queue: [], resolve: null };
    paneSignals.set(paneId, slot);
  }
  if (slot.queue.length) return Promise.resolve(slot.queue.shift());
  return new Promise((resolve) => { slot.resolve = resolve; });
}

// ---- highlight color sync (active copy-mode pane only) --------------------

function syncGlobalColor() {
  if (checking()) return;
  const curTerm = focused()?.terminal ?? null;
  const active = curTerm ? sessions.get(curTerm) : null;
  const next = active && active.ready ? modeColor(active) : null;
  if (next === wantColor) return;
  wantColor = next;
  runColorWork();
}

function runColorWork() {
  if (colorJob) return colorJob;
  colorJob = (async () => {
    try {
      while (appliedColor !== wantColor) {
        const c = wantColor;
        if (c) await writeSelectionColor(c);
        else await restoreSettings();
        appliedColor = c;
      }
    } catch (e) {
      console.log("copy-mode: settings.json", String(e?.message ?? e));
      appliedColor = wantColor;
    } finally {
      colorJob = null;
    }
  })();
  return colorJob;
}

async function writeSelectionColor(color) {
  const path = appHome() + "/settings.json";
  const cur = await readTextFile(path);
  const backup = shared(SETTINGS_BACKUP);
  const obj = cur ? JSON.parse(cur) : {};
  obj.colors = { ...(obj.colors ?? {}), selection: color };
  const text = JSON.stringify(obj, null, 2) + "\n";
  if (text !== cur) await writeTextFile(path, text, cur);
  setShared(SETTINGS_BACKUP, { original: backup ? backup.original : cur, written: text });
}

async function restoreSettings() {
  const b = shared(SETTINGS_BACKUP);
  if (!b) return;
  const path = appHome() + "/settings.json";
  const cur = await readTextFile(path);
  let text;
  if (cur === b.written && b.original != null) text = b.original;
  else {
    const obj = cur ? JSON.parse(cur) : {};
    const prev = b.original ? JSON.parse(b.original).colors?.selection : undefined;
    if (prev !== undefined) obj.colors = { ...(obj.colors ?? {}), selection: prev };
    else if (obj.colors) {
      delete obj.colors.selection;
      if (!Object.keys(obj.colors).length) delete obj.colors;
    }
    text = JSON.stringify(obj, null, 2) + "\n";
  }
  if (text !== cur) await writeTextFile(path, text, cur);
  setShared(SETTINGS_BACKUP, null);
}

function cleanupSession(s) {
  if (!s || s.cleaned || !s.term || checking()) return;
  s.cleaned = true;
  run("terminal.clear_selection", { terminal: s.term });
  const o = s.origin;
  if (!o || o.from_bottom === 0) run("terminal.scroll", { terminal: s.term, to: "bottom" });
  else {
    const now = readScroll(s.term);
    if (now && now.offset !== o.offset) run("terminal.scroll", { terminal: s.term, lines: o.offset - now.offset });
  }
}

// ---- sheet-pane visual helpers (normal / paused header) -------------------

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

function programInk(base, background) {
  const rgb = [1, 3, 5].map((i) => parseInt(background.slice(i, i + 2), 16));
  const linear = (ch) => {
    const srgb = ch / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
  const black = (light + 0.05) / 0.05;
  const white = 1.05 / (light + 0.05);
  const ink = black >= white ? 0 : 255;
  const mix = (w) => "#" + rgb.map((ch) => Math.round(ch + (ink - ch) * w).toString(16).padStart(2, "0")).join("");
  const foreground = mix(1);
  return {
    ...base, foreground, muted: foreground, dim: mix(0.78), hover: mix(0.12),
    accent: foreground, working: foreground, blocked: foreground, done: foreground,
  };
}

// ---- View (pane header + trigger fallback) --------------------------------

export default class CopyMode extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.closed = false;
    this.overlayId = p.overlay ?? null;
    this.role = p.pane || checking() ? "header" : "trigger";

    // Close any stale overlay (e.g. gutter left over from an earlier reload) or dispatch toggle.
    if (this.role === "trigger") {
      if (p.role !== "gutter") {
        if (mountedHeaders.size > 0) {
          run("copy-mode.toggle");
        } else {
          notify({
            title: "Copy mode",
            body: "Connect copy-mode to the pane header in your layout. See the installation recipe.",
            level: "warning",
            timeout: 3500,
          });
        }
      }
      if (this.overlayId) closeOverlay(this.overlayId);
      return;
    }

    this.paneId = p.pane ?? "p0";
    this.termId = p.terminal ?? (checking() ? "t0" : null);
    this.hovered = false;
    this.headerWidth = 600;
    this.wasFocused = false;
    this.handle = cx.focus_handle();
    this.input = InputState.new({ placeholder: "" });
    this.input.on("change", (_e, cx) => this.onInputChange(cx));
    this.input.on("submit", (_e, cx) => this.onInputSubmit(cx));

    this.prompt = null; // "/", "?" or ":"
    this.promptFrom = null;
    this.histPos = -1;
    this.regex = false;
    this.search = shared(LAST_SEARCH) ?? null;

    if (checking()) {
      const s = createSession(this.termId, this.paneId);
      s.ready = true;
      sessions.set(this.termId, s);
      return;
    }

    mountedHeaders.set(this.paneId, this);
    this.wasFocused = this.isMyPaneFocused();

    // Task 1: listen for `copy-mode.toggle` from keys.json / palette.
    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (this.closed) break;
        if (cmd === "toggle" && this.isMyPaneFocused()) {
          await this.toggleMySession(cx);
        }
      }
    });

    // Task 2: handle focus transitions & exit signals cleanly outside render().
    cx.spawn(async (cx) => {
      for (;;) {
        const ev = await waitPaneSignal(this.paneId);
        if (this.closed) break;
        if (ev.t === "focus-in") {
          await this.resumeMySession(cx);
        } else if (ev.t === "focus-out") {
          this.pauseMySession(cx);
        } else if (ev.t === "exit") {
          this.exitMySession(cx, ev.refocus);
        }
      }
    });

    if (this.termId && sessions.has(this.termId) && this.isMyPaneFocused()) {
      signalPane(this.paneId, { t: "focus-in" });
    }
  }

  async close(_cx) {
    this.closed = true;
    if (this.role !== "header") return;

    if (mountedHeaders.get(this.paneId) === this) mountedHeaders.delete(this.paneId);
    signalPane(this.paneId, { t: "noop" });
    this.input?.release();

    if (checking()) return;
    if (this.termId && sessions.has(this.termId)) {
      const stillAlive = terminals().some((x) => (x.address ?? x.id) === this.termId);
      if (!stillAlive) sessions.delete(this.termId);
    }
    syncGlobalColor();
    if (colorJob) await colorJob;
  }

  // ---- session helpers ----------------------------------------------------

  mySession() {
    return this.termId ? (sessions.get(this.termId) ?? null) : null;
  }

  isMyPaneFocused() {
    const f = focused();
    if (!f) return false;
    if (this.paneId && f.pane === this.paneId) return true;
    return Boolean(this.termId && f.terminal === this.termId);
  }

  async toggleMySession(cx) {
    if (!this.termId) {
      notify({ title: "Copy mode", body: "No terminal in this pane", level: "warning", timeout: 2500 });
      return;
    }
    if (sessions.has(this.termId)) {
      this.exitMySession(cx, true);
      return;
    }
    const s = createSession(this.termId, this.paneId);
    s.origin = readScroll(this.termId);
    sessions.set(this.termId, s);
    this.handle.focus();
    cx.notify();

    const scrolledUp = Boolean(s.origin && s.origin.from_bottom > 0);
    if (!scrolledUp) run("terminal.select", { terminal: this.termId });
    await cx.sleep(80);
    if (this.closed || sessions.get(this.termId) !== s) return;

    if (!s.buf.refresh() || !s.buf.total) {
      sessions.delete(this.termId);
      notify({ title: "Copy mode", body: "This terminal has no attached view", level: "warning", timeout: 2500 });
      syncGlobalColor();
      cx.notify();
      return;
    }

    let p;
    if (scrolledUp) {
      const v = this.viewOf(s);
      p = { row: v.top + v.len - 1, col: 0 };
    } else {
      const mine = terminals().find((x) => x.address === this.termId || x.id === this.termId);
      const sel = mine?.selection ?? (this.isMyPaneFocused() ? focused()?.selection : null) ?? null;
      p = sel ? sel.end : { row: s.buf.total - 1, col: 0 };
    }
    s.cur = M.at(s.buf, p.row, p.col);
    s.want = s.cur.col;
    s.ready = true;
    this.apply(s);

    if (this.isMyPaneFocused()) {
      this.handle.focus();
      syncGlobalColor();
      await cx.sleep(45);
      if (!this.closed && !this.prompt && sessions.get(this.termId) === s && this.isMyPaneFocused()) {
        this.handle.focus();
      }
    } else {
      syncGlobalColor();
    }
    cx.notify();
  }

  async resumeMySession(cx) {
    const s = this.mySession();
    if (!s) return;
    s.pane = this.paneId;
    if (s.ready) {
      if (!s.buf.refresh() || !s.buf.total) {
        await cx.sleep(60);
        if (this.closed || !this.isMyPaneFocused()) return;
        s.buf.refresh();
      }
      if (s.buf.total) {
        s.cur = M.at(s.buf, s.cur.row, s.cur.col);
        if (s.anchor) s.anchor = M.at(s.buf, s.anchor.row, s.anchor.col);
        if (s.hl) s.hl = M.at(s.buf, s.hl.row, s.hl.col);
        this.apply(s);
      }
    }
    if (!this.prompt) this.handle.focus();
    syncGlobalColor();
    cx.notify();

    await cx.sleep(50);
    if (!this.closed && !this.prompt && sessions.get(this.termId) === s && this.isMyPaneFocused()) {
      if (s.ready) this.apply(s);
      this.handle.focus();
      cx.notify();
    }
  }

  pauseMySession(cx) {
    if (this.prompt) this.cancelPrompt({ refocus: false });
    syncGlobalColor();
    cx.notify();
  }

  exitMySession(cx, refocusTerminal = true) {
    const s = this.mySession();
    if (!s) return;
    if (this.prompt) this.cancelPrompt({ refocus: false });
    cleanupSession(s);
    sessions.delete(this.termId);
    syncGlobalColor();
    if (refocusTerminal && this.isMyPaneFocused()) {
      run("pane.focus", { pane: this.paneId });
    }
    cx?.notify?.();
  }

  // ---- terminal operations ------------------------------------------------

  viewOf(s) {
    const total = s.buf.total;
    const pane = panes().find((p) => p.terminal === s.term);
    const sc = pane?.scroll;
    if (sc && sc.len) return { top: sc.offset, len: Math.min(sc.len, total) };
    if (pane) return { top: 0, len: total };
    const len = Math.min(total, 40);
    return { top: total - len, len };
  }

  select(s, at, to, mode) {
    run("terminal.select", { terminal: s.term, at, to, ...(mode ? { mode } : {}) });
  }

  apply(s) {
    if (!s || s.cleaned) return;
    if (s.mode === "visual") this.select(s, s.anchor, s.cur);
    else if (s.mode === "line") this.select(s, s.anchor, s.cur, "line");
    else if (s.hl) this.select(s, s.cur, s.hl);
    else this.select(s, s.cur, s.cur);
  }

  scrollTo(s, top) {
    const v = this.viewOf(s);
    const maxTop = Math.max(0, s.buf.total - v.len);
    const t = Math.max(0, Math.min(maxTop, top));
    if (t !== v.top) run("terminal.scroll", { terminal: s.term, lines: t - v.top });
    return { top: t, len: v.len };
  }

  // ---- keys ---------------------------------------------------------------

  onKey(e, cx) {
    const s = this.mySession();
    if (!s || !this.isMyPaneFocused()) return;
    const m = e.modifiers || {};
    if (this.prompt) {
      const k = e.key;
      if (k === "escape") {
        cx.stop_propagation();
        this.cancelPrompt();
      } else if ((k === "up" || k === "down") && this.prompt !== ":") {
        cx.stop_propagation();
        this.historyStep(k === "up" ? 1 : -1);
      } else if (e.keystroke === "ctrl-r" && this.prompt !== ":") {
        cx.stop_propagation();
        this.regex = !this.regex;
        this.onInputChange(cx);
      }
      cx.notify();
      return;
    }

    if (isToggleShortcut(e)) {
      cx.stop_propagation();
      this.exitMySession(cx, true);
      return;
    }

    // Let Herdr pane/tab/space/zoom shortcuts pass through unobstructed.
    if ((m.control && m.shift) || m.alt || m.platform) return;
    const key = keyName(e);
    if (m.control && !CTRL_USED.has(key)) return;

    cx.stop_propagation();
    // Ignore bare Tab so GPUI focus traversal never pulls keyboard focus out of copy mode.
    if (key === "tab") {
      this.handle.focus();
      return;
    }
    if (!s.ready) return;
    if (key === "enter" && Date.now() - (this.submittedAt ?? 0) < 150) return;
    if (!s.buf.refresh() || !s.buf.total) return;

    s.msg = "";
    this.dispatch(s, key, cx);
    syncGlobalColor();
    cx.notify();
  }

  dispatch(s, key, cx) {
    if (s.pending) {
      const p = s.pending;
      s.pending = null;
      if (key === "escape") { s.op = null; s.count = ""; return; }
      return this.onPending(s, p, key, cx);
    }
    if (/^[1-9]$/.test(key) || (key === "0" && s.count)) {
      s.count += key;
      return;
    }
    const n = s.count ? parseInt(s.count, 10) : 0;
    s.count = "";

    if (s.op) {
      if (key === "escape") { s.op = null; return; }
      if (key === "y") return this.yankLines(s, Math.max(1, s.op.n || 1) * Math.max(1, n || 1), cx, false);
      if (key === "i" || key === "a") { s.pending = { t: "obj", around: key === "a", n }; return; }
    } else if (this.command(s, key, n, cx)) return;

    const res = this.motion(s, key, n);
    if (res === PENDING) return;
    if (!res) { s.op = null; return; }
    this.finish(s, res, cx);
  }

  command(s, key, n, cx) {
    const N = Math.max(1, n || 1);
    switch (key) {
      case "escape":
        if (s.mode !== "normal") { s.mode = "normal"; s.anchor = null; this.apply(s); }
        else if (s.hl) { s.hl = null; this.apply(s); }
        else this.exitMySession(cx, true);
        return true;
      case "q":
      case "ctrl-c":
        this.exitMySession(cx, true);
        return true;
      case "v":
      case " ":
        this.toggleVisual(s, "visual");
        return true;
      case "V":
        this.toggleVisual(s, "line");
        return true;
      case "o":
        if (s.anchor) {
          [s.anchor, s.cur] = [s.cur, s.anchor];
          s.want = s.cur.col;
          this.apply(s);
        }
        return true;
      case "y":
        if (s.mode !== "normal") this.yankSelection(s, cx, false, false);
        else s.op = { n };
        return true;
      case "enter":
        if (s.mode !== "normal") this.yankSelection(s, cx, false, true);
        else this.yankLines(s, N, cx, true);
        return true;
      case "Y":
        if (s.mode !== "normal") this.yankSelection(s, cx, true, false);
        else this.yankLines(s, N, cx, false);
        return true;
      case "D":
        this.yank(s, s.cur, M.lineEnd(s.buf, s.cur.row), "char", cx, { exit: false });
        return true;
      case "i":
      case "a":
        if (s.mode !== "normal") s.pending = { t: "obj", around: key === "a", n };
        else this.exitMySession(cx, true);
        return true;
      case "/":
      case "?":
      case ":":
        this.openPrompt(s, key);
        return true;
      case "m":
        s.pending = { t: "mark-set" };
        return true;
      case "z":
        s.pending = { t: "z" };
        return true;
      case "ctrl-e":
      case "ctrl-y":
        this.scrollView(s, key === "ctrl-e" ? N : -N);
        return true;
      default:
        return false;
    }
  }

  toggleVisual(s, kind) {
    if (s.mode === kind) { s.mode = "normal"; s.anchor = null; }
    else {
      if (s.mode === "normal") s.anchor = { ...s.cur };
      s.mode = kind;
    }
    s.hl = null;
    this.apply(s);
  }

  motion(s, key, n) {
    const b = s.buf;
    const cur = s.cur;
    const cnt = n ? n * (s.op?.n || 1) : s.op?.n || 0;
    const N = Math.max(1, cnt);
    const rep = (f) => {
      let p = cur;
      for (let i = 0; i < N; i++) {
        const q = f(p);
        if (!q || M.cmp(q, p) === 0) break;
        p = q;
      }
      return p;
    };
    const vert = (d) => ({ pos: M.vertical(b, cur, d, s.want), kind: "line", keepWant: true });
    const v = () => this.viewOf(s);
    switch (key) {
      case "h": case "left": case "backspace":
        return { pos: M.left(b, cur, N), kind: "excl" };
      case "l": case "right": {
        const pos = M.right(b, cur, N);
        return { pos, kind: s.op && M.cmp(pos, cur) === 0 ? "incl" : "excl" };
      }
      case "j": case "down": case "ctrl-n": case "ctrl-j":
        return vert(N);
      case "k": case "up": case "ctrl-p":
        return vert(-N);
      case "0": case "home":
        return { pos: M.lineStart(b, cur.row), kind: "excl" };
      case "^":
        return { pos: M.lineFirst(b, cur.row), kind: "excl" };
      case "$": case "end":
        return { pos: M.lineEnd(b, M.clampRow(b, cur.row + N - 1)), kind: "incl", want: Infinity };
      case "w": case "W": {
        const pos = rep((p) => M.wordFwd(b, p, key === "W"));
        if (s.op && pos.row > cur.row && M.cmp(pos, M.lineFirst(b, pos.row)) <= 0) {
          return { pos: M.lineEnd(b, pos.row - 1), kind: "incl" };
        }
        return { pos, kind: "excl" };
      }
      case "b": case "B":
        return { pos: rep((p) => M.wordBack(b, p, key === "B")), kind: "excl" };
      case "e": case "E":
        return { pos: rep((p) => M.wordEnd(b, p, key === "E")), kind: "incl" };
      case "g":
        s.pending = { t: "g", cnt };
        return PENDING;
      case "G": {
        const row = cnt ? M.clampRow(b, cnt - 1) : b.total - 1;
        return { pos: M.lineFirst(b, row), kind: "line", jump: true };
      }
      case "H": {
        const w = v();
        return { pos: M.lineFirst(b, M.clampRow(b, Math.min(w.top + N - 1, w.top + w.len - 1))), kind: "line", jump: true };
      }
      case "M": {
        const w = v();
        return { pos: M.lineFirst(b, M.clampRow(b, w.top + Math.floor((w.len - 1) / 2))), kind: "line", jump: true };
      }
      case "L": {
        const w = v();
        return { pos: M.lineFirst(b, M.clampRow(b, Math.max(w.top, w.top + w.len - N))), kind: "line", jump: true };
      }
      case "{": case "}":
        return { pos: rep((p) => M.paragraph(b, p, key === "}" ? 1 : -1)), kind: "excl", jump: true };
      case "%": {
        if (cnt) return { pos: M.lineFirst(b, M.clampRow(b, Math.ceil((cnt * b.total) / 100) - 1)), kind: "line", jump: true };
        const pos = M.matchBracket(b, cur);
        if (!pos) { s.msg = "No bracket on this line"; return null; }
        return { pos, kind: "incl", jump: true };
      }
      case "f": case "F": case "t": case "T":
        s.pending = { t: "find", key, dir: key === "f" || key === "t" ? 1 : -1, till: key === "t" || key === "T", cnt };
        return PENDING;
      case ";": case ",": {
        const f = s.lastFind;
        if (!f) return null;
        const dir = key === ";" ? f.dir : -f.dir;
        return this.findMotion(s, f.ch, dir, f.till, N, true);
      }
      case "n": case "N":
        return this.searchMotion(s, key === "n" ? 1 : -1, N);
      case "*": case "#":
        return this.wordSearch(s, key === "*" ? 1 : -1, N);
      case "`": case "'":
        s.pending = { t: "mark-go", line: key === "'", key };
        return PENDING;
      case "ctrl-d": case "ctrl-u": {
        const half = Math.max(1, Math.floor(v().len / 2)) * N;
        return vert(key === "ctrl-d" ? half : -half);
      }
      case "ctrl-f": case "pagedown": case "ctrl-b": case "pageup": {
        const page = Math.max(1, v().len - 2) * N;
        return vert(key === "ctrl-f" || key === "pagedown" ? page : -page);
      }
      default:
        return null;
    }
  }

  onPending(s, p, key, cx) {
    const b = s.buf;
    switch (p.t) {
      case "g": {
        const N = Math.max(1, p.cnt);
        const rep = (f) => {
          let q = s.cur;
          for (let i = 0; i < N; i++) q = f(q);
          return q;
        };
        if (key === "g") {
          const row = p.cnt ? M.clampRow(b, p.cnt - 1) : 0;
          return this.finish(s, { pos: M.lineFirst(b, row), kind: "line", jump: true }, cx);
        }
        if (key === "e" || key === "E") return this.finish(s, { pos: rep((q) => M.wordEndBack(b, q, key === "E")), kind: "incl" }, cx);
        if (key === "_") return this.finish(s, { pos: M.lineEnd(b, s.cur.row), kind: "incl" }, cx);
        s.op = null;
        return;
      }
      case "z": {
        const v = this.viewOf(s);
        if (key === "z" || key === ".") this.scrollTo(s, s.cur.row - Math.floor(v.len / 2));
        else if (key === "t" || key === "enter") this.scrollTo(s, s.cur.row);
        else if (key === "b" || key === "-") this.scrollTo(s, s.cur.row - v.len + 1);
        return;
      }
      case "find": {
        if (!single(key)) { s.op = null; return; }
        s.lastFind = { ch: key, dir: p.dir, till: p.till };
        const res = this.findMotion(s, key, p.dir, p.till, Math.max(1, p.cnt), false);
        if (!res) { s.op = null; return; }
        return this.finish(s, res, cx);
      }
      case "mark-set": {
        if (!/^[a-zA-Z]$/.test(key)) return;
        const all = { ...(shared(MARKS) ?? {}) };
        all[s.term] = { ...(all[s.term] ?? {}), [key]: { ...s.cur } };
        setShared(MARKS, all);
        s.msg = `Mark ${key} set`;
        return;
      }
      case "mark-go": {
        let pos = null;
        if (key === "`" || key === "'") pos = s.prevJump;
        else if (/^[a-zA-Z]$/.test(key)) pos = shared(MARKS)?.[s.term]?.[key] ?? null;
        if (!pos) { s.msg = `Mark not set: ${key}`; s.op = null; return; }
        pos = M.at(b, pos.row, pos.col);
        if (p.line) pos = M.lineFirst(b, pos.row);
        return this.finish(s, { pos, kind: p.line ? "line" : "excl", jump: true }, cx);
      }
      case "obj":
        return this.onObject(s, key, p.around, cx);
    }
  }

  findMotion(s, ch, dir, till, N, repeat) {
    let p = s.cur;
    for (let i = 0; i < N; i++) {
      const q = M.findChar(s.buf, p, ch, dir, till, repeat || i > 0);
      if (!q) {
        if (i === 0) { s.msg = `Not found on this line: ${ch}`; return null; }
        break;
      }
      p = q;
    }
    return { pos: p, kind: dir > 0 ? "incl" : "excl" };
  }

  onObject(s, key, around, cx) {
    const b = s.buf;
    const p = s.cur;
    let o = null;
    if (key === "w" || key === "W") o = M.wordObject(b, p, key === "W", around);
    else if (key === '"' || key === "'" || key === "`") o = M.quoteObject(b, p, key, around);
    else if (OBJECTS[key]) o = M.bracketObject(b, p, OBJECTS[key], around);
    else if (key === "l") o = M.lineObject(b, p, around);
    else if (key === "p") o = M.paragraphObject(b, p, around);
    else if (key === "u") o = M.urlObject(b, p);
    else { s.op = null; return; }
    if (!o) {
      s.msg = `No ${around ? "a" : "i"}${key} here`;
      s.op = null;
      return;
    }
    if (s.op) {
      s.op = null;
      return this.yank(s, o.start, o.end, o.line ? "line" : "char", cx, { exit: false });
    }
    s.anchor = o.start;
    s.cur = o.end;
    s.want = s.cur.col;
    s.mode = o.line ? "line" : "visual";
    this.apply(s);
  }

  finish(s, res, cx) {
    if (s.op) {
      s.op = null;
      return this.yankMotion(s, res, cx);
    }
    if (res.jump && M.cmp(res.pos, s.cur) !== 0) s.prevJump = { ...s.cur };
    s.cur = res.pos;
    if (res.want !== undefined) s.want = res.want;
    else if (!res.keepWant) s.want = s.cur.col;
    s.hl = res.hl ?? null;
    s.countInfo = res.countInfo ?? "";
    this.apply(s);
  }

  // ---- search & prompt ----------------------------------------------------

  matcher(s, queryObj) {
    const m = M.makeMatcher(queryObj);
    if (m.error) s.msg = `Bad pattern: ${m.error}`;
    return m.error ? null : m;
  }

  searchMotion(s, rel, N) {
    const q = this.search ?? shared(LAST_SEARCH);
    if (!q) { s.msg = "No previous search"; return null; }
    this.search = q;
    const m = this.matcher(s, q);
    if (!m) return null;
    const dir = q.dir * rel;
    let p = s.cur;
    let r = null;
    let wrapped = false;
    for (let i = 0; i < N; i++) {
      const found = M.search(s.buf, p, dir, m);
      if (!found) break;
      r = found;
      wrapped = wrapped || found.wrapped;
      p = found.start;
    }
    if (!r) { s.msg = `Pattern not found: ${q.query}`; return null; }
    if (wrapped) s.msg = dir > 0 ? "Search hit BOTTOM, continuing at TOP" : "Search hit TOP, continuing at BOTTOM";
    s.countInfo = this.matchIndex(s, q, m, r.start);
    return { pos: r.start, kind: "excl", jump: true, hl: s.mode === "normal" && !s.op ? r.end : null, countInfo: s.countInfo };
  }

  wordSearch(s, dir, N) {
    const o = M.wordObject(s.buf, s.cur, false, false);
    const text = o ? M.extract(s.buf, o.start, o.end, "char") : "";
    if (!text || M.charClass([...text][0], false) === 0) { s.msg = "No word under the cursor"; return null; }
    this.setSearch({ query: text, regex: false, word: M.charClass([...text][0], false) === 1, dir });
    const save = s.cur;
    s.cur = o.start;
    const res = this.searchMotion(s, 1, N);
    s.cur = save;
    return res;
  }

  setSearch(q) {
    this.search = q;
    setShared(LAST_SEARCH, q);
  }

  matchIndex(s, q, m, pos) {
    const key = JSON.stringify(q) + ":" + s.buf.total;
    if (s.matchCache?.key !== key) s.matchCache = { key, ...M.allMatches(s.buf, m, 30000) };
    const { list, truncated } = s.matchCache;
    const i = list.findIndex((p) => p.row === pos.row && p.col === pos.col);
    return `[${i >= 0 ? i + 1 : "?"}/${list.length}${truncated ? "+" : ""}]`;
  }

  openPrompt(s, kind) {
    this.prompt = kind;
    this.promptFrom = { ...s.cur };
    this.histPos = -1;
    this.regex = false;
    this.input.set_value("");
    this.input.focus();
  }

  closePrompt(refocus = true) {
    this.prompt = null;
    this.input.blur();
    if (refocus && this.isMyPaneFocused() && this.mySession()) this.handle.focus();
  }

  cancelPrompt({ refocus = true } = {}) {
    const s = this.mySession();
    if (s && this.promptFrom) {
      s.cur = this.promptFrom;
      s.hl = null;
      s.msg = "";
      this.apply(s);
    }
    this.promptFrom = null;
    this.closePrompt(refocus);
  }

  historyStep(dir) {
    const hist = shared(HISTORY) ?? [];
    this.histPos = Math.max(-1, Math.min(hist.length - 1, this.histPos + dir));
    this.input.set_value(this.histPos < 0 ? "" : hist[this.histPos]);
  }

  onInputChange(cx) {
    const s = this.mySession();
    if (!this.prompt || this.prompt === ":" || !s) { cx.notify(); return; }
    s.buf.refresh();
    const q = this.input.value();
    s.msg = "";
    if (!q) {
      s.cur = this.promptFrom;
      s.hl = null;
    } else {
      const m = this.matcher(s, { query: q, regex: this.regex });
      const r = m && M.search(s.buf, this.promptFrom, this.prompt === "/" ? 1 : -1, m, 20000);
      if (r) {
        s.cur = r.start;
        s.hl = s.mode === "normal" ? r.end : null;
      } else {
        s.cur = this.promptFrom;
        s.hl = null;
        if (m) s.msg = "No match";
      }
    }
    this.apply(s);
    cx.notify();
  }

  onInputSubmit(cx) {
    const kind = this.prompt;
    const s = this.mySession();
    const from = this.promptFrom;
    if (!kind || !s) return;
    const value = this.input.value();
    this.closePrompt(true);
    this.submittedAt = Date.now();
    s.buf.refresh();
    s.cur = from;
    s.hl = null;
    s.msg = "";
    if (kind === ":") {
      const text = value.trim();
      const row = text === "$" ? s.buf.total - 1 : parseInt(text, 10) - 1;
      if (Number.isNaN(row)) { s.msg = `Not a line number: ${text}`; this.apply(s); cx.notify(); return; }
      this.finish(s, { pos: M.lineFirst(s.buf, M.clampRow(s.buf, row)), kind: "line", jump: true }, cx);
      cx.notify();
      return;
    }
    const dir = kind === "/" ? 1 : -1;
    if (value) {
      this.setSearch({ query: value, regex: this.regex, word: false, dir });
      const hist = (shared(HISTORY) ?? []).filter((h) => h !== value);
      setShared(HISTORY, [value, ...hist].slice(0, 50));
    } else if (this.search ?? shared(LAST_SEARCH)) {
      this.setSearch({ ...(this.search ?? shared(LAST_SEARCH)), dir });
    }
    const res = this.searchMotion(s, 1, 1);
    if (res) this.finish(s, res, cx);
    else this.apply(s);
    cx.notify();
  }

  // ---- scrolling & copying ------------------------------------------------

  scrollView(s, delta) {
    const { top, len } = this.scrollTo(s, this.viewOf(s).top + delta);
    const bottom = top + len - 1;
    if (s.cur.row < top) s.cur = M.vertical(s.buf, s.cur, top - s.cur.row, s.want);
    else if (s.cur.row > bottom) s.cur = M.vertical(s.buf, s.cur, bottom - s.cur.row, s.want);
    this.apply(s);
  }

  yankMotion(s, res, cx) {
    const b = s.buf;
    if (res.kind === "line") {
      const r0 = Math.min(s.cur.row, res.pos.row);
      const r1 = Math.max(s.cur.row, res.pos.row);
      return this.yank(s, { row: r0, col: 0 }, { row: r1, col: 0 }, "line", cx, { exit: false });
    }
    let [a, z] = M.order(s.cur, res.pos);
    if (res.kind === "excl") {
      if (M.cmp(a, z) === 0) { s.msg = "Nothing to copy"; return; }
      z = M.exclusiveEnd(b, a, z);
    }
    return this.yank(s, a, z, "char", cx, { exit: false });
  }

  yankLines(s, N, cx, exit = false) {
    const end = M.clampRow(s.buf, s.cur.row + N - 1);
    return this.yank(s, { row: s.cur.row, col: 0 }, { row: end, col: 0 }, "line", cx, { exit });
  }

  yankSelection(s, cx, lines = false, exit = false) {
    const [a, z] = M.order(s.anchor, s.cur);
    return this.yank(s, a, z, s.mode === "line" || lines ? "line" : "char", cx, { exit });
  }

  yank(s, a, z, mode, cx, { exit = false } = {}) {
    const text = M.extract(s.buf, a, z, mode);
    if (!text) { s.msg = "Nothing to copy"; return; }
    cx.write_to_clipboard(text);
    const lines = text.split("\n").length;
    const preview = text.length > 60 ? text.slice(0, 57) + "…" : text;
    notify({ title: "Copied", body: lines > 1 ? `${lines} lines` : preview, level: "success", timeout: 1500 });
    if (exit) {
      this.exitMySession(cx, true);
    } else {
      if (s.mode !== "normal") {
        s.mode = "normal";
        s.anchor = null;
      }
      s.hl = null;
      s.msg = lines > 1 ? `Copied ${lines} lines` : "Copied";
      this.apply(s);
    }
  }

  // ---- rendering: pane header (normal / paused / active copy mode) --------

  pendingLabel(s) {
    let out = "";
    if (s.op) out += `${s.op.n || ""}y`;
    const p = s.pending;
    if (p) {
      if (p.t === "g" || p.t === "z") out += (p.cnt || "") + p.t;
      else if (p.t === "find" || p.t === "mark-go") out += p.key;
      else if (p.t === "mark-set") out += "m";
      else if (p.t === "obj") out += p.around ? "a" : "i";
    }
    return out + s.count;
  }

  hint(s) {
    if (this.headerWidth < 500) return "";
    if (this.prompt === ":") return "Enter go · Esc";
    if (this.prompt) return `Enter · ↑↓ · ctrl-r${this.regex ? "(re)" : ""}`;
    if (s.pending?.t === "obj") return 'w W " \' ( [ { l u p';
    if (s.op) return "y{motion} · yy · yi{obj}";
    if (s.mode !== "normal") return "y keep · Enter quit · o";
    return "v V · y keep · Enter quit · / ? · q";
  }

  actionButton(t, id, iconName, command, args) {
    return div()
      .id(id)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(`mods/pane/${iconName}.svg`).size(14));
  }

  renderActiveCopyHeader(s, t) {
    const label = s.op ? "YANK" : s.mode === "visual" ? "VISUAL" : s.mode === "line" ? "V-LINE" : "COPY";
    const color = modeColor(s) ?? COLORS.cursor[settings()?.dark === false ? 1 : 0];
    const holdingKeys = checking() || Boolean(this.prompt) || (this.handle?.is_focused?.() ?? true);
    const hintText = this.hint(s);

    const chip = h_flex()
      .id(`cm-chip-${this.paneId}`)
      .flex_none()
      .px(7)
      .h(20)
      .items_center()
      .rounded(5)
      .bg(color)
      .text_color(t.foreground)
      .text_size(11)
      .font_semibold()
      .cursor_pointer()
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.handle.focus();
        if (s.ready) this.apply(s);
        cx.notify();
      })
      .child(label);

    let middle;
    if (this.prompt) {
      const prefix = this.prompt === ":" ? ":" : `${this.regex ? "re" : ""}${this.prompt}`;
      middle = h_flex().flex_1().min_w(0).gap(6).items_center()
        .child(div().flex_none().text_color(t.accent).font_semibold().child(prefix))
        .child(Input.new(this.input).flex_1().h(22).px(6).rounded(5).border_1().border_color(t.accent)
          .bg(t.background).text_size(12).text_color(t.foreground))
        .when(Boolean(s.msg), (el) => el.child(div().flex_none().text_color(t.blocked).text_size(11).child(s.msg)));
    } else {
      const pos = s.ready ? M.formatPos(s.cur, s.anchor, s.mode, s.buf.total) : "…";
      const q = this.search ?? shared(LAST_SEARCH);
      const search = q && s.countInfo ? `${q.dir > 0 ? "/" : "?"}${q.query} ${s.countInfo}` : "";
      const pend = this.pendingLabel(s);
      const cue = !holdingKeys ? "click header to resume" : "";
      const text = s.msg || pend || cue || search;
      const textColor = s.msg ? (s.msg.startsWith("Copied") ? t.done : t.blocked)
        : pend ? t.accent
        : !holdingKeys ? t.working
        : t.muted;
      middle = h_flex().flex_1().min_w(0).gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(textColor).child(text))
        .child(div().flex_none().text_size(11.5).font_medium().text_color(t.foreground).child(pos));
    }

    const closeBtn = div()
      .id(`cm-exit-${this.paneId}`)
      .flex_none()
      .w(20)
      .h(20)
      .flex()
      .items_center()
      .justify_center()
      .rounded(4)
      .text_size(12)
      .text_color(t.dim)
      .cursor_pointer()
      .tooltip("Exit copy mode (q)")
      .hover((el) => el.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.exitMySession(cx, true);
      })
      .child("×");

    return h_flex()
      .id(`pane-head-${this.paneId}`)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKey(e, cx))
      .on_size_change((size) => { this.headerWidth = size.width; })
      .size_full()
      .px(10)
      .gap(7)
      .items_center()
      .bg(t.surface)
      .border_b(1)
      .border_color(holdingKeys ? color : t.border)
      .text_size(12)
      .on_click((_e, cx) => {
        this.handle.focus();
        if (s.ready) this.apply(s);
        cx.notify();
      })
      .child(chip)
      .child(middle)
      .when(Boolean(hintText), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(hintText)))
      .child(closeBtn);
  }

  renderNormalHeader(p, all, pausedSession) {
    const base = theme();
    const background = p.program_background;
    const t = background ? programInk(base, background) : base;
    const title = p.title && p.title !== p.terminal && !/^t\d+$/.test(p.title) ? p.title : null;
    const name = p.name || ((p.program?.agent || p.program?.shell) && p.program.name) || title || p.program?.name || "terminal";
    const pic = icon(p.program, 14, p.focused ? t.foreground : t.dim);
    const st = p.status;
    const amber = COLORS.cursor[settings()?.dark === false ? 1 : 0];

    const pausedPill = pausedSession
      ? h_flex()
        .id(`cm-paused-${this.paneId}`)
        .flex_none()
        .h(20)
        .pl(6)
        .pr(3)
        .gap(4)
        .items_center()
        .rounded(5)
        .bg(alpha(amber, "38"))
        .border_1()
        .border_color(alpha(amber, "90"))
        .child(
          h_flex()
            .id(`cm-resume-${this.paneId}`)
            .gap(4)
            .items_center()
            .cursor_pointer()
            .tooltip("Return to copy mode on this pane")
            .on_click((_e, cx) => {
              cx.stop_propagation();
              run("pane.focus", { pane: this.paneId });
            })
            .child(div().w(6).h(6).rounded(3).bg(amber))
            .child(div().text_size(10.5).font_semibold().text_color(t.foreground).child(
              pausedSession.ready ? `COPY · L${pausedSession.cur.row + 1}` : "COPY",
            )),
        )
        .child(
          div()
            .id(`cm-paused-x-${this.paneId}`)
            .w(15)
            .h(15)
            .flex()
            .items_center()
            .justify_center()
            .rounded(3)
            .text_size(10.5)
            .text_color(t.muted)
            .cursor_pointer()
            .tooltip("Exit copy mode on this pane")
            .hover((el) => el.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => {
              cx.stop_propagation();
              signalPane(this.paneId, { t: "exit", refocus: false });
            })
            .child("×"),
        )
      : null;

    return h_flex()
      .id(`pane-head-${this.paneId}`)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKey(e, cx))
      .on_size_change((size) => { this.headerWidth = size.width; })
      .size_full()
      .px(14)
      .gap(8)
      .items_center()
      .when(!background, (el) => el.bg(t.background))
      .text_size(12.5)
      .on_hover((hovered, cx) => { this.hovered = hovered; cx.notify(); })
      .on_click(() => run("pane.focus", { pane: this.paneId }))
      .when(Boolean(pic), (el) => el.child(div().flex_none().opacity(p.focused || background ? 1 : 0.6).child(pic)))
      .child(div().flex_none().truncate().max_w(260).font_medium().text_color(p.focused ? t.foreground : t.muted).child(name))
      .when(Boolean(pausedPill), (el) => el.child(pausedPill))
      .when(p.zoomed, (el) => el.child(
        h_flex().id(`ph-zoomed-${this.paneId}`).flex_none().h(20).px(7).gap(5).items_center().rounded(6)
          .bg(alpha(t.accent, "24")).text_size(11).font_medium().text_color(t.accent).cursor_pointer()
          .hover((s) => s.bg(alpha(t.accent, "38"))).tooltip("Show all panes")
          .on_click((_e, cx) => { cx.stop_propagation(); run("pane.zoom", { pane: this.paneId }); })
          .child(svg("mods/pane/unzoom.svg").size(12))
          .child(`Zoomed · ${all.filter((o) => o.tab === p.tab).length} panes`),
      ))
      .child(div().flex_1().truncate().text_color(t.dim).child(p.branch ? `${folder(p.cwd)} · ${p.branch}` : folder(p.cwd)))
      .when(st === "working", (el) => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
      .when(st === "blocked", (el) => el.child(div().flex_none().px(6).h(18).flex().items_center().rounded(5).bg(alpha(t.blocked, "26")).text_size(10.5).font_semibold().text_color(t.blocked).child("Needs you")))
      .when(st === "done", (el) => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      .when(this.hovered, (el) => el
        .child(this.actionButton(t, `ph-r-${this.paneId}`, "split-right", "pane.split", { direction: "right", pane: this.paneId }))
        .child(this.actionButton(t, `ph-d-${this.paneId}`, "split-down", "pane.split", { direction: "down", pane: this.paneId }))
        .child(this.actionButton(t, `ph-z-${this.paneId}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane: this.paneId }))
        .child(this.actionButton(t, `ph-x-${this.paneId}`, "close", "pane.close", { pane: this.paneId })));
  }

  render() {
    if (this.role === "trigger") return div();

    const pProp = props() ?? {};
    if (pProp.pane) this.paneId = pProp.pane;
    if (pProp.terminal) this.termId = pProp.terminal;

    const all = panes();
    const p = all.find((x) => x.pane === this.paneId);
    const s = this.mySession();
    const nowFocused = checking() ? true : this.isMyPaneFocused();

    if (!checking() && nowFocused !== this.wasFocused) {
      this.wasFocused = nowFocused;
      if (s) {
        signalPane(this.paneId, { t: nowFocused ? "focus-in" : "focus-out" });
      }
    }

    if (s && nowFocused) {
      return this.renderActiveCopyHeader(s, theme());
    }
    if (!p) return div();
    return this.renderNormalHeader(p, all, s);
  }
}
