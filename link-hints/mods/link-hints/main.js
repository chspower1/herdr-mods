// Open URLs from all visible terminals in the active tab by number key (1-9) or arrow keys + Enter.
// Bound to ctrl-shift-h in keys.json ("global" section).

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  props, closeOverlay, theme, focused, spaces, panes, terminalRows,
  notify, checking, exec, window, settings,
} from "herdr";

const ROW_HEIGHT = 36;
const LIST_MAX_HEIGHT = 360;
const CHUNK = 128;
const EMPTY_ROW = { cells: [], wrapped: false };
const URL_RE = /(?:https?|ftp|file):\/\/[^\s<>"'`]+|www\.[^\s<>"'`]+/gu;

class RowBuffer {
  constructor(read) {
    this.read = read;
    this.cache = new Map();
    this.total = 0;
  }

  init() {
    const res = this.read(0, 1);
    if (!res) return false;
    this.total = res.total;
    return true;
  }

  row(r) {
    if (r < 0 || r >= this.total) return EMPTY_ROW;
    const hit = this.cache.get(r);
    if (hit) return hit;
    const base = r - (r % CHUNK);
    const res = this.read(base, Math.min(CHUNK, this.total - base));
    if (!res) return EMPTY_ROW;
    res.rows.forEach((row, i) => {
      this.cache.set(base + i, {
        cells: row.cells ?? [],
        wrapped: !!row.wrapped,
      });
    });
    return this.cache.get(r) ?? EMPTY_ROW;
  }
}

function trimUrl(u) {
  for (;;) {
    if (!u) return u;
    const last = u[u.length - 1];
    if (/[.,;:!?'"}>]/.test(last)) {
      u = u.slice(0, -1);
      continue;
    }
    if (last === ")" && (u.match(/\(/g) || []).length < (u.match(/\)/g) || []).length) {
      u = u.slice(0, -1);
      continue;
    }
    if (last === "]" && (u.match(/\[/g) || []).length < (u.match(/\]/g) || []).length) {
      u = u.slice(0, -1);
      continue;
    }
    return u;
  }
}

function lineStartRow(buf, row) {
  let r = row;
  let guard = 0;
  while (r > 0 && buf.row(r - 1).wrapped && guard++ < 1000) r--;
  return r;
}

function logicalLine(buf, startRow) {
  let text = "";
  let r = startRow;
  let guard = 0;
  for (;;) {
    const { cells, wrapped } = buf.row(r);
    for (const c of cells) text += c.text || " ";
    if (!wrapped || r + 1 >= buf.total || guard++ >= 1000) break;
    r++;
  }
  return { text, startRow, endRow: r };
}

function scanRange(buf, start, end) {
  const found = [];
  let row = lineStartRow(buf, start);
  while (row < end && row < buf.total) {
    const line = logicalLine(buf, row);
    URL_RE.lastIndex = 0;
    let m;
    while ((m = URL_RE.exec(line.text))) {
      const display = trimUrl(m[0]);
      if (!display) continue;
      const url = /^www\./i.test(display) ? `https://${display}` : display;
      found.push({ url, display, row: line.endRow });
    }
    row = line.endRow + 1;
  }
  return found;
}

function dedupeNewestFirst(items) {
  const seen = new Set();
  const out = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    out.push(item);
  }
  return out;
}

function visibleRange(buf, scroll) {
  const visStart = scroll && scroll.len > 0
    ? Math.max(0, Math.min(scroll.offset, buf.total - 1))
    : Math.max(0, buf.total - 128);
  const visEnd = scroll && scroll.len > 0
    ? Math.min(buf.total, visStart + scroll.len)
    : buf.total;
  return { visStart, visEnd };
}

function extractUrlsFromPanes(sources, scrollbackLimit = 200) {
  const prepared = [];
  const seen = new Set();
  const visible = [];

  for (const src of sources) {
    const buf = new RowBuffer(src.read);
    if (!buf.init() || buf.total === 0) continue;
    const { visStart, visEnd } = visibleRange(buf, src.scroll ?? null);
    prepared.push({ buf, visStart, label: src.label ?? "" });

    for (const item of dedupeNewestFirst(scanRange(buf, visStart, visEnd))) {
      if (seen.has(item.url)) continue;
      seen.add(item.url);
      visible.push({ ...item, paneLabel: src.label ?? "" });
    }
  }

  if (visible.length > 0) return { urls: visible, fromScrollback: false };

  const back = [];
  for (const entry of prepared) {
    if (entry.visStart === 0) continue;
    const backStart = Math.max(0, entry.visStart - scrollbackLimit);
    for (const item of dedupeNewestFirst(scanRange(entry.buf, backStart, entry.visStart))) {
      if (seen.has(item.url)) continue;
      seen.add(item.url);
      back.push({ ...item, paneLabel: entry.label });
    }
  }

  return { urls: back, fromScrollback: back.length > 0 };
}

function collectTabTerminals() {
  const f = focused();
  const activeTabId = f?.tab ?? spaces().find((s) => s.active)?.tabs.find((t) => t.active)?.id ?? null;
  const tabPanes = activeTabId ? panes().filter((p) => p.tab === activeTabId && p.terminal) : [];
  const zoomed = tabPanes.filter((p) => p.zoomed);
  const visiblePanes = zoomed.length > 0 ? zoomed : tabPanes;

  // Focused pane first so its links take top priority (1, 2, ...).
  const ordered = [...visiblePanes].sort((a, b) => Number(b.focused) - Number(a.focused));
  const sources = [];
  const seenTerms = new Set();

  for (const p of ordered) {
    const term = f?.pane === p.pane && f?.shown ? f.shown : p.terminal;
    if (!term || seenTerms.has(term)) continue;
    seenTerms.add(term);
    const label = p.name || p.program?.name || p.title || "";
    sources.push({
      term,
      label,
      scroll: p.scroll ?? null,
      read: (from, count) => terminalRows(term, from, count),
    });
  }

  // Include focused peek / layout terminal block if it isn't one of the tab panes.
  if (f?.terminal && !seenTerms.has(f.terminal)) {
    sources.unshift({
      term: f.terminal,
      label: "",
      scroll: null,
      read: (from, count) => terminalRows(f.terminal, from, count),
    });
  }

  return sources;
}

export default class LinkHints extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.items = [];
    this.fromScrollback = false;
    this.multiPane = false;
    this.at = 0;
    this.scroll = 0;
    this.listHeight = LIST_MAX_HEIGHT;

    if (checking()) {
      this.items = [
        { url: "https://example.com", display: "https://example.com", row: 0, paneLabel: "" },
      ];
      return;
    }

    const sources = collectTabTerminals();
    if (sources.length === 0) {
      notify({ title: "Link Hints", body: "현재 탭에 열려 있는 터미널이 없습니다.", level: "warning", timeout: 2000 });
      this.closeLater(cx);
      return;
    }

    this.multiPane = sources.length > 1;
    const { urls, fromScrollback } = extractUrlsFromPanes(sources);

    if (urls.length === 0) {
      notify({ title: "Link Hints", body: "현재 탭에 열 수 있는 링크가 없습니다.", level: "info", timeout: 2000 });
      this.closeLater(cx);
      return;
    }

    this.items = urls;
    this.fromScrollback = fromScrollback;
    this.handle.focus();
    cx.timer.after(50, () => this.handle.focus());
    cx.timer.after(200, () => this.handle.focus());
  }

  closeLater(cx) {
    cx.timer.after(0, () => this.close());
  }

  close() {
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  openItem(item, cx) {
    if (!item) return;
    const url = item.url;
    this.close();
    if (/^https?:\/\//i.test(url)) {
      try {
        cx.open_url(url);
        return;
      } catch {}
    }
    const opener = window()?.platform === "macos" ? "open" : "xdg-open";
    exec(opener, [url]).catch(() => {
      notify({ title: "Link Hints", body: `링크를 열 수 없습니다: ${url}`, level: "error", timeout: 2500 });
    });
  }

  copyItem(item, cx) {
    if (!item) return;
    cx.write_to_clipboard(item.url);
    notify({ title: "Link Hints", body: `복사됨: ${item.display}`, level: "success", timeout: 1800 });
    this.close();
  }

  render() {
    const t = theme();
    const items = this.items;
    if (items.length > 0) {
      this.at = Math.max(0, Math.min(this.at, items.length - 1));
    }

    const total = items.length * ROW_HEIGHT;
    const height = Math.min(LIST_MAX_HEIGHT, Math.max(ROW_HEIGHT, this.listHeight ?? LIST_MAX_HEIGHT), total || ROW_HEIGHT);
    const fixed = total > height;
    const maxScroll = Math.max(0, total - height);
    this.scroll = Math.max(0, Math.min(this.scroll, maxScroll));

    const selTop = this.at * ROW_HEIGHT;
    if (selTop < this.scroll) this.scroll = selTop;
    if (selTop + ROW_HEIGHT > this.scroll + height) this.scroll = selTop + ROW_HEIGHT - height;

    const visible = (i) => !fixed || ((i + 1) * ROW_HEIGHT > this.scroll && i * ROW_HEIGHT < this.scroll + height);
    const place = (el, i) =>
      fixed
        ? el.absolute().left(0).right(0).top(i * ROW_HEIGHT - this.scroll).bottom(height - ((i + 1) * ROW_HEIGHT - this.scroll))
        : el;

    const row = (item, i) => {
      const on = i === this.at;
      const num = i < 9 ? String(i + 1) : "·";
      return h_flex()
        .id(`lh-${i}`)
        .px(8)
        .h(ROW_HEIGHT)
        .rounded(7)
        .gap(10)
        .items_center()
        .cursor_pointer()
        .when(on, (el) => el.bg(t.hover))
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.openItem(item, cx))
        .child(
          h_flex()
            .w(22)
            .h(22)
            .flex_none()
            .rounded(5)
            .items_center()
            .justify_center()
            .text_size(11.5)
            .font_semibold()
            .bg(i < 9 ? (on ? t.accent : t.surface) : t.popover)
            .border_1()
            .border_color(i < 9 ? (on ? t.accent : t.border) : t.border)
            .text_color(i < 9 ? (on ? t.accent_foreground : t.foreground) : t.dim)
            .child(num),
        )
        .child(
          div()
            .flex_1()
            .min_w(0)
            .truncate()
            .text_size(13)
            .text_color(on ? t.foreground : t.muted)
            .when(on, (el) => el.font_medium())
            .child(item.display),
        )
        .when(this.multiPane && item.paneLabel, (el) =>
          el.child(div().flex_none().text_size(11).text_color(t.dim).child(item.paneLabel)),
        );
    };

    return v_flex()
      .id("link-hints")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(16)
      .gap(10)
      .bg(t.popover)
      .text_size(13)
      .on_key_down((e, cx) => {
        const k = e.key;
        const m = e.modifiers || {};
        if (k === "escape" || (k === "q" && !m.control && !m.alt) || (k === "h" && m.control && m.shift)) {
          cx.stop_propagation();
          this.close();
          return;
        }
        if (items.length === 0) return;

        if (!m.control && !m.alt && !m.shift && /^[1-9]$/.test(k)) {
          const idx = Number(k) - 1;
          if (idx < items.length) {
            cx.stop_propagation();
            this.openItem(items[idx], cx);
          }
          return;
        }
        if (k === "down" || (k === "j" && !m.control && !m.alt)) {
          this.at = (this.at + 1) % items.length;
        } else if (k === "up" || (k === "k" && !m.control && !m.alt)) {
          this.at = (this.at + items.length - 1) % items.length;
        } else if (k === "enter") {
          cx.stop_propagation();
          this.openItem(items[this.at], cx);
          return;
        } else if (k === "c" && !m.control && !m.alt) {
          cx.stop_propagation();
          this.copyItem(items[this.at], cx);
          return;
        } else {
          return;
        }
        cx.stop_propagation();
        cx.notify();
      })
      .child(
        h_flex()
          .items_center()
          .gap(8)
          .child(div().flex_1().text_size(14.5).font_semibold().text_color(t.foreground).child("Link Hints"))
          .when(this.fromScrollback, (el) =>
            el.child(div().px(6).py(2).rounded(4).bg(t.surface).text_size(11).text_color(t.dim).child("스크롤백")),
          )
          .child(div().text_size(11.5).text_color(t.dim).child(`${items.length}개`))
          .child(
            div()
              .id("lh-esc")
              .px(6)
              .py(2)
              .rounded(5)
              .text_size(11)
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => this.close())
              .child("Esc"),
          ),
      )
      .child(
        v_flex()
          .id("lh-list")
          .on_size_change((size, cx) => {
            const z = settings()?.zoom || 1;
            const h = size.height / z;
            if (h > 0 && Math.abs(h - this.listHeight) > 1) {
              this.listHeight = h;
              cx.notify();
            }
          })
          .h(Math.min(LIST_MAX_HEIGHT, total || ROW_HEIGHT))
          .min_h(0)
          .when(fixed, (el) =>
            el.overflow_hidden().on_scroll_wheel((e, cx) => {
              this.scroll = Math.max(0, Math.min(this.scroll - e.delta.y, maxScroll));
              while (this.at < items.length - 1 && this.at * ROW_HEIGHT < this.scroll) this.at++;
              while (this.at > 0 && (this.at + 1) * ROW_HEIGHT > this.scroll + height) this.at--;
              cx.notify();
            }),
          )
          .children(items.map((item, i) => (visible(i) ? place(row(item, i), i) : null)).filter(Boolean)),
      )
      .child(
        h_flex()
          .pt(4)
          .border_t(1)
          .border_color(t.border)
          .text_size(11)
          .text_color(t.dim)
          .child("1–9 바로 열기 · ↑↓ / Enter 열기 · c 복사 · Esc 닫기"),
      );
  }
}
