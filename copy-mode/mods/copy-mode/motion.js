// Pure copy-mode logic: no herdr imports, so node can test it (motion.test.mjs).
//
// A Buffer wraps terminalRows(). Positions are { row, col }: row counts from the
// oldest retained history line (as Herdr's selection does), col is the screen
// column. Wide cells (CJK, emoji) take two columns; their spacer cell is not in
// the row, so cell index and column differ after one.

export const CHUNK = 128;
const MAX_STEPS = 400000;
const EMPTY_ROW = { cells: [], wrapped: false };
const WORDCH = /[\p{L}\p{N}_]/u;

export function isBlank(text) {
  return !text || /^\s+$/u.test(text);
}

/** 0 blank, 1 word, 2 punctuation. With big, every non-blank is 1 (WORD). */
export function charClass(text, big) {
  if (isBlank(text)) return 0;
  if (big) return 1;
  return WORDCH.test(text) ? 1 : 2;
}

export class Buffer {
  /** read(from, count) → { total, rows: [{ cells: [{ text, wide }], wrapped }] } | null */
  constructor(read) {
    this.read = read;
    this.cache = new Map();
    this.total = 0;
  }

  /** Forget cached rows and re-read the row count. False without a view. */
  refresh() {
    this.cache.clear();
    const r = this.read(0, 1);
    if (!r) return false;
    this.total = r.total;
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
      let col = 0;
      const cells = [];
      for (const c of row.cells) {
        cells.push({ col, text: c.text ?? "", wide: !!c.wide });
        col += c.wide ? 2 : 1;
      }
      this.cache.set(base + i, { cells, wrapped: !!row.wrapped });
    });
    return this.cache.get(r) ?? EMPTY_ROW;
  }
}

// ---- cells and positions ------------------------------------------------

export function cmp(a, b) {
  return a.row - b.row || a.col - b.col;
}

export function order(a, b) {
  return cmp(a, b) <= 0 ? [a, b] : [b, a];
}

export function clampRow(buf, row) {
  return Math.max(0, Math.min(row, buf.total - 1));
}

/** Index of the cell covering col (the last cell when col is past the row). */
export function idxAt(buf, row, col) {
  const cells = buf.row(row).cells;
  let idx = 0;
  for (let i = 0; i < cells.length; i++) {
    if (cells[i].col <= col) idx = i;
    else break;
  }
  return idx;
}

export function colOf(buf, row, idx) {
  const cells = buf.row(row).cells;
  if (!cells.length) return 0;
  return cells[Math.max(0, Math.min(idx, cells.length - 1))].col;
}

export function lastIdx(buf, row) {
  const cells = buf.row(row).cells;
  for (let i = cells.length - 1; i >= 0; i--) if (!isBlank(cells[i].text)) return i;
  return 0;
}

export function firstIdx(buf, row) {
  const cells = buf.row(row).cells;
  for (let i = 0; i < cells.length; i++) if (!isBlank(cells[i].text)) return i;
  return 0;
}

export function rowBlank(buf, row) {
  return buf.row(row).cells.every((c) => isBlank(c.text));
}

/** A position on row, at col or the last character before it. */
export function at(buf, row, col) {
  row = clampRow(buf, row);
  const i = Math.min(idxAt(buf, row, col), lastIdx(buf, row));
  return { row, col: colOf(buf, row, i) };
}

export function lineStart(buf, row) {
  return { row, col: 0 };
}

export function lineFirst(buf, row) {
  return { row, col: colOf(buf, row, firstIdx(buf, row)) };
}

export function lineEnd(buf, row) {
  return { row, col: colOf(buf, row, lastIdx(buf, row)) };
}

// ---- simple motions -----------------------------------------------------

export function left(buf, p, n) {
  const i = idxAt(buf, p.row, p.col);
  return { row: p.row, col: colOf(buf, p.row, Math.max(0, i - n)) };
}

