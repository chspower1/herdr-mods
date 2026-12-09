// node main.test.mjs — drives multi-pane header copy mode + gutter overlay with fake herdr/gpui.
// Nothing here touches the running Herdr window.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const dataUrl = (code) => "data:text/javascript;base64," + Buffer.from(code).toString("base64");
const here = (f) => readFileSync(new URL(f, import.meta.url), "utf8");

// ---- fake host ----
globalThis.__host = null;
const kit = dataUrl(`
  const el = () => new Proxy(function () {}, { get: (t, k) => (k === "then" ? undefined : () => el()), apply: () => el() });
  export class View {}
  export const div = () => el();
  export const svg = () => el();
  export const image = () => el();
`);
const base = dataUrl(`
  const el = () => new Proxy(function () {}, { get: (t, k) => (k === "then" ? undefined : () => el()), apply: () => el() });
  export const h_flex = () => el();
  export const v_flex = () => el();
  export const Input = { new: () => el() };
  export const InputState = { new: () => {
    const s = { v: "", handlers: {}, focused: false,
      value() { return s.v; }, set_value(v) { s.v = v; },
      on(ev, f) { s.handlers[ev] = f; return true; },
      focus() { s.focused = true; }, blur() { s.focused = false; }, release() { return true; } };
    globalThis.__host.lastInput = s;
    return s;
  } };
`);
const herdr = dataUrl(`
  const h = () => globalThis.__host;
  export const run = (name, args) => h().run(name, args ?? {});
  export const props = () => h().currentProps;
  export const openOverlay = (spec) => h().openOverlay(spec);
  export const closeOverlay = (id) => h().closeOverlay(id);
  export const theme = () => new Proxy({}, { get: () => "#888888" });
  export const focused = () => {
    const t = h().focusedTerm;
    if (!t) return null;
    const tr = h().terms[t];
    return { pane: tr?.pane ?? null, terminal: t, selection: tr?.selection ?? null };
  };
  export const terminals = () => Object.entries(h().terms).map(([address, tr]) => ({ address, selection: tr.selection }));
  export const panes = () => Object.entries(h().terms).map(([terminal, tr]) => ({
    pane: tr.pane,
    terminal,
    tab: tr.tab,
    title: tr.title ?? terminal,
    name: tr.name ?? null,
    cwd: "/home/u",
    branch: "main",
    status: null,
    program: { name: tr.program ?? "zsh", shell: true, agent: false },
    focused: h().focusedTerm === terminal,
    zoomed: false,
    scroll: h().scrollOf(terminal),
    program_background: null,
  }));
  export const spaces = () => h().spaces;
  export const layout = () => ({ id: "root", children: [{ id: "sidebar", size: { px: 268 } }, { id: "tabs", size: { px: 46 } }, { id: "main", content: { pane: { gap: 1, header: { height: 32 } } } }] });
  export const terminalRows = (t, from, count) => h().rowsOf(t, from, count);
  export const notify = (n) => { h().notes.push(n); return "n"; };
  export const checking = () => false;
  export const shared = (k) => h().shared[k];
  export const setShared = (k, v) => { h().shared[k] = v; return null; };
  export const settings = () => ({ dark: true, zoom: 1, font_size: 15, terminal_line_height: 1, terminal_padding: [6, 18], font: "JetBrains Mono" });
  export const appHome = () => "/app";
  export const home = () => "/home/u";
  export const readTextFile = async (p) => { await null; return h().files[p] ?? null; };
  export const writeTextFile = async (p, text, expected) => {
    await null;
    if ((h().files[p] ?? null) !== expected) throw new Error("stale snapshot");
    h().files[p] = text; h().writes.push(text); return null;
  };
  export const nextCommand = () => h().nextCommand();
  export const window = () => ({ visible: true });
`);

