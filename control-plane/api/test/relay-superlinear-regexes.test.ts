/**
 * Issue #893, the follow-up to #878: the regular expressions and loops that were still super-linear on a companion's text.
 *
 *  B1  the token rewriter trimmed `out` with `[ \t]+$` once per stripped token (web/tokens.ts; shared/chat-blocks.js has its own test).
 *  B2  `URL_TRAILING` in the location scrub, on a URL that ends in a long run of `)`.
 *  B3  the Telegram converter's LINK pattern, on a long run of `[` (and on `](https://` with no closer).
 *  B4  the Telegram converter had no cap on its input and recursed once per entity, so ~5 000 entities threw and the reply was lost.
 *  A1  after #890 it also rescanned the rest of the text for every entity.
 *
 * Two kinds of test, as in relay-line-patterns.test.ts: the new code must give the OLD code's answer (the old code is written out here)
 * on random text, and the real entry points must finish the adversarial shapes in milliseconds. The sizes are the ones where the old
 * code took seconds, so a bound a slow CI box still meets is far from what the old code did.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { escapeMarkdownV2, MAX_TELEGRAM_CONVERT_CHARS, toTelegramMarkdownV2 } from "../src/relay/markdown.js";
import { findHeading, headingAtLineStart, lineEnd } from "../src/relay/line-patterns.js";
import { extractMapTokens, MAP_PICTURES_PER_MESSAGE } from "../src/relay/map-tokens.js";
import { scrubLocation } from "../src/relay/web/location-scrub.js";
import { rewriteChatTokens } from "../src/relay/web/tokens.js";
import { scanTokens } from "../../../shared/chat-blocks.js";

const BOUND_MS = 250;
const repeat = (unit: string, characters: number) => unit.repeat(Math.ceil(characters / unit.length)).slice(0, characters);

function timed<T>(run: () => T): { value: T; ms: number } {
  const started = performance.now();
  const value = run();
  return { value, ms: performance.now() - started };
}

// A seeded generator: a failure reproduces.
function generator(seed: number, pieces: readonly string[]) {
  let state = seed;
  const next = (bound: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 8) % bound;
  };
  return (maxPieces: number) => {
    let text = "";
    for (let count = next(maxPieces + 1); count > 0; count -= 1) text += pieces[next(pieces.length)]!;
    return text;
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The Telegram converter as it was at the base of this change (recursive, every pattern run on the rest for every entity).
// ---------------------------------------------------------------------------------------------------------------------
const OLD_FENCE = /```([\s\S]*?)```/;
const OLD_INLINE_CODE = /`([^`\n]+)`/;
const OLD_LINK = /\[([^\]\n]*)\]\((https?:\/\/[^\s)]+)\)/;
const OLD_BOLD = /\*\*([^*\n]+)\*\*/;
const OLD_ITALIC = /(?<![*\w])\*([^*\n]+)\*(?!\w)/;
const escapeUrl = (url: string) => url.replace(/([\\)])/g, "\\$1");
const escapeCode = (code: string) => code.replace(/([\\`])/g, "\\$1");

function oldToTelegramMarkdownV2(text: string): string {
  if (!text) return "";
  type Found = { index: number; 0: string; 1?: string; 2?: string };
  const patterns: { re: { exec(text: string): Found | null }; render: (m: Found) => string }[] = [
    { re: OLD_FENCE, render: (m) => "```" + escapeCode(m[1] ?? "") + "```" },
    { re: OLD_INLINE_CODE, render: (m) => "`" + escapeCode(m[1] ?? "") + "`" },
    {
      re: OLD_LINK,
      render: (m) => {
        const label = (m[1] ?? "").trim();
        const url = m[2] ?? "";
        return label ? `[${escapeMarkdownV2(label)}](${escapeUrl(url)})` : `[${escapeMarkdownV2(url)}](${escapeUrl(url)})`;
      },
    },
    { re: { exec: findHeading }, render: (m) => `*${escapeMarkdownV2(m[1] ?? "")}*` },
    { re: OLD_BOLD, render: (m) => `*${escapeMarkdownV2(m[1] ?? "")}*` },
    { re: OLD_ITALIC, render: (m) => `_${escapeMarkdownV2(m[1] ?? "")}_` },
  ];
  let earliest: { index: number; length: number; rendered: string } | null = null;
  for (const { re, render } of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    if (earliest === null || m.index < earliest.index) earliest = { index: m.index, length: m[0].length, rendered: render(m) };
  }
  if (!earliest) return escapeMarkdownV2(text);
  return escapeMarkdownV2(text.slice(0, earliest.index)) + earliest.rendered + oldToTelegramMarkdownV2(text.slice(earliest.index + earliest.length));
}

describe("B3, B4, A1: the Telegram converter", () => {
  const PIECES = [
    "*", "*", "**", "_", "[", "]", "(", ")", "https://x.y/z", "http://", "https://", "`", "```", "#", "## ", "# ", " ", " ", "\n", "\r", " ",
    "a", "b c", ".", "\t", "-", "~", "\\", "[a](https://u.v)", "[](http://q)", "[ x ](http://q/r)", "**b**", "*i*", " ", "é",
  ];

  test("gives the old converter's answer on 60 000 random texts (adjacent entities, headings after an entity, links, fences)", () => {
    const make = generator(893, PIECES);
    let changed = 0;
    for (let i = 0; i < 60_000; i += 1) {
      const text = make(16);
      const old = oldToTelegramMarkdownV2(text);
      if (old !== escapeMarkdownV2(text)) changed += 1;
      assert.equal(toTelegramMarkdownV2(text), old, JSON.stringify(text));
    }
    assert.ok(changed > 20_000, `the sample must hold entities (${changed} of 60 000 texts had one)`);
  });

  test("the cases a slice made different: an italic or a heading right after another entity", () => {
    for (const text of ["**a***b*", "**a**# h", "**a** # h", "`x`*y* z", "[a](https://u.v)*y*", "*a**b*", "# h\n**a** # not a heading at line start? yes it is", "\n# h\n*a*\n## i ##"]) {
      assert.equal(toTelegramMarkdownV2(text), oldToTelegramMarkdownV2(text), JSON.stringify(text));
    }
  });

  test("real replies convert as they did", () => {
    const reply = "## Day 1\n\nSee [Fushimi Inari](https://example.test/a_b) - it's *lovely*, **book ahead**.\n\n```\ncode_here\n```\nUse `npm i` (now)!";
    assert.equal(toTelegramMarkdownV2(reply), oldToTelegramMarkdownV2(reply));
    assert.equal(toTelegramMarkdownV2("## Day 1\n\ntext"), "*Day 1*\n\ntext");
  });

  test("B4: more entities than the old recursion could hold (it threw at about 5 000) still convert, in order", () => {
    const line = "*a* **b** [c](https://x.test) `d`\n";
    for (const lines of [1_500, 1_800]) {
      const text = line.repeat(lines); // four entities a line: 6 000 and 7 200 of them
      assert.ok(text.length < MAX_TELEGRAM_CONVERT_CHARS, "under the cap, so this is the converter and not the fallback");
      const { value, ms } = timed(() => toTelegramMarkdownV2(text));
      assert.equal(value, "_a_ *b* [c](https://x.test) `d`\n".repeat(lines));
      assert.ok(ms < BOUND_MS, `${ms.toFixed(0)} ms`);
    }
  });

  test("B4: past the cap the reply is sent as escaped text, whole, never dropped and never thrown", () => {
    const text = repeat("*a* [b](https://x.test) # c.\n", MAX_TELEGRAM_CONVERT_CHARS + 10);
    const { value, ms } = timed(() => toTelegramMarkdownV2(text));
    assert.equal(value, escapeMarkdownV2(text));
    assert.ok(ms < BOUND_MS, `${ms.toFixed(0)} ms`);
    assert.equal(toTelegramMarkdownV2("x".repeat(MAX_TELEGRAM_CONVERT_CHARS)), "x".repeat(MAX_TELEGRAM_CONVERT_CHARS), "the cap itself is converted");
  });

  const shapes = (n: number): Array<[string, string]> => [
    ["B3: a run of [", repeat("[", n)],
    ["B3: a run of [ then a ]", repeat("[", n) + "]"],
    ["B3: [a](https://x with no closer, repeated", repeat("[a](https://x", n)],
    ["B3: ](http:// repeated", repeat("](http://", n)],
    ["B3: [](http://a.b/c) repeated without the closing bracket", repeat("[](http://a.b/c", n)],
    ["A1: many italics then a run of [", repeat("*a* ", n / 2) + repeat("[", n / 2)],
    ["A1: many bold entities, no heading anywhere", repeat("**a** ", n)],
    ["A1: many entities on lines of text that are not headings", repeat("*a* # not\n", n)],
    ["A1: many entities and an unclosed fence", repeat("*a* ", n / 2) + "```" + repeat("x ", n / 4)],
    ["A1: many entities, one long line starting with a hash and no space", repeat("#a **b** ", n / 2)],
    ["A1: many links on one line", repeat("[a](https://x.test) ", n)],
    ["many backticks", repeat("`", n)],
    ["many stars", repeat("*", n)],
    ["stars and letters", repeat("*a", n)],
    ["a heading's trailing hashes", "# a " + repeat("#", n)],
  ];
  for (const [shape, text] of shapes(60_000)) {
    test(`${shape}, ${text.length} characters`, () => {
      const { value, ms } = timed(() => toTelegramMarkdownV2(text));
      assert.ok(typeof value === "string" && value.length > 0);
      assert.ok(ms < BOUND_MS, `${ms.toFixed(0)} ms`);
    });
  }

  test("a link still takes its label and url as it did, with a run of [ in front", () => {
    const text = repeat("[", 50) + "a](https://x.test/y_z)";
    assert.equal(toTelegramMarkdownV2(text), oldToTelegramMarkdownV2(text));
    assert.ok(toTelegramMarkdownV2(text).endsWith("](https://x.test/y_z)"));
  });
});

