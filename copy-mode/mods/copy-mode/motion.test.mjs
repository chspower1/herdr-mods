// node motion.test.mjs — tests the pure logic in motion.js against a fake terminal.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const src = readFileSync(new URL("./motion.js", import.meta.url), "utf8");
const M = await import("data:text/javascript;base64," + Buffer.from(src).toString("base64"));

const WIDTH = 40;
const isWide = (ch) => /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿＀-｠]/u.test(ch);

/** rows: strings, or { text, wrapped }. Each row is padded to WIDTH columns like a terminal. */
function term(rows) {
  const data = rows.map((r) => {
    const { text, wrapped } = typeof r === "string" ? { text: r, wrapped: false } : r;
    const cells = [];
    let col = 0;
    for (const ch of text) {
      const wide = isWide(ch);
      cells.push({ text: ch === " " ? "" : ch, wide });
      col += wide ? 2 : 1;
    }
    while (col < WIDTH) { cells.push({ text: "", wide: false }); col++; }
    return { cells, wrapped: !!wrapped };
  });
  const buf = new M.Buffer((from, count) => ({ total: data.length, rows: data.slice(from, from + count) }));
  buf.refresh();
  return buf;
}

const P = (row, col) => ({ row, col });
let passed = 0;
function test(name, fn) {
  try { fn(); passed++; } catch (e) { console.error("FAIL", name); throw e; }
}

// ---- motions ----
test("w b e across punctuation and rows", () => {
  const b = term(["foo.bar  baz", "  qux"]);
  assert.deepEqual(M.wordFwd(b, P(0, 0), false), P(0, 3));
  assert.deepEqual(M.wordFwd(b, P(0, 3), false), P(0, 4));
  assert.deepEqual(M.wordFwd(b, P(0, 4), false), P(0, 9));
  assert.deepEqual(M.wordFwd(b, P(0, 9), false), P(1, 2));
  assert.deepEqual(M.wordFwd(b, P(0, 0), true), P(0, 9));
  assert.deepEqual(M.wordEnd(b, P(0, 0), false), P(0, 2));
  assert.deepEqual(M.wordEnd(b, P(0, 0), true), P(0, 6));
  assert.deepEqual(M.wordBack(b, P(1, 2), false), P(0, 9));
  assert.deepEqual(M.wordBack(b, P(0, 9), true), P(0, 0));
  assert.deepEqual(M.wordEndBack(b, P(0, 9), false), P(0, 6));
});

test("words never join across unwrapped rows, do across wrapped", () => {
  const b = term([{ text: "a".repeat(WIDTH), wrapped: false }, "bbb"]);
  assert.deepEqual(M.wordEnd(b, P(0, 0), false), P(0, WIDTH - 1));
  const w = term([{ text: "a".repeat(WIDTH), wrapped: true }, "bbb"]);
  assert.deepEqual(M.wordEnd(w, P(0, 0), false), P(1, 2));
});

test("wide characters: columns skip the spacer", () => {
  const b = term(["한글 test"]);
  assert.deepEqual(M.right(b, P(0, 0), 1), P(0, 2));
  assert.deepEqual(M.left(b, P(0, 2), 1), P(0, 0));
  assert.deepEqual(M.wordFwd(b, P(0, 0), false), P(0, 5));
  assert.deepEqual(M.at(b, 0, 3), P(0, 2)); // inside the wide cell snaps to its start
  assert.equal(M.extract(b, P(0, 0), P(0, 2), "char"), "한글");
});

test("0 ^ $ and vertical keeps the wanted column", () => {
  const b = term(["   indented", "x", "longer line here"]);
  assert.deepEqual(M.lineFirst(b, 0), P(0, 3));
  assert.deepEqual(M.lineEnd(b, 0), P(0, 10));
  assert.deepEqual(M.vertical(b, P(0, 8), 1, 8), P(1, 0));
  assert.deepEqual(M.vertical(b, P(1, 0), 1, 8), P(2, 8));
  assert.deepEqual(M.vertical(b, P(0, 10), 2, Infinity), P(2, 15));
  assert.deepEqual(M.right(b, P(1, 0), 5), P(1, 0));
});

test("paragraph { }", () => {
  const b = term(["a", "b", "", "", "c", "d", "", "e"]);
  assert.deepEqual(M.paragraph(b, P(0, 0), 1), P(2, 0));
  assert.deepEqual(M.paragraph(b, P(2, 0), 1), P(6, 0));
  assert.deepEqual(M.paragraph(b, P(5, 0), -1), P(3, 0));
});