const src = here("./main.js")
  .replace('from "gpui-kit"', `from "${kit}"`)
  .replace('from "gpui-base"', `from "${base}"`)
  .replace('from "herdr"', `from "${herdr}"`)
  .replace('from "./motion.js"', `from "${dataUrl(here("./motion.js"))}"`);
const CopyMode = (await import(dataUrl(src))).default;

const WIDTH = 30;
const isWide = (ch) => /[가-힣一-鿿]/u.test(ch);
function rowsOf(lines) {
  return lines.map((text) => {
    const cells = [];
    let col = 0;
    for (const ch of text) { cells.push({ text: ch === " " ? "" : ch, wide: isWide(ch) }); col += isWide(ch) ? 2 : 1; }
    while (col < WIDTH) { cells.push({ text: "", wide: false }); col++; }
    return { cells, wrapped: false };
  });
}

const ORIGINAL_SETTINGS = '{\n  "zoom": 1.0,\n  "minimum_contrast": 1.0\n}\n';

function makeTerm(lines, { pane = "p1", tab = "tab1", cursor, len = 5, fromBottom = 0, program = "zsh" } = {}) {
  const data = rowsOf(lines);
  const total = data.length;
  return { pane, tab, program, data, total, len, cursor, selection: null, top: Math.max(0, total - len - fromBottom) };
}

let lastEnv = null;