describe("B2: the location scrub", () => {
  const SHAPES = (n: number): Array<[string, string]> => [
    ["a URL and a long run of )", "https://a" + repeat(")", n) + "x"],
    ["a URL and a long run of ) and ,", "https://a" + repeat("),", n) + "x"],
    ["a URL ending in a long run of punctuation", "https://a" + repeat(".", n)],
    ["many URLs each ending in punctuation", repeat("https://a.b/c). ", n)],
    ["a URL and a long run of ’”", "http://a" + repeat("’”", n) + "q"],
  ];
  for (const [shape, text] of SHAPES(60_000)) {
    test(`${shape}, ${text.length} characters`, () => {
      const { ms } = timed(() => scrubLocation(text, "(hidden)"));
      assert.ok(ms < BOUND_MS, `${ms.toFixed(0)} ms`);
    });
  }

  // #900 L1: a lat/lon value is read from its start, whatever follows it; the reading must not scan a long run more than once.
  const COORD_SHAPES = (n: number): Array<[string, string, boolean]> => [
    ["a lat/lon URL and a long run of full-width )", "https://x.test/?lat=48.123&lon=7.456" + repeat("）", n), true],
    ["a lat/lon URL and a long run of *", "https://x.test/?lat=48.123&lon=7.456" + repeat("*", n), true],
    ["a lat/lon URL and a long run of _ and ~", "https://x.test/?lat=48.123&lon=7.456" + repeat("_~", n), true],
    ["a lat/lon URL and a long run of CJK text", "https://x.test/?lat=48.123&lon=7.456" + repeat("です。", n), true],
    ["a value that is a long run of digits", "https://x.test/?lat=48." + repeat("1", n) + "x&lon=7.456", false],
    ["a value that is a long run of digits and a point", "https://x.test/?lat=" + repeat("9", n) + ".5&lon=7.456", false],
    ["thousands of lat= values, each followed by a full-width )", "https://x.test/?" + repeat("&lat=48.079）", n), false],
    ["thousands of lat= and lon= values out of range", "https://x.test/?" + repeat("&lat=95.079&lon=190.079", n), false],
  ];
  for (const [shape, text, hides] of COORD_SHAPES(60_000)) {
    test(`${shape}, ${text.length} characters`, () => {
      const { value, ms } = timed(() => scrubLocation(text, "(hidden)"));
      assert.ok(ms < BOUND_MS, `${ms.toFixed(0)} ms`);
      if (hides) assert.equal(value.text, "(hidden)", "a pair that is there is hidden");
    });
  }

  test("a coordinate URL is hidden whole and its trailing punctuation kept, as before", () => {
    const url = "https://maps.example/?q=48.123456,7.654321";
    for (const tail of ["", ")", ").", ")))", ".,;:!?]}’”", "’”)"]) {
      const out = scrubLocation(`see (${url}${tail} ok`, "(hidden)");
      assert.equal(out.text, `see ((hidden)${tail} ok`, tail);
      assert.ok(out.kinds.has("url"));
    }
    const plain = scrubLocation("see https://example.test/a), fine", "(hidden)");
    assert.equal(plain.text, "see https://example.test/a), fine");
    assert.equal(plain.scrubbed, false);
  });
});