test("f t F T and ; after t", () => {
  const b = term(["a,b,c,d"]);
  assert.deepEqual(M.findChar(b, P(0, 0), ",", 1, false), P(0, 1));
  assert.deepEqual(M.findChar(b, P(0, 0), ",", 1, true), P(0, 0));
  assert.deepEqual(M.findChar(b, P(0, 0), ",", 1, true, true), P(0, 2));
  assert.deepEqual(M.findChar(b, P(0, 6), ",", -1, false), P(0, 5));
  assert.deepEqual(M.findChar(b, P(0, 6), ",", -1, true), P(0, 6));
  assert.equal(M.findChar(b, P(0, 0), "z", 1, false), null);
});

test("% across rows", () => {
  const b = term(["fn(a, {", "  b: [1, 2]", "})"]);
  assert.deepEqual(M.matchBracket(b, P(0, 0)), P(2, 1));
  assert.deepEqual(M.matchBracket(b, P(0, 6)), P(2, 0));
  assert.deepEqual(M.matchBracket(b, P(2, 0)), P(0, 6));
  assert.deepEqual(M.matchBracket(b, P(1, 5)), P(1, 10));
});

// ---- text objects ----
test("iw aw iW", () => {
  const b = term(["say hello.world  now"]);
  const o = M.wordObject(b, P(0, 5), false, false);
  assert.equal(M.extract(b, o.start, o.end, "char"), "hello");
  const a = M.wordObject(b, P(0, 1), false, true);
  assert.equal(M.extract(b, a.start, a.end, "char"), "say ");
  const W = M.wordObject(b, P(0, 5), true, false);
  assert.equal(M.extract(b, W.start, W.end, "char"), "hello.world");
  const last = M.wordObject(b, P(0, 18), false, true);
  assert.equal(M.extract(b, last.start, last.end, "char"), "  now");
});

test("i\" a\" and the next pair on the row", () => {
  const b = term(['x = "one" + "two"']);
  const i = M.quoteObject(b, P(0, 6), '"', false);
  assert.equal(M.extract(b, i.start, i.end, "char"), "one");
  const a = M.quoteObject(b, P(0, 6), '"', true);
  assert.equal(M.extract(b, a.start, a.end, "char"), '"one"');
  const next = M.quoteObject(b, P(0, 0), '"', false);
  assert.equal(M.extract(b, next.start, next.end, "char"), "one");
  const second = M.quoteObject(b, P(0, 13), '"', false);
  assert.equal(M.extract(b, second.start, second.end, "char"), "two");
});

test("i( a( i{ across rows", () => {
  const b = term(["call(a, (b), c)", "if x {", "  body();", "  more;", "}"]);
  const i = M.bracketObject(b, P(0, 6), "(", false);
  assert.equal(M.extract(b, i.start, i.end, "char"), "a, (b), c");
  const inner = M.bracketObject(b, P(0, 9), "(", false);
  assert.equal(M.extract(b, inner.start, inner.end, "char"), "b");
  const a = M.bracketObject(b, P(0, 9), "(", true);
  assert.equal(M.extract(b, a.start, a.end, "char"), "(b)");
  const blk = M.bracketObject(b, P(2, 4), "{", false);
  assert.equal(M.extract(b, blk.start, blk.end, "char"), "  body();\n  more;");
  const fromBefore = M.bracketObject(b, P(0, 0), "(", false);
  assert.equal(M.extract(b, fromBefore.start, fromBefore.end, "char"), "a, (b), c");
});

test("il al ip", () => {
  const b = term(["  npm run build  ", "", "x"]);
  const il = M.lineObject(b, P(0, 0), false);
  assert.equal(M.extract(b, il.start, il.end, "char"), "npm run build");
  const al = M.lineObject(b, P(0, 0), true);
  assert.equal(M.extract(b, al.start, al.end, "line"), "  npm run build");
  const ip = M.paragraphObject(term(["a", "b", "", "c"]), P(1, 0), true);
  assert.deepEqual([ip.start.row, ip.end.row], [0, 2]);
});

test("URL object: under the cursor, the next one, across a wrap, trailing punctuation", () => {
  const b = term(["see (https://example.com/x).", "and www.foo.org/a,b."]);
  const u = M.urlObject(b, P(0, 10));
  assert.equal(M.extract(b, u.start, u.end, "char"), "https://example.com/x");
  const n = M.urlObject(b, P(0, 0));
  assert.equal(M.extract(b, n.start, n.end, "char"), "https://example.com/x");
  const second = M.urlObject(b, P(0, 30));
  assert.equal(M.extract(b, second.start, second.end, "char"), "www.foo.org/a,b");
  const long = "https://example.com/" + "p".repeat(30);
  const w = term([{ text: long.slice(0, WIDTH), wrapped: true }, long.slice(WIDTH)]);
  const wu = M.urlObject(w, P(0, 3));
  assert.equal(M.extract(w, wu.start, wu.end, "char"), long);
});