async function setupEnv(termSpecs, { shared = {}, settingsText = ORIGINAL_SETTINGS } = {}) {
  if (lastEnv) {
    globalThis.__host = lastEnv.host;
    await lastEnv.teardown();
  }

  const terms = Object.fromEntries(Object.entries(termSpecs).map(([k, v]) => [k, makeTerm(v.lines, v)]));
  const firstTerm = Object.keys(terms)[0];
  let ovSeq = 0;
  const cmdWaiters = [];

  const host = {
    calls: [], notes: [], shared, files: { "/app/settings.json": settingsText }, writes: [],
    focusedTerm: firstTerm,
    currentProps: null,
    terms,
    spaces: [{ id: "sp1", active: true, tabs: [{ id: "tab1", active: true }] }],
    overlays: new Map(), // id -> { spec, view }
    openedLog: [],
    closedLog: [],
    lastInput: null,
    lastStopped: false,
    clip: null,
    views: new Map(), // pane -> { view, cx, handle, input }

    scrollOf(t) {
      const tr = host.terms[t];
      if (!tr) return null;
      return { total: tr.total, offset: tr.top, len: tr.len, from_bottom: tr.total - tr.len - tr.top };
    },
    rowsOf(t, from, count) {
      const tr = host.terms[t];
      if (!tr) return null;
      return { total: tr.total, rows: tr.data.slice(from, from + count) };
    },
    nextCommand() {
      return new Promise((resolve) => cmdWaiters.push(resolve));
    },
    dispatchModCommand(cmd) {
      const ws = cmdWaiters.splice(0);
      ws.forEach((r) => r(cmd));
    },
    openOverlay(spec) {
      const id = `ov-${++ovSeq}`;
      host.openedLog.push({ id, spec });
      const prevProps = host.currentProps;
      host.currentProps = { ...spec.props, overlay: id };
      const view = new CopyMode();
      const cx = makeCx();
      view.init({}, cx);
      host.overlays.set(id, { spec, view, cx });
      host.currentProps = prevProps;
      return id;
    },
    closeOverlay(id) {
      host.closedLog.push(id);
      const ov = host.overlays.get(id);
      if (ov) {
        host.overlays.delete(id);
        ov.view.close(ov.cx);
      }
      return null;
    },
    run(name, args) {
      host.calls.push([name, args]);
      if (name === "copy-mode.toggle") {
        host.dispatchModCommand("toggle");
        return null;
      }
      const t = args.terminal ?? host.focusedTerm;
      const tr = host.terms[t];
      if (name === "terminal.select" && tr) {
        const at = args.at ?? tr.cursor ?? { row: tr.total - 1, col: 0 };
        tr.selection = { start: at, end: args.to ?? at };
      } else if (name === "terminal.clear_selection" && tr) {
        tr.selection = null;
      } else if (name === "terminal.scroll" && tr) {
        if (args.to === "bottom") tr.top = Math.max(0, tr.total - tr.len);
        else if (args.lines) tr.top = Math.max(0, Math.min(tr.total - tr.len, tr.top + args.lines));
      } else if (name === "pane.focus") {
        const entry = args.pane
          ? Object.entries(host.terms).find(([, v]) => v.pane === args.pane)
          : Object.entries(host.terms).find(([k]) => k === args.terminal);
        if (entry) {
          host.focusedTerm = entry[0];
          for (const rec of host.views.values()) rec.handle.focused = false;
        }
      }
      return null;
    },
  };

  function makeCx() {
    const handle = {
      focused: false,
      focusCount: 0,
      focus() {
        for (const rec of host.views.values()) rec.handle.focused = false;
        handle.focused = true;
        handle.focusCount++;
      },
      blur() { handle.focused = false; },
      is_focused() { return handle.focused; },
    };
    const cx = {
      _handle: handle,
      focus_handle: () => handle,
      spawn(fn) { Promise.resolve().then(() => fn(cx)); },
      sleep: async () => { await Promise.resolve(); await Promise.resolve(); },
      notify() {},
      stop_propagation() { host.lastStopped = true; },
      write_to_clipboard: (t) => { host.clip = t; },
    };
    return cx;
  }

  globalThis.__host = host;

  // Mount one CopyMode pane-header view per pane.
  for (const [term, tr] of Object.entries(terms)) {
    host.currentProps = { pane: tr.pane, terminal: term };
    const view = new CopyMode();
    const cx = makeCx();
    view.init({}, cx);
    host.views.set(tr.pane, { view, cx, handle: cx._handle, input: host.lastInput, term });
  }
  host.currentProps = null;

  const tick = async (n = 12) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
  const renderAll = () => {
    for (const [pane, rec] of host.views.entries()) {
      host.currentProps = { pane, terminal: rec.term };
      rec.view.render();
    }
    for (const [id, ov] of host.overlays.entries()) {
      host.currentProps = { ...ov.spec.props, overlay: id };
      ov.view.render();
    }
    host.currentProps = null;
  };

  const toggle = async () => {
    host.dispatchModCommand("toggle");
    await tick();
    renderAll();
    await tick();
  };

  const focusPane = async (term) => {
    host.focusedTerm = term;
    for (const rec of host.views.values()) rec.handle.focused = false;
    renderAll();
    await tick();
    renderAll();
    await tick();
  };

  const SHIFT = { "$": "4", "^": "6", "%": "5", "*": "8", "#": "3", "{": "[", "}": "]", "?": "/", ":": ";", '"': "'", "(": "9", ")": "0", "<": ",", ">": "." };
  const press1 = (pane, k) => {
    const rec = host.views.get(pane);
    host.currentProps = { pane, terminal: rec.term };
    host.lastStopped = false;
    let e;
    if (k === "ctrl-shift-[") e = { key: "[", keystroke: "ctrl-shift-[", key_char: "{", modifiers: { control: true, shift: true } };
    else if (k === "ctrl-{") e = { key: "{", keystroke: "ctrl-{", key_char: "{", modifiers: { control: true, shift: true } };
    else if (k.startsWith("alt-")) e = { key: k.slice(4), keystroke: k, modifiers: { alt: true } };
    else if (k.startsWith("ctrl-")) e = { key: k.slice(5), keystroke: k, modifiers: { control: true } };
    else if (["escape", "enter", "tab", "up", "down", "left", "right", "pageup", "pagedown", "backspace"].includes(k)) e = { key: k, keystroke: k, modifiers: {} };
    else if (k === " ") e = { key: "space", keystroke: "space", key_char: " ", modifiers: {} };
    else if (SHIFT[k]) e = { key: SHIFT[k], keystroke: "shift-" + SHIFT[k], key_char: k, modifiers: { shift: true } };
    else if (/^[A-Z]$/.test(k)) e = { key: k.toLowerCase(), keystroke: "shift-" + k.toLowerCase(), key_char: k, modifiers: { shift: true } };
    else e = { key: k, keystroke: k, key_char: k, modifiers: {} };
    rec.view.onKey(e, rec.cx);
    host.currentProps = null;
  };

  const keys = async (seq, pane = host.terms[host.focusedTerm].pane) => {
    (Array.isArray(seq) ? seq : [...seq]).forEach((k) => press1(pane, k));
    await tick();
  };

  const type = (text, pane = host.terms[host.focusedTerm].pane) => {
    const rec = host.views.get(pane);
    rec.input.set_value(text);
    rec.input.handlers.change({}, rec.cx);
  };
  const submit = async (pane = host.terms[host.focusedTerm].pane) => {
    const rec = host.views.get(pane);
    rec.input.handlers.submit({}, rec.cx);
    rec.input.focused = false;
    await tick();
  };

  const selColor = () => JSON.parse(host.files["/app/settings.json"]).colors?.selection;
  const sess = (pane = "p1") => host.views.get(pane).view.mySession();
  const teardown = async () => {
    for (const rec of host.views.values()) {
      if (rec.view.mySession()) rec.view.exitMySession(rec.cx, false);
    }
    for (const rec of host.views.values()) await rec.view.close(rec.cx);
    await tick(20);
  };

  const env = { host, toggle, focusPane, keys, type, submit, tick, renderAll, selColor, sess, teardown };
  lastEnv = env;
  return env;
}