describe("B1: rewriteChatTokens (web/tokens.ts)", () => {
  const SITE = "https://trip.example/t/x/";

  // The loop as it was: the trailing blanks of `out` taken off with a pattern, once per stripped token.
  function oldRewrite(raw: string, siteUrl: string | null): { text: string; linked: number; stripped: number } {
    const markdown = raw;
    const base = siteUrl;
    const tokens = scanTokens(markdown);
    if (!tokens.length) return { text: raw, linked: 0, stripped: 0 };
    let out = "";
    let last = 0;
    let linked = 0;
    let stripped = 0;
    for (const token of tokens) {
      out += markdown.slice(last, token.start);
      last = token.end;
      const block = token.block as { type: string; id: string };
      const hash = base && !token.repeat ? (block.type === "item" ? `#/plan/item/${encodeURIComponent(block.id)}` : `#/bookings/${block.id}`) : null;
      if (hash && base) {
        out += `[${block.type === "item" ? "Open in the plan" : "Open the booking"}](${base}${hash})`;
        linked += 1;
        continue;
      }
      if (!base) stripped += 1;
      out = out.replace(/[ \t]+$/, "");
      const spaceAfter = /^[ \t]*/.exec(markdown.slice(last))?.[0].length ?? 0;
      last += spaceAfter;
      const prev = out[out.length - 1];
      const next = markdown[last];
      const edge = prev === undefined || prev === "\n" || next === undefined || next === "\n" || /[.,;:!?)\]]/.test(next);
      if (!edge) out += " ";
    }
    out += markdown.slice(last);
    return { text: out.replace(/\n{3,}/g, "\n\n").trim(), linked, stripped };
  }

  const PIECES = [
    " ", " ", "\t", "\n", "\n\n\n", "\r", "a", "b c", ".", ",", ")", "]", "!", " ", "[", "]]", "[[item:a]]", "[[item:a]]", "[[item:b]]",
    "[[booking:7]]", "[[booking:7]]", "[[nope:1]]", "[[item:c1]]", "[[item:c2]]", "[[item:c3]]", "[[item:c4]]", "[[item:c5]]", "[[item:c6]]",
    "[[item:c7]]", "[[item:c8]]", "[[item:c9]]",
  ];

  test("gives the old answer on 30 000 random texts, with a site and without one", () => {
    const make = generator(8930, PIECES);
    let tokenised = 0;
    for (let i = 0; i < 30_000; i += 1) {
      const text = make(20);
      if (text.includes("[[item:") || text.includes("[[booking:")) tokenised += 1;
      for (const site of [SITE, null]) {
        const got = rewriteChatTokens(text, { siteUrl: site, language: "en" });
        // Only the item and booking labels are in the reference; any other recognised token type is not generated.
        assert.deepEqual(got, oldRewrite(text, site ? `${SITE}` : null), `${JSON.stringify(text)} site=${site}`);
      }
    }
    assert.ok(tokenised > 15_000, `the sample must hold tokens (${tokenised})`);
  });

  const shapes = (n: number): Array<[string, string]> => [
    ["a long run of spaces then many tokens", repeat(" ", n / 2) + "x" + repeat(" [[item:a]]", n / 2)],
    ["a long run of tabs and spaces then many tokens", "a" + repeat(" \t", n / 2) + repeat("[[item:a]] ", n / 2)],
    ["many tokens with text between them", repeat("hello [[item:a]] world ", n)],
    ["many tokens with nothing between them", repeat("[[item:a]]", n)],
    ["many repeated tokens separated by spaces", repeat("[[booking:7]]  ", n)],
    ["a long line of spaces before each token", repeat(repeat(" ", 200) + "[[item:a]]\n", n)],
  ];
  for (const site of [null, SITE]) {
    for (const [shape, text] of shapes(60_000)) {
      test(`${shape}, ${text.length} characters, ${site ? "with" : "without"} a site address`, () => {
        const { value, ms } = timed(() => rewriteChatTokens(text, { siteUrl: site }));
        assert.ok(value.linked + value.stripped > 0);
        assert.ok(ms < BOUND_MS, `${ms.toFixed(0)} ms`);
      });
    }
  }
});