// ---- search ----
test("search forward/backward with wrap-around and smartcase", () => {
  const b = term(["error one", "ok", "ERROR two", "fine", "error three"]);
  const lower = M.makeMatcher({ query: "error" });
  let r = M.search(b, P(0, 0), 1, lower);
  assert.deepEqual([r.start, r.wrapped], [P(2, 0), false]);
  r = M.search(b, P(4, 0), 1, lower);
  assert.deepEqual([r.start, r.wrapped], [P(0, 0), true]);
  r = M.search(b, P(0, 0), -1, lower);
  assert.deepEqual([r.start, r.wrapped], [P(4, 0), true]);
  const upper = M.makeMatcher({ query: "ERROR" });
  r = M.search(b, P(0, 0), 1, upper);
  assert.deepEqual(r.start, P(2, 0));
  r = M.search(b, P(2, 0), 1, upper);
  assert.deepEqual([r.start, r.wrapped], [P(2, 0), true]); // the only match
  assert.equal(M.search(b, P(0, 0), 1, M.makeMatcher({ query: "nope" })), null);
});

test("search within the same row and the match end", () => {
  const b = term(["ab ab ab"]);
  const m = M.makeMatcher({ query: "ab" });
  let r = M.search(b, P(0, 0), 1, m);
  assert.deepEqual([r.start, r.end], [P(0, 3), P(0, 4)]);
  r = M.search(b, P(0, 3), -1, m);
  assert.deepEqual(r.start, P(0, 0));
});

test("search across a soft wrap, regex, whole word, Korean", () => {
  const b = term([{ text: "x".repeat(WIDTH - 3) + "nee", wrapped: true }, "dle here", "한글 검색 테스트"]);
  const r = M.search(b, P(0, 0), 1, M.makeMatcher({ query: "needle" }));
  assert.deepEqual([r.start, r.end], [P(0, WIDTH - 3), P(1, 2)]);
  const re = M.search(b, P(0, 0), 1, M.makeMatcher({ query: "h.re", regex: true }));
  assert.deepEqual(re.start, P(1, 4));
  const ko = M.search(b, P(0, 0), 1, M.makeMatcher({ query: "검색" }));
  assert.deepEqual([ko.start, ko.end], [P(2, 5), P(2, 7)]);
  const w = term(["foobar foo"]);
  const ww = M.search(w, P(0, 0), 1, M.makeMatcher({ query: "foo", word: true }));
  assert.deepEqual(ww.start, P(0, 7));
  assert.ok(M.makeMatcher({ query: "(", regex: true }).error);
});

test("allMatches counts in order", () => {
  const b = term(["a x a", "x", "a"]);
  const { list, truncated } = M.allMatches(b, M.makeMatcher({ query: "a" }));
  assert.deepEqual(list, [P(0, 0), P(0, 4), P(2, 0)]);
  assert.equal(truncated, false);
});

// ---- copying ----
test("extract: char, line, trailing blanks, wraps", () => {
  const b = term(["hello world", "  second  ", { text: "w".repeat(WIDTH), wrapped: true }, "tail"]);
  assert.equal(M.extract(b, P(0, 6), P(1, 7), "char"), "world\n  second");
  assert.equal(M.extract(b, P(0, 0), P(1, 0), "line"), "hello world\n  second");
  assert.equal(M.extract(b, P(0, 0), P(0, 4), "char"), "hello");
  assert.equal(M.extract(b, P(2, 0), P(3, 3), "char"), "w".repeat(WIDTH) + "tail");
  assert.equal(M.extract(b, P(0, 4), P(0, 6), "char"), "o w");
});

test("exclusive end", () => {
  const b = term(["foo bar", "baz"]);
  assert.deepEqual(M.exclusiveEnd(b, P(0, 0), P(0, 4)), P(0, 3));
  assert.deepEqual(M.exclusiveEnd(b, P(0, 4), P(1, 0)), P(0, 6));
});

test("formatPos shows line/col and selection line counts", () => {
  assert.equal(M.formatPos(P(9, 4), null, "normal", 100), "L10/100 :5");
  assert.equal(M.formatPos(P(9, 4), P(9, 0), "visual", 100), "L10/100 :5 (1L)");
  assert.equal(M.formatPos(P(14, 0), P(9, 0), "line", 100), "L10–15 (6L) / 100");
  assert.equal(M.formatPos(P(0, 0), null, "normal", 0), "…");
});

console.log(`ok: ${passed} tests`);