let passed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

const LOG1 = [
  "$ npm run build",
  'error: missing "config.json"',
  "  at load(src/a.js:10)",
  "warning: slow step",
  "see https://example.com/x.",
  "error: again here",
  "done in 3s",
  "$ ",
];

const LOG2 = [
  "pane2 line 0",
  "pane2 alpha beta",
  "pane2 gamma delta",
  "pane2 end",
];

test("opens copy mode in pane 1 header without opening extra overlays and paints amber", async () => {
  const e = await setupEnv({ t1: { lines: LOG1, pane: "p1", cursor: { row: 7, col: 0 } } });
  await e.toggle();
  assert.ok(e.sess("p1")?.ready);
  assert.deepEqual(e.sess("p1").cur, { row: 7, col: 0 });
  assert.equal(e.host.views.get("p1").handle.focused, true);
  assert.equal(e.host.overlays.size, 0);
  assert.equal(e.selColor(), "#7a5410");
});

test("multi-pane: pane 1 stays in copy mode while working in pane 2, and pane 2 can open its own copy mode", async () => {
  const e = await setupEnv({
    t1: { lines: LOG1, pane: "p1", cursor: { row: 6, col: 0 } },
    t2: { lines: LOG2, pane: "p2", cursor: { row: 3, col: 0 } },
  });

  // Start copy mode on pane 1 and enter visual selection
  await e.toggle();
  await e.keys("3kv$");
  assert.equal(e.sess("p1").cur.row, 3);
  assert.equal(e.sess("p1").mode, "visual");
  assert.equal(e.selColor(), "#2b5ea8");

  // Move to pane 2 (normal work) -> pane 1 stays intact, color restores!
  await e.focusPane("t2");
  assert.ok(e.sess("p1")?.ready);
  assert.notEqual(e.host.terms.t1.selection, null);
  assert.equal(e.host.views.get("p1").handle.focused, false);
  assert.equal(e.host.views.get("p2").handle.focused, false);
  assert.equal(e.host.files["/app/settings.json"], ORIGINAL_SETTINGS);

  // Open independent copy mode on pane 2!
  await e.toggle();
  assert.ok(e.sess("p2")?.ready);
  assert.equal(e.sess("p2").cur.row, 3);
  assert.equal(e.host.views.get("p2").handle.focused, true);

  // Yank inside pane 2 -> stays in pane 2 copy mode; pane 1 still untouched
  await e.keys("2kyiw");
  assert.equal(e.host.clip, "pane2");
  assert.equal(e.sess("p2").cur.row, 1);
  assert.equal(e.sess("p1").cur.row, 3);

  // Switch back to pane 1 -> auto-resumes pane 1 copy mode, restores blue visual color!
  e.host.terms.t1.selection = null;
  await e.focusPane("t1");
  assert.equal(e.host.views.get("p1").handle.focused, true);
  assert.notEqual(e.host.terms.t1.selection, null);
  assert.equal(e.selColor(), "#2b5ea8");

  // Exit pane 1 with ctrl-shift-[ -> pane 1 cleaned up, pane 2 STILL in copy mode!
  await e.keys(["ctrl-shift-["]);
  assert.equal(e.sess("p1"), null);
  assert.ok(e.sess("p2")?.ready);
  assert.equal(e.host.files["/app/settings.json"], ORIGINAL_SETTINGS);

  // Switch to pane 2 -> pane 2 copy mode STILL works!
  await e.focusPane("t2");
  assert.equal(e.host.views.get("p2").handle.focused, true);
});