describe("the scrub's trailing punctuation and the heading helpers answer as the patterns did", () => {
  test("a coordinate URL keeps exactly the tail /[).,;:!?\\]}’”]+$/u found, on 40 000 random endings", () => {
    const make = generator(8931, [")", ")", ".", ",", ";", ":", "!", "?", "]", "}", "’", "”", "x", "(", "[", "-", "é", "/", "&", "=", "a"]);
    const OLD = /[).,;:!?\]}’”]+$/u;
    const base = "https://maps.example/?q=48.123456,7.654321";
    let kept = 0;
    for (let i = 0; i < 40_000; i += 1) {
      const candidate = base + make(12);
      const oldTail = OLD.exec(candidate)?.[0] ?? "";
      if (oldTail) kept += 1;
      assert.equal(scrubLocation(candidate, "(h)").text, `(h)${oldTail}`, JSON.stringify(candidate));
    }
    assert.ok(kept > 10_000, `the sample must hold tails (${kept})`);
  });

  test("findHeading(text, from) reads from as the start of the text, and headingAtLineStart is its first line", () => {
    const make = generator(8932, ["#", "##", " ", "\t", "a", "b c", "\n", "\r", " ", "*"]);
    let headings = 0;
    for (let i = 0; i < 30_000; i += 1) {
      const text = make(14);
      const from = text.length ? (i * 7) % (text.length + 1) : 0;
      const whole = findHeading(text.slice(from));
      if (whole) headings += 1;
      const got = findHeading(text, from);
      assert.deepEqual(got && { ...got, index: got.index - from }, whole, JSON.stringify([text, from]));
      const first = headingAtLineStart(text, from);
      const firstOld = findHeading(text.slice(from, lineEnd(text, from)));
      assert.deepEqual(first && { ...first, index: first.index - from }, firstOld, JSON.stringify([text, from]));
    }
    assert.ok(headings > 500, `the sample must hold headings (${headings})`);
  });
});

