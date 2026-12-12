/**
 * The line-shaped checks the three outbound converters share are linear scans (relay/line-patterns.ts), not patterns (#878).
 *
 * They were regular expressions with two adjacent `[ \t]*` around something optional, which backtrack without limit on a long
 * run of spaces: "# a" and 3 000 spaces and a letter took 15 s in the heading pattern, a table row of two 3 000-space runs took
 * 48 s, 60 000 characters of spaces and a letter took 6 s in the plain trailing-blank trimmer. A companion reply is untrusted text
 * on the relay's one event loop, so one such line stalled every chat on it.
 *
 * Two kinds of test: the new function must give the OLD pattern's answer on random text (the old patterns are written out here), and
 * the converters that use them must finish adversarial inputs in milliseconds, through their real entry points.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  findHeading,
  headingText,
  isBlankOrFenceLine,
  isTableSeparator,
  trimTrailingBlanks,
} from "../src/relay/line-patterns.js";
import { toTelegramMarkdownV2 } from "../src/relay/markdown.js";
import { formatForWhatsApp, MAX_CONVERT_CHARS, toWhatsAppText } from "../src/relay/whatsapp/format.js";
import { splitForWeb, toWebText } from "../src/relay/web/text.js";

const OLD_HEADING = /^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const OLD_HEADING_MULTILINE = /^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/m;
const OLD_TABLE_SEPARATOR = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const OLD_BLANK_OR_FENCE = /^[ \t]*(```)?[ \t]*$/;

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

const HEADING_PIECES = ["#", "#", "##", "######", "#######", " ", " ", " ", "\t", "a", "b", "x y", "*", "|", "-", ":", "\n", "\r", "\u2028", "\u2029", "\u00a0"];
const TABLE_PIECES = ["|", "|", "-", "--", "---", ":", ":-", "-:", " ", " ", "\t", "a", "#", "\u00a0"];
const BLANK_PIECES = ["```", "``", "`", " ", " ", "\t", "a", "\n", "\u00a0"];
const TRIM_PIECES = [" ", " ", "\t", "a", "\n", "\r", "\u00a0", "\u3000", "x y"];

describe("line-patterns answer what the patterns they replaced answered", () => {
  test("headingText, 60 000 random lines", () => {
    const make = generator(878, HEADING_PIECES);
    let headings = 0;
    for (let i = 0; i < 60_000; i += 1) {
      const line = make(10);
      const old = OLD_HEADING.exec(line);
      if (old) headings += 1;
      assert.equal(headingText(line), old ? old[1] : null, JSON.stringify(line));
    }
    assert.ok(headings > 500 && headings < 57_000, `the sample must hold both answers (${headings} headings)`);
  });

  test("findHeading, 40 000 random multi-line texts: the same line, the same text, the same capture", () => {
    const make = generator(879, HEADING_PIECES);
    let found = 0;
    for (let i = 0; i < 40_000; i += 1) {
      const text = make(16);
      const old = OLD_HEADING_MULTILINE.exec(text);
      const now = findHeading(text);
      if (old) found += 1;
      assert.equal(now === null, old === null, JSON.stringify(text));
      if (old && now) {
        assert.equal(now.index, old.index, JSON.stringify(text));
        assert.equal(now[0], old[0], JSON.stringify(text));
        assert.equal(now[1], old[1], JSON.stringify(text));
      }
    }
    assert.ok(found > 2_000 && found < 38_000, `the sample must hold both answers (${found} found)`);
  });

  test("the headings people write", () => {
    assert.equal(headingText("# Day 1"), "Day 1");
    assert.equal(headingText("## Day 1 ##"), "Day 1");
    assert.equal(headingText("   ### Day 1   "), "Day 1");
    assert.equal(headingText("###### six"), "six");
    assert.equal(headingText("####### seven"), null);
    assert.equal(headingText("#1 priority"), null);
    assert.equal(headingText("# "), null);
    assert.equal(headingText("#  "), " ", "what the pattern did: one blank handed back to the capture");
    assert.equal(headingText("# #"), "#");
    assert.equal(headingText("text # not"), null);
    assert.deepEqual(findHeading("intro\n## Day 2\nrest"), { index: 6, 0: "## Day 2", 1: "Day 2" });
    assert.equal(findHeading("intro\nno heading\n"), null);
    assert.equal(findHeading(""), null);
  });

  test("isTableSeparator, 60 000 random lines", () => {
    const make = generator(880, TABLE_PIECES);
    let separators = 0;
    for (let i = 0; i < 60_000; i += 1) {
      const line = make(10);
      const old = OLD_TABLE_SEPARATOR.test(line);
      if (old) separators += 1;
      assert.equal(isTableSeparator(line), old, JSON.stringify(line));
    }
    assert.ok(separators > 1_000 && separators < 59_000, `the sample must hold both answers (${separators} separators)`);
  });

  test("isBlankOrFenceLine and trimTrailingBlanks, 40 000 random lines each", () => {
    const blank = generator(881, BLANK_PIECES);
    const trim = generator(882, TRIM_PIECES);
    let blanks = 0;
    for (let i = 0; i < 40_000; i += 1) {
      const line = blank(6);
      const old = OLD_BLANK_OR_FENCE.test(line);
      if (old) blanks += 1;
      assert.equal(isBlankOrFenceLine(line), old, JSON.stringify(line));
      const padded = trim(12);
      assert.equal(trimTrailingBlanks(padded), padded.replace(/[ \t]+$/g, ""), JSON.stringify(padded));
    }
    assert.ok(blanks > 1_000 && blanks < 39_000, `the sample must hold both answers (${blanks} blank lines)`);
  });
});

describe("the converters take milliseconds on a long run of blanks (#878)", () => {
  const BOUND_MS = 250;
  const repeat = (unit: string, characters: number) => unit.repeat(Math.ceil(characters / unit.length)).slice(0, characters);
  // One run of spaces per shape that used to backtrack: a heading, a table row (two runs), a line of spaces and a letter, a list item.
  const shapes = (n: number): Array<[string, string]> => [
    ["a heading with a long run of spaces inside it", "# a" + repeat(" ", n) + "x"],
    ["a heading made of spaces", "# " + repeat(" ", n) + "x"],
    ["a table row with two long runs of spaces", "|" + repeat(" ", n / 2) + "-" + repeat(" ", n / 2) + "x"],
    ["spaces and a letter", repeat(" ", n) + "x"],
    ["a question mark, spaces, a letter", "x?" + repeat(" ", n) + "y"],
    ["a bullet and spaces", "- " + repeat(" ", n) + "y"],
    ["spaces and tabs", "a" + repeat(" \t", n) + "b"],
    ["spaces on many lines", repeat(repeat(" ", 200) + "x\n", n)],
    ["a fence of spaces", "```\n" + repeat(" ", n) + "\n```"],
  ];
  const converters: Array<[string, (text: string) => unknown, number]> = [
    ["toTelegramMarkdownV2", toTelegramMarkdownV2, 4_000],
    ["toWebText", toWebText, MAX_CONVERT_CHARS - 1_000],
    ["toWhatsAppText", toWhatsAppText, MAX_CONVERT_CHARS - 1_000],
    ["formatForWhatsApp", (text) => formatForWhatsApp(text), MAX_CONVERT_CHARS - 1_000],
    ["splitForWeb", (text) => splitForWeb(toWebText(text)), MAX_CONVERT_CHARS - 1_000],
  ];
  for (const [converter, run, size] of converters) {
    for (const [shape, text] of shapes(size)) {
      test(`${converter}: ${shape}, ${text.length} characters`, () => {
        const started = performance.now();
        run(text);
        const elapsed = performance.now() - started;
        assert.ok(elapsed < BOUND_MS, `${elapsed.toFixed(0)} ms`);
      });
    }
  }

  test("a heading, a table and a list still convert as they did", () => {
    assert.equal(toWebText("# Day 1 #\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n* item   "), "Day 1\na | b\n1 | 2\n- item");
    const whatsapp = toWhatsAppText("## Day 1\n\n| a | b |\n| --- | :---: |\n| 1 | 2 |\n\n* item   ");
    assert.ok(whatsapp.includes("1 | 2") && !whatsapp.includes("---") && whatsapp.endsWith("- item"), whatsapp);
    assert.equal(toTelegramMarkdownV2("## Day 1\n\ntext"), "*Day 1*\n\ntext");
  });
});