export function right(buf, p, n) {
  const i = idxAt(buf, p.row, p.col);
  const limit = Math.max(lastIdx(buf, p.row), i);
  return { row: p.row, col: colOf(buf, p.row, Math.min(limit, i + n)) };
}

/** Up or down, keeping the wanted column (Infinity: the end of each line). */
export function vertical(buf, p, delta, want) {
  const row = clampRow(buf, p.row + delta);
  return want === Infinity ? lineEnd(buf, row) : at(buf, row, want);
}

export function paragraph(buf, p, dir) {
  let r = p.row + dir;
  let steps = 0;
  while (r >= 0 && r < buf.total && rowBlank(buf, r) && steps++ < MAX_STEPS) r += dir;
  while (r >= 0 && r < buf.total && !rowBlank(buf, r) && steps++ < MAX_STEPS) r += dir;
  return { row: clampRow(buf, r), col: 0 };
}

/** f/F/t/T within the row. Returns null when the character isn't there. */
export function findChar(buf, p, ch, dir, till, repeat) {
  const cells = buf.row(p.row).cells;
  let i = idxAt(buf, p.row, p.col) + dir;
  if (till && repeat) i += dir; // `;` after t must not stick in front of the same char
  for (; i >= 0 && i < cells.length; i += dir) {
    if (cells[i].text === ch) {
      const j = till ? i - dir : i;
      return { row: p.row, col: colOf(buf, p.row, j) };
    }
  }
  return null;
}

// ---- the cell stream: word motions and brackets --------------------------
// Positions { row, i } walk cells across rows. An unwrapped row ends with a
// virtual blank slot (i === cells.length) so words never join across lines.

function maxI(buf, row) {
  const r = buf.row(row);
  return r.wrapped ? r.cells.length - 1 : r.cells.length;
}

function fwd(buf, q) {
  if (q.i < maxI(buf, q.row)) return { row: q.row, i: q.i + 1 };
  if (q.row + 1 < buf.total) return { row: q.row + 1, i: 0 };
  return null;
}

function back(buf, q) {
  if (q.i > 0) return { row: q.row, i: q.i - 1 };
  if (q.row > 0) return { row: q.row - 1, i: Math.max(0, maxI(buf, q.row - 1)) };
  return null;
}

function textAt(buf, q) {
  return buf.row(q.row).cells[q.i]?.text;
}

function clsAt(buf, q, big) {
  return charClass(textAt(buf, q), big);
}

function toQ(buf, p) {
  return { row: p.row, i: idxAt(buf, p.row, p.col) };
}

function fromQ(buf, q) {
  const n = buf.row(q.row).cells.length;
  return { row: q.row, col: colOf(buf, q.row, Math.min(q.i, n - 1)) };
}

export function wordFwd(buf, p, big) {
  let q = toQ(buf, p);
  let steps = 0;
  const c0 = clsAt(buf, q, big);
  if (c0 !== 0) while (q && clsAt(buf, q, big) === c0 && steps++ < MAX_STEPS) q = fwd(buf, q);
  while (q && clsAt(buf, q, big) === 0 && steps++ < MAX_STEPS) q = fwd(buf, q);
  return q ? fromQ(buf, q) : p;
}

export function wordEnd(buf, p, big) {
  let q = fwd(buf, toQ(buf, p));
  let steps = 0;
  while (q && clsAt(buf, q, big) === 0 && steps++ < MAX_STEPS) q = fwd(buf, q);
  if (!q) return p;
  const c = clsAt(buf, q, big);
  for (;;) {
    const n = fwd(buf, q);
    if (!n || clsAt(buf, n, big) !== c || steps++ > MAX_STEPS) break;
    q = n;
  }
  return fromQ(buf, q);
}

export function wordBack(buf, p, big) {
  let q = back(buf, toQ(buf, p));
  let steps = 0;
  while (q && clsAt(buf, q, big) === 0 && steps++ < MAX_STEPS) q = back(buf, q);
  if (!q) return p;
  const c = clsAt(buf, q, big);
  for (;;) {
    const n = back(buf, q);
    if (!n || clsAt(buf, n, big) !== c || steps++ > MAX_STEPS) break;
    q = n;
  }
  return fromQ(buf, q);
}