describe("map-tokens.ts extractMapTokens: the blanks before a line break come off in linear time", () => {
  const OLD_MAP_TOKEN = /\\?\[\\?\[map:map\\?_([0-9a-f]{24})\\?\]\\?\]/g;
  const OLD_PARTIAL = /\[(?:\[(?:m(?:a(?:p(?::(?:m(?:a(?:p(?:\\?(?:_[0-9a-f]{0,23})?)?)?)?)?)?)?)?)?)?$/;
  function oldExtract(text: string): { text: string; ids: string[] } {
    if (!text.includes("[")) return { text, ids: [] };
    const ids: string[] = [];
    let out = text.replace(OLD_MAP_TOKEN, (_whole, hex: string) => {
      const id = `map_${hex}`;
      if (!ids.includes(id) && ids.length < MAP_PICTURES_PER_MESSAGE) ids.push(id);
      return "";
    });
    out = out.replace(OLD_PARTIAL, (partial) => (partial.length >= 2 ? "" : partial));
    if (out === text) return { text, ids };
    return { text: out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim(), ids };
  }
  const MAP = `[[map:map_${"a1".repeat(12)}]]`;
  const MAP2 = `[[map:map_${"b2".repeat(12)}]]`;

  test("gives the old answer on 40 000 random texts that hold map tokens, blanks and line breaks", () => {
    const make = generator(8933, [" ", " ", "\t", "\n", "\n\n", "\r", "a", "b c", ".", " ", MAP, MAP, MAP2, "[[map:map_", "[[", "[", "\\[\\[map:map\\_" + "a1".repeat(12) + "\\]\\]"]);
    let removed = 0;
    for (let i = 0; i < 40_000; i += 1) {
      const text = make(16);
      const old = oldExtract(text);
      if (old.text !== text) removed += 1;
      assert.deepEqual(extractMapTokens(text), old, JSON.stringify(text));
    }
    assert.ok(removed > 10_000, `the sample must hold removals (${removed})`);
  });

  for (const [shape, text] of [
    ["a long run of spaces, a letter, a token", " ".repeat(60_000) + "x " + MAP],
    ["a long run of spaces and tabs, a token, a line break", " \t".repeat(30_000) + MAP + "\nx"],
    ["many lines of blanks and a token each", (" ".repeat(200) + MAP + "\n").repeat(300)],
    ["a token and then a long run of blanks", MAP + " ".repeat(60_000) + "\n"],
  ] as const) {
    test(`${shape}, ${text.length} characters`, () => {
      const { ms } = timed(() => extractMapTokens(text));
      assert.ok(ms < BOUND_MS, `${ms.toFixed(0)} ms`);
    });
  }
});