test("y family keeps copy mode open; Enter copies and exits only this pane", async () => {
  const e = await setupEnv({ t1: { lines: LOG1, pane: "p1", cursor: { row: 1, col: 0 } } });
  await e.toggle();
  await e.keys("yiw");
  assert.equal(e.host.clip, "error");
  assert.ok(e.sess("p1")); // stays open!

  await e.keys('yi"');
  assert.equal(e.host.clip, "config.json");
  assert.ok(e.sess("p1"));

  await e.keys("v$y");
  assert.equal(e.sess("p1").mode, "normal");
  assert.ok(e.sess("p1"));

  await e.keys(["enter"]);
  assert.equal(e.host.clip, 'error: missing "config.json"');
  assert.equal(e.sess("p1"), null);
  assert.equal(e.host.overlays.size, 0);
  assert.equal(e.host.files["/app/settings.json"], ORIGINAL_SETTINGS);
});

test("Tab never drops focus and alt/ctrl-1/ctrl-tab pass through", async () => {
  const e = await setupEnv({ t1: { lines: LOG1, pane: "p1", cursor: { row: 4, col: 0 } } });
  await e.toggle();

  // Tab is swallowed & keeps focus on copy mode
  await e.keys(["tab"]);
  assert.equal(e.host.lastStopped, true);
  assert.equal(e.host.views.get("p1").handle.focused, true);

  // Herdr pane/tab navigation passes through unobstructed
  await e.keys(["alt-l"]);
  assert.equal(e.host.lastStopped, false);
  await e.keys(["ctrl-1"]);
  assert.equal(e.host.lastStopped, false);
  await e.keys(["ctrl-tab"]);
  assert.equal(e.host.lastStopped, false);
});

test("search prompt, Escape step-back, and Korean text object work inside pane header", async () => {
  const e = await setupEnv({ t1: { lines: ["한글 단어 test", "warning: one", "warning: two"], pane: "p1", cursor: { row: 0, col: 0 } } });
  await e.toggle();
  await e.keys("wyiw");
  assert.equal(e.host.clip, "단어");

  await e.keys("/");
  e.type("warning");
  await e.submit();
  assert.equal(e.sess("p1").cur.row, 1);
  assert.equal(e.sess("p1").countInfo, "[1/2]");

  await e.keys(["escape"]); // clears hl
  assert.ok(e.sess("p1"));
  await e.keys(["escape"]); // exits copy mode
  assert.equal(e.sess("p1"), null);
});

for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
  } catch (err) {
    console.error("FAIL", name);
    throw err;
  }
}
if (lastEnv) {
  globalThis.__host = lastEnv.host;
  await lastEnv.teardown();
}
console.log(`ok: ${passed} tests`);