/** ge / gE: the end of the previous word. */
export function wordEndBack(buf, p, big) {
  let q = toQ(buf, p);
  let steps = 0;
  const c0 = clsAt(buf, q, big);
  if (c0 !== 0) while (q && clsAt(buf, q, big) === c0 && steps++ < MAX_STEPS) q = back(buf, q);
  while (q && clsAt(buf, q, big) === 0 && steps++ < MAX_STEPS) q = back(buf, q);
  return q ? fromQ(buf, q) : p;
}

const PAIRS = { "(": ")", "[": "]", "{": "}", "<": ">", ")": "(", "]": "[", "}": "{", ">": "<" };
const OPENERS = "([{<";

/** %: the bracket at or after the cursor on its row, then its partner. */
export function matchBracket(buf, p) {
  const cells = buf.row(p.row).cells;
  let i = idxAt(buf, p.row, p.col);
  while (i < cells.length && !"()[]{}".includes(cells[i].text || " ")) i++;
  if (i >= cells.length) return null;
  const open = cells[i].text;
  const close = PAIRS[open];
  const dir = OPENERS.includes(open) ? 1 : -1;
  let q = { row: p.row, i };
  let depth = 0;
  let steps = 0;
  while (q && steps++ < MAX_STEPS) {
    const t = textAt(buf, q);
    if (t === open) depth++;
    else if (t === close && --depth === 0) return fromQ(buf, q);
    q = dir > 0 ? fwd(buf, q) : back(buf, q);
  }
  return null;
}

// ---- text objects -------------------------------------------------------
// Each returns { start, end, line } (inclusive ends) or null.

export function wordObject(buf, p, big, around) {
  const cells = buf.row(p.row).cells;
  if (!cells.length) return null;
  const i = idxAt(buf, p.row, p.col);
  const cls = (k) => charClass(cells[k]?.text, big);
  const c = cls(i);
  let s = i;
  let e = i;
  while (s > 0 && cls(s - 1) === c) s--;
  while (e < cells.length - 1 && cls(e + 1) === c) e++;
  if (around) {
    if (c === 0) {
      // On blanks: the blanks and the word after them.
      if (e < cells.length - 1) {
        const c2 = cls(e + 1);
        e++;
        while (e < cells.length - 1 && cls(e + 1) === c2) e++;
      }
    } else if (e < cells.length - 1 && cls(e + 1) === 0) {
      e++;
      while (e < cells.length - 1 && cls(e + 1) === 0) e++;
      if (e >= lastIdx(buf, p.row) && s > 0 && cls(s - 1) === 0) {
        // Trailing blanks reach the end of the line: take the leading ones instead.
        e = Math.min(e, lastIdx(buf, p.row));
        while (e > i && cls(e) === 0) e--;
        while (s > 0 && cls(s - 1) === 0) s--;
      }
    } else {
      while (s > 0 && cls(s - 1) === 0) s--;
    }
  }
  return { start: { row: p.row, col: colOf(buf, p.row, s) }, end: { row: p.row, col: colOf(buf, p.row, e) }, line: false };
}

export function quoteObject(buf, p, quote, around) {
  const cells = buf.row(p.row).cells;
  const i = idxAt(buf, p.row, p.col);
  const qs = [];
  cells.forEach((c, k) => {
    if (c.text === quote && !(k > 0 && cells[k - 1].text === "\\")) qs.push(k);
  });
  let pair = null;
  const at = qs.indexOf(i);
  if (at >= 0) pair = at % 2 === 0 ? [qs[at], qs[at + 1]] : [qs[at - 1], qs[at]];
  else {
    for (let k = 0; k + 1 < qs.length; k += 2) {
      if (qs[k] < i && i < qs[k + 1]) { pair = [qs[k], qs[k + 1]]; break; }
    }
    if (!pair) for (let k = 0; k + 1 < qs.length; k += 2) if (qs[k] > i) { pair = [qs[k], qs[k + 1]]; break; }
  }
  if (!pair || pair[1] == null) return null;
  let [a, b] = pair;
  if (!around) { a++; b--; }
  if (b < a) return null;
  return { start: { row: p.row, col: colOf(buf, p.row, a) }, end: { row: p.row, col: colOf(buf, p.row, b) }, line: false };
}

/** i( a( i[ a[ i{ a{ i< a<: the pair around the cursor, else the next one on the row. */
export function bracketObject(buf, p, open, around) {
  const close = PAIRS[open];
  let steps = 0;
  const startQ = toQ(buf, p);
  let o = null;
  if (textAt(buf, startQ) === open) o = startQ;
  else {
    let depth = textAt(buf, startQ) === close ? 1 : 0;
    let q = back(buf, startQ);
    while (q && steps++ < MAX_STEPS) {
      const t = textAt(buf, q);
      if (t === close) depth++;
      else if (t === open) {
        if (depth === 0) { o = q; break; }
        depth--;
      }
      q = back(buf, q);
    }
  }
  if (!o) {
    // Not inside a pair: use the next opener on this row.
    const cells = buf.row(p.row).cells;
    for (let k = startQ.i + 1; k < cells.length; k++) if (cells[k].text === open) { o = { row: p.row, i: k }; break; }
  }
  if (!o) return null;
  let c = null;
  let depth = 0;
  let q = o;
  while (q && steps++ < MAX_STEPS) {
    const t = textAt(buf, q);
    if (t === open) depth++;
    else if (t === close && --depth === 0) { c = q; break; }
    q = fwd(buf, q);
  }
  if (!c) return null;
  if (around) return { start: fromQ(buf, o), end: fromQ(buf, c), line: false };
  // Inside: skip a line break right after the opener, and indentation before the closer.
  let s = fwd(buf, o);
  if (c.row > o.row && o.i >= lastIdx(buf, o.row)) s = { row: o.row + 1, i: 0 };
  else if (s && s.i >= buf.row(s.row).cells.length) s = fwd(buf, s);
  let e = back(buf, c);
  const beforeClose = buf.row(c.row).cells.slice(0, c.i);
  if (c.row > o.row && beforeClose.every((x) => isBlank(x.text)) && c.row - 1 >= 0) {
    e = { row: c.row - 1, i: lastIdx(buf, c.row - 1) };
  } else if (e && e.i >= buf.row(e.row).cells.length) e = back(buf, e);
  if (!s || !e) return null;
  const start = fromQ(buf, s);
  const end = fromQ(buf, e);
  if (cmp(start, end) > 0) return null;
  return { start, end, line: false };
}

/** il: the line's text without leading/trailing blanks. al: the whole line. */
export function lineObject(buf, p, around) {
  if (around) return { start: { row: p.row, col: 0 }, end: { row: p.row, col: 0 }, line: true };
  return { start: lineFirst(buf, p.row), end: lineEnd(buf, p.row), line: false };
}

/** ip / ap: the block of non-blank (or blank) rows; ap adds the blank rows after it. */
export function paragraphObject(buf, p, around) {
  const blank = rowBlank(buf, p.row);
  let s = p.row;
  let e = p.row;
  while (s > 0 && rowBlank(buf, s - 1) === blank) s--;
  while (e < buf.total - 1 && rowBlank(buf, e + 1) === blank) e++;
  if (around && !blank) {
    if (e < buf.total - 1 && rowBlank(buf, e + 1)) {
      while (e < buf.total - 1 && rowBlank(buf, e + 1)) e++;
    } else {
      while (s > 0 && rowBlank(buf, s - 1)) s--;
    }
  }
  return { start: { row: s, col: 0 }, end: { row: e, col: 0 }, line: true };
}

const URL_RE = /(?:https?|ftp|file):\/\/[^\s<>"'`]+|www\.[^\s<>"'`]+/gu;

function trimUrl(u) {
  for (;;) {
    const last = u[u.length - 1];
    if (/[.,;:!?'"\]}>]/.test(last)) { u = u.slice(0, -1); continue; }
    if (last === ")" && (u.match(/\(/g) || []).length < (u.match(/\)/g) || []).length) { u = u.slice(0, -1); continue; }
    return u;
  }
}

/** iu / au: the URL under the cursor, else the next one (up to 500 rows on). */
export function urlObject(buf, p) {
  let row = lineStartRow(buf, p.row);
  let first = true;
  let rows = 0;
  while (row < buf.total && rows < 500) {
    const L = logicalLine(buf, row);
    const cur = first ? cellOffset(buf, L, p) : -1;
    URL_RE.lastIndex = 0;
    let m;
    while ((m = URL_RE.exec(L.text))) {
      const u = trimUrl(m[0]);
      const s = m.index;
      const e = s + u.length;
      if (e <= cur) continue;
      return { start: posAt(buf, L, s), end: posAt(buf, L, e - 1), line: false };
    }
    first = false;
    rows += L.endRow - L.startRow + 1;
    row = L.endRow + 1;
  }
  return null;
}

// ---- logical lines and search -------------------------------------------
// Soft-wrapped rows join into one logical line, so a match can span the wrap.

export function lineStartRow(buf, row) {
  let r = row;
  let n = 0;
  while (r > 0 && buf.row(r - 1).wrapped && n++ < 10000) r--;
  return r;
}

export function logicalLine(buf, startRow) {
  let text = "";
  const map = [];
  let r = startRow;
  for (;;) {
    const { cells, wrapped } = buf.row(r);
    cells.forEach((c, i) => {
      const t = c.text || " ";
      for (let k = 0; k < t.length; k++) map.push({ row: r, i });
      text += t;
    });
    if (!wrapped || r + 1 >= buf.total) break;
    r++;
  }
  return { text, map, startRow, endRow: r };
}

function posAt(buf, L, off) {
  const m = L.map[Math.max(0, Math.min(off, L.map.length - 1))];
  return m ? { row: m.row, col: colOf(buf, m.row, m.i) } : { row: L.startRow, col: 0 };
}

/** The offset in L of the cell at p (cells map to their first code unit). */
function cellOffset(buf, L, p) {
  const i = idxAt(buf, p.row, p.col);
  for (let k = 0; k < L.map.length; k++) {
    const m = L.map[k];
    if (m.row === p.row && m.i === i) return k;
    if (m.row > p.row) return k;
  }
  return L.map.length;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isWordCh(ch) {
  return ch != null && WORDCH.test(ch);
}

/**
 * { query, regex, word } → { find(text) → [[start, end)], error }.
 * Smartcase: case-insensitive unless the query has an uppercase letter.
 */
export function makeMatcher({ query, regex = false, word = false }) {
  const flags = "gu" + (query === query.toLowerCase() ? "i" : "");
  let re;
  try {
    re = new RegExp(regex ? query : escapeRe(query), flags);
  } catch (e) {
    return { error: String(e?.message ?? e), find: () => [] };
  }
  return {
    error: null,
    find(text) {
      const out = [];
      re.lastIndex = 0;
      let m;
      let guard = 0;
      while ((m = re.exec(text)) && guard++ < 100000) {
        if (m[0].length === 0) { re.lastIndex++; continue; }
        const s = m.index;
        const e = s + m[0].length;
        if (word && (isWordCh(text[s - 1]) || isWordCh(text[e]))) continue;
        out.push([s, e]);
      }
      return out;
    },
  };
}

/**
 * The next match from p in dir (1 forward, -1 backward), wrapping around once.
 * → { start, end, wrapped } or null. maxRows bounds the scan.
 */
export function search(buf, p, dir, matcher, maxRows = 200000) {
  if (!buf.total) return null;
  const startRow = lineStartRow(buf, p.row);
  let L = logicalLine(buf, startRow);
  const curOff = cellOffset(buf, L, p);
  const hit = (L, ms, wrapped) => ({ start: posAt(buf, L, ms[0]), end: posAt(buf, L, ms[1] - 1), wrapped });
  let ms = matcher.find(L.text);
  let m = dir > 0 ? ms.find(([s]) => s > curOff) : [...ms].reverse().find(([s]) => s < curOff);
  if (m) return hit(L, m, false);
  let wrapped = false;
  let scanned = L.endRow - L.startRow + 1;
  for (;;) {
    let next;
    if (dir > 0) {
      next = L.endRow + 1;
      if (next >= buf.total) { next = 0; wrapped = true; }
    } else {
      if (L.startRow === 0) { next = lineStartRow(buf, buf.total - 1); wrapped = true; }
      else next = lineStartRow(buf, L.startRow - 1);
    }
    if (next === startRow) {
      // Back where we started: the part of the line we skipped.
      L = logicalLine(buf, startRow);
      ms = matcher.find(L.text);
      m = dir > 0 ? ms.find(([s]) => s <= curOff) : [...ms].reverse().find(([s]) => s >= curOff);
      return m ? hit(L, m, true) : null;
    }
    L = logicalLine(buf, next);
    scanned += L.endRow - L.startRow + 1;
    if (scanned > maxRows) return null;
    ms = matcher.find(L.text);
    if (ms.length) return hit(L, dir > 0 ? ms[0] : ms[ms.length - 1], wrapped);
  }
}

/** Every match start, in order, in the newest maxRows rows. → { list, truncated } */
export function allMatches(buf, matcher, maxRows = 50000) {
  const list = [];
  let row = lineStartRow(buf, Math.max(0, buf.total - maxRows));
  const truncated = row > 0;
  while (row < buf.total) {
    const L = logicalLine(buf, row);
    for (const [s] of matcher.find(L.text)) list.push(posAt(buf, L, s));
    row = L.endRow + 1;
  }
  return { list, truncated };
}

// ---- copying ------------------------------------------------------------

/** The step before b for an exclusive motion (the end of the previous line at col 0). */
export function exclusiveEnd(buf, a, b) {
  const i = idxAt(buf, b.row, b.col);
  if (i > 0) return { row: b.row, col: colOf(buf, b.row, i - 1) };
  if (b.row > a.row) return lineEnd(buf, b.row - 1);
  return b;
}

/**
 * The text from a to b (inclusive, a <= b). mode "line" takes whole rows.
 * Soft-wrapped rows join without a newline; blanks at the end of a line go.
 */
export function extract(buf, a, b, mode) {
  const lines = [];
  let cur = "";
  for (let r = a.row; r <= b.row; r++) {
    const { cells, wrapped } = buf.row(r);
    const i0 = mode === "line" || r !== a.row ? 0 : idxAt(buf, r, a.col);
    const i1 = mode === "line" || r !== b.row ? cells.length - 1 : idxAt(buf, r, b.col);
    let s = "";
    for (let i = i0; i <= i1 && i < cells.length; i++) s += cells[i].text || " ";
    const toEnd = i1 >= lastIdx(buf, r);
    cur += s;
    if (r < b.row && wrapped) continue;
    lines.push(toEnd ? cur.replace(/\s+$/u, "") : cur);
    cur = "";
  }
  if (cur) lines.push(cur);
  return lines.join("\n");
}

/** Compact line/column/selection readout for the pane copy-mode header. */
export function formatPos(cur, anchor, mode, total) {
  if (!total) return "…";
  const ln = cur.row + 1;
  const col = cur.col + 1;
  if (mode !== "normal" && anchor) {
    const r0 = Math.min(anchor.row, cur.row) + 1;
    const r1 = Math.max(anchor.row, cur.row) + 1;
    const count = r1 - r0 + 1;
    if (count > 1) return `L${r0}–${r1} (${count}L) / ${total}`;
    return `L${ln}/${total} :${col} (1L)`;
  }
  return `L${ln}/${total} :${col}`;
}
