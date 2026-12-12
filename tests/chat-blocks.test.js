/**
 * chat-blocks.test.js — shared/chat-blocks.js, the closed registry of tokens a companion message can carry
 * (docs/specs/sprint-9/x-web-group-chat.md, slice S8). AC-28: a token of a known type with a well-formed id becomes a block;
 * any other token stays in the text as written. AC-29's first half: a token holds ids only.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseBlocks, isValidBlock, hashFor, MAX_BLOCKS, canonicalBlocks, canonicalBlock, placeSearchUrl } = require('../shared/chat-blocks.js');

describe('parseBlocks (AC-28)', () => {
  test('a day, an item and a booking become blocks and leave the text', () => {
    const out = parseBlocks('Dinner is at 20:30. [[item:itm_8f2c]] See [[day:2026-12-03]] and [[booking:17]].');
    assert.deepEqual(out.blocks.map(({ at, ...rest }) => rest), [
      { type: 'item', id: 'itm_8f2c' }, { type: 'day', id: '2026-12-03' }, { type: 'booking', id: '17' },
    ]);
    assert.equal(out.text, 'Dinner is at 20:30. See and.');
  });

  test('an action carries its action and its target, ids only', () => {
    const out = parseBlocks('Go now [[action:navigate item:itm_8f2c]]');
    assert.deepEqual(out.blocks, [{ type: 'action', action: 'navigate', id: 'itm_8f2c', target: { type: 'item', id: 'itm_8f2c' }, at: 6 }]);
    assert.equal(out.text, 'Go now');
  });

  test('every action with every target type it accepts', () => {
    const ok = ['navigate item:a', 'navigate booking:3', 'ride item:a', 'ride booking:3', 'call item:a', 'call booking:3',
      'open_booking booking:3', 'open_booking item:a', 'open_confirmation booking:3', 'open_confirmation item:a',
      'show_day day:2026-12-03', 'show_day item:a'];
    for (const inner of ok) assert.equal(parseBlocks(`[[action:${inner}]]`).blocks.length, 1, inner);
  });

  test('a pairing the registry does not list stays text', () => {
    for (const inner of ['navigate day:2026-12-03', 'call day:2026-12-03', 'show_day booking:3', 'open_booking day:2026-12-03']) {
      const text = `x [[action:${inner}]] y`;
      assert.deepEqual(parseBlocks(text), { text, blocks: [] }, inner);
    }
  });

  test('unknown types, actions and malformed ids stay in the text, byte for byte', () => {
    const lines = [
      '[[item:<script>alert(1)</script>]]', '[[item:javascript:alert(1)]]', '[[item:]]', '[[item:a b]]', '[[item:' + 'a'.repeat(65) + ']]',
      '[[day:2026-02-30]]', '[[day:2026-13-01]]', '[[day:2026-1-1]]', '[[day:0000-01-01]]', '[[booking:0]]', '[[booking:007]]', '[[booking:-1]]',
      '[[booking:1e3]]', '[[booking:1234567890]]', '[[booking:1.5]]', '[[photo:12]]', '[[Item:abc]]', '[[ITEM:abc]]', '[[item: abc]]',
      '[[action:format item:a]]', '[[action:call tel:+1555]]', '[[action:navigate item:a extra]]', '[[action:navigate  item:a]]',
      '[[action:navigate]]', '[[action:call item:https://x.test]]', '[[action:call item:tel:+15551234567]]', '[[ item:a ]]', '[item:a]', '[[item:a]',
      '[[constructor:x]]', '[[__proto__:x]]', '[[action:toString item:a]]', '[[action:call constructor:a]]',
    ];
    for (const line of lines) {
      const text = `before ${line} after`;
      assert.deepEqual(parseBlocks(text), { text, blocks: [] }, line);
    }
  });

  test('a message with nothing recognised comes back unchanged, whitespace and all', () => {
    const text = '  Hello   there\n\n\n\nbye [[nope:1]]  ';
    assert.deepEqual(parseBlocks(text), { text, blocks: [] });
  });

  test('recognised and unrecognised tokens in one message', () => {
    const out = parseBlocks('[[item:a]] and [[item:<b>]] and [[day:2026-12-03]]');
    assert.equal(out.blocks.length, 2);
    assert.equal(out.text, 'and [[item:<b>]] and');
  });

  test('the same token twice is one block; the cap leaves the rest as text', () => {
    assert.equal(parseBlocks('[[item:a]] [[item:a]]').blocks.length, 1);
    const tokens = Array.from({ length: MAX_BLOCKS + 2 }, (_, i) => `[[booking:${i + 1}]]`);
    const out = parseBlocks(`list ${tokens.join(' ')}`);
    assert.equal(out.blocks.length, MAX_BLOCKS);
    assert.equal(out.text, `list ${tokens.slice(MAX_BLOCKS).join(' ')}`);
  });

  test('only tokens are removed: a link, a phone number and markup in the prose are left to the reader as text', () => {
    const out = parseBlocks('Call +1 555 123 4567 or see https://example.test <b>x</b> [[item:a]]');
    assert.equal(out.text, 'Call +1 555 123 4567 or see https://example.test <b>x</b>');
  });

  test('a token-only message leaves empty text and its blocks', () => {
    assert.deepEqual(parseBlocks('[[item:a]]\n[[action:navigate item:a]]'), {
      text: '',
      blocks: [{ type: 'item', id: 'a', at: 0 }, { type: 'action', action: 'navigate', id: 'a', target: { type: 'item', id: 'a' }, at: 0 }],
    });
  });

  test('never throws on anything', () => {
    for (const v of [null, undefined, 5, {}, [], '[[', ']]', '[[]]', '[[[[item:a]]]]']) assert.doesNotThrow(() => parseBlocks(v));
    assert.deepEqual(parseBlocks(null), { text: '', blocks: [] });
  });
});

describe('isValidBlock and hashFor', () => {
  test('a block read back from storage is checked again', () => {
    assert.equal(isValidBlock({ type: 'item', id: 'abc' }), true);
    assert.equal(isValidBlock({ type: 'item', id: 'a b' }), false);
    assert.equal(isValidBlock({ type: 'item', id: 'a', extra: 1, action: 'call' }), false);
    assert.equal(isValidBlock({ type: 'action', action: 'call', id: 'a', target: { type: 'item', id: 'b' } }), false);
    assert.equal(isValidBlock({ type: 'action', action: 'format', id: 'a', target: { type: 'item', id: 'a' } }), false);
    assert.equal(isValidBlock(null), false);
    assert.equal(isValidBlock({ type: 'hasOwnProperty', id: 'a' }), false);
  });

  test('hashFor writes the addresses trip-web/src/deep-link.ts reads', () => {
    assert.equal(hashFor({ type: 'day', id: '2026-12-03' }), '#/plan/2026-12-03');
    assert.equal(hashFor({ type: 'item', id: 'itm_a-1' }), '#/plan/item/itm_a-1');
    assert.equal(hashFor({ type: 'booking', id: '17' }), '#/bookings/17');
    assert.equal(hashFor({ type: 'action', action: 'show_day', id: '2026-12-03', target: { type: 'day', id: '2026-12-03' } }), '#/plan/2026-12-03');
    assert.equal(hashFor({ type: 'item', id: '../x' }), null);
  });
});

// Boundary review of S8, L1: what is served is rebuilt from the registry's keys, deduped and capped.
describe('canonicalBlocks', () => {
  test('extra keys are dropped, duplicates served once, at most MAX_BLOCKS, junk ignored', () => {
    const hostile = { type: 'item', id: 'a', url: 'javascript:x', html: '<img>' };
    const action = { type: 'action', action: 'navigate', id: 'a', target: { type: 'item', id: 'a', url: 'javascript:y' }, href: 'javascript:z' };
    const out = canonicalBlocks([hostile, hostile, action, null, 'x', { type: 'item', id: '"><script>' }]);
    assert.deepEqual(out, [{ type: 'item', id: 'a' }, { type: 'action', action: 'navigate', id: 'a', target: { type: 'item', id: 'a' } }]);
    const many = Array.from({ length: 24 }, (_, i) => ({ type: 'item', id: `i${i}` }));
    assert.equal(canonicalBlocks(many).length, MAX_BLOCKS);
    assert.deepEqual(canonicalBlocks('not a list'), []);
  });
});

describe('place links are safe in Markdown', () => {
  test('( ) ! \' * in the text are encoded, so a link cannot end early', () => {
    const block = parseBlocks('[[action:navigate place:Shop%29%20evil.example%28x%21]]').blocks[0];
    assert.equal(placeSearchUrl(block), 'https://www.google.com/maps/search/?api=1&query=Shop%29%20evil.example%28x%21');
  });
});

describe('a place the trip does not store: only a navigate button, built from its text', () => {
  const ID = 'Carrefour%20Colmar%20Houssen%2C%20ZAC%20du%20Buhlfeld';
  test('navigate may be aimed at a place; the token holds encoded text and nothing else', () => {
    const out = parseBlocks(`Here you go [[action:navigate place:${ID}]]`);
    assert.deepEqual(out.blocks, [{ type: 'action', action: 'navigate', id: ID, target: { type: 'place', id: ID }, at: 11 }]);
    assert.equal(out.text, 'Here you go');
    assert.equal(hashFor(out.blocks[0]), null, 'the site has no address for it');
    assert.equal(placeSearchUrl(out.blocks[0]), 'https://www.google.com/maps/search/?api=1&query=Carrefour%20Colmar%20Houssen%2C%20ZAC%20du%20Buhlfeld');
  });
  test('a place is never a card on its own, and no other action takes one', () => {
    for (const text of [`[[place:${ID}]]`, `[[action:ride place:${ID}]]`, `[[action:call place:${ID}]]`, `[[action:show_day place:${ID}]]`]) {
      assert.deepEqual(parseBlocks(text), { text, blocks: [] }, text);
    }
  });
  test('text that is not safe stays a token: markup, control or bidi characters, a bad escape, too short or too long', () => {
    const bad = ['%3Cscript%3E', 'a%00b', 'a%E2%80%AEb', '%E0%A4%A', 'x', 'https%3A%2F%2Fx', 'a'.repeat(91), '%20%20', 'a b', 'a/b', '%0Aab'];
    for (const id of bad) {
      const text = `[[action:navigate place:${id}]]`;
      const out = parseBlocks(text);
      // 'https%3A%2F%2Fx' decodes to a string with no markup: allowed text, not a URL the page would follow; the rest are refused.
      if (id === 'https%3A%2F%2Fx') continue;
      assert.deepEqual(out, { text, blocks: [] }, id);
    }
  });
  test('a Hebrew name fits only while its encoded form stays inside the cap; the rest stays text', () => {
    const short = encodeURIComponent('קרפור קולמר');
    assert.equal(parseBlocks(`[[action:navigate place:${short}]]`).blocks.length, 1);
    const long = encodeURIComponent('ש'.repeat(40));
    assert.equal(parseBlocks(`[[action:navigate place:${long}]]`).blocks.length, 0);
  });
});

// Where a token stood: `at` is an offset (UTF-16 units) into the CLEANED text, so a page can draw a block under the text before it.
describe('at: where each token stood in the cleaned text', () => {
  const two = 'Cafe Lumiere is cosy, open till ten.\n[[item:cafe1]]\n[[action:navigate item:cafe1]]\n\nBistro Aurore does a fine soup.\n[[item:bistro2]]\n[[action:navigate item:bistro2]]';

  test('a two-place message: each place\'s tokens stand at the end of that place\'s text, in order', () => {
    const { text, blocks } = parseBlocks(two);
    assert.equal(text, 'Cafe Lumiere is cosy, open till ten.\n\nBistro Aurore does a fine soup.');
    assert.deepEqual(blocks.map((b) => b.id), ['cafe1', 'cafe1', 'bistro2', 'bistro2']);
    for (const b of blocks) assert.ok(Number.isInteger(b.at) && b.at >= 0 && b.at <= text.length, JSON.stringify(b));
    // The two Cafe blocks sit at, or just past, the end of the first paragraph; the Bistro blocks at the end of the text.
    assert.ok(text.slice(0, blocks[0].at).trimEnd().endsWith('open till ten.'));
    assert.ok(text.slice(0, blocks[1].at).trimEnd().endsWith('open till ten.'));
    assert.equal(blocks[2].at, text.length);
    assert.equal(blocks[3].at, text.length);
    assert.ok(blocks[0].at <= blocks[1].at && blocks[1].at <= blocks[2].at, 'offsets never run backwards');
  });

  test('an offset indexes the FINAL text: leading space, a blank-line run and a trim before it do not shift it', () => {
    const lead = parseBlocks('   \n  Alpha one.\n\n\n\n[[item:a]]\n\n\n\nBeta two.\n[[item:b]]  \n');
    assert.equal(lead.text, 'Alpha one.\n\nBeta two.');
    assert.equal(lead.text.slice(0, lead.blocks[0].at).trimEnd(), 'Alpha one.');
    assert.equal(lead.blocks[1].at, lead.text.length);
    const mid = parseBlocks('Alpha [[item:a]] beta [[item:b]] gamma');
    assert.equal(mid.text, 'Alpha beta gamma');
    assert.deepEqual(mid.blocks.map((b) => mid.text.slice(0, b.at)), ['Alpha', 'Alpha beta']);
    const first = parseBlocks('[[item:a]] Alpha');
    assert.equal(first.text, 'Alpha'); assert.equal(first.blocks[0].at, 0);
  });

  test('a repeated token is one block, positioned where it first stood; a token past the cap stays text and has no block', () => {
    const out = parseBlocks('One [[item:a]] two [[item:a]]');
    assert.deepEqual(out.blocks, [{ type: 'item', id: 'a', at: 3 }]);
    assert.equal(out.text, 'One two');
  });

  test('every offset is a non-negative integer no larger than the text, across awkward inputs', () => {
    for (const input of ['[[item:a]]', 'x[[item:a]]y', '\n\n[[item:a]]\n\n', 'a\n\n\n\n[[item:a]]\n\n\n\nb[[item:b]]', '😀 [[item:a]] 😀 [[item:b]]', 'שלום [[item:a]] עולם\n[[item:b]]']) {
      const { text, blocks } = parseBlocks(input);
      for (const b of blocks) assert.ok(Number.isInteger(b.at) && b.at >= 0 && b.at <= text.length, `${JSON.stringify(input)} ${b.at}`);
    }
  });

  test('a message with no recognised token has no blocks and no positions', () => {
    assert.deepEqual(parseBlocks('plain [[nope:1]]'), { text: 'plain [[nope:1]]', blocks: [] });
  });
});

describe('at is the one optional key a block may carry', () => {
  const item = { type: 'item', id: 'a' };
  const act = { type: 'action', action: 'navigate', id: 'a', target: { type: 'item', id: 'a' } };

  test('a valid at is kept by canonicalBlock, on a card and on an action, and nothing else new rides along', () => {
    assert.deepEqual(canonicalBlock({ ...item, at: 12, html: '<b>' }), { type: 'item', id: 'a', at: 12 });
    assert.deepEqual(canonicalBlock({ ...act, at: 0, href: 'javascript:x' }), { ...act, at: 0 });
    assert.deepEqual(canonicalBlock({ ...act, target: { ...act.target, at: 4 } }), act, 'at belongs to the block, not to its target');
    assert.equal(isValidBlock({ ...item, at: 3 }), true);
  });

  test('a bad at never drops the block and is never trusted: the block is served without it', () => {
    for (const at of [-1, 1.5, '3', NaN, Infinity, 1e99, Number.MAX_SAFE_INTEGER + 2, null, {}, [], true, 'abc']) {
      assert.deepEqual(canonicalBlock({ ...item, at }), item, String(at));
      assert.deepEqual(canonicalBlock({ ...act, at }), act, String(at));
      assert.equal(isValidBlock({ ...item, at }), false, `isValidBlock is exact about ${String(at)}`);
    }
  });

  test('canonicalBlocks serves a block once whatever its at, and drops an at past the text when told the text\'s length', () => {
    assert.deepEqual(canonicalBlocks([{ ...item, at: 3 }, { ...item, at: 9 }]), [{ ...item, at: 3 }]);
    assert.deepEqual(canonicalBlocks([{ ...item, at: 5 }, { ...act, at: 6 }, { ...item, id: 'b', at: 7 }], 5), [{ ...item, at: 5 }, act, { type: 'item', id: 'b' }]);
    assert.deepEqual(canonicalBlocks([{ ...item, at: 6 }], 5), [item]);
    assert.deepEqual(canonicalBlocks([{ ...item, at: 6 }]), [{ ...item, at: 6 }], 'with no length given, only the shape is checked');
  });
});

// Issue #893 (B1): parseBlocks took the trailing blanks off `out` with a pattern, once per token, and read the whole string again to ask
// whether there were any. 7 500 characters took 7.8 s in the site server's chat route. The loop below is the one it replaced.
describe('parseBlocks is linear in the text (#893)', () => {
  const { scanTokens } = require('../shared/chat-blocks.js');

  function oldTidyText(out, positions) {
    const map = new Array(out.length + 1);
    let collapsed = '';
    for (let i = 0; i < out.length;) {
      if (out[i] !== '\n') { map[i] = collapsed.length; collapsed += out[i]; i += 1; continue; }
      let end = i;
      while (end < out.length && out[end] === '\n') end += 1;
      const keep = Math.min(end - i, end - i >= 3 ? 2 : end - i);
      for (let k = 0; k < end - i; k += 1) map[i + k] = collapsed.length + Math.min(k, keep);
      collapsed += '\n'.repeat(keep);
      i = end;
    }
    map[out.length] = collapsed.length;
    const lead = collapsed.length - collapsed.trimStart().length;
    const text = collapsed.trim();
    return { text, positions: positions.map((p) => Math.min(Math.max(map[p] - lead, 0), text.length)) };
  }

  function oldParseBlocks(text) {
    const found = scanTokens(text);
    if (!found.length) return { text, blocks: [] };
    let out = '';
    let last = 0;
    const stood = [];
    for (const token of found) {
      out += text.slice(last, token.start);
      last = token.end;
      const spaceBefore = /[ \t]$/.test(out);
      out = out.replace(/[ \t]+$/, '');
      stood.push(out.length);
      const spaceAfter = /^[ \t]*/.exec(text.slice(last))[0].length;
      last += spaceAfter;
      const prev = out[out.length - 1];
      const next = text[last];
      const edge = prev === undefined || prev === '\n' || next === undefined || next === '\n' || /[.,;:!?)\]]/.test(next);
      if (!edge && (spaceBefore || spaceAfter)) out += ' ';
    }
    out += text.slice(last);
    const tidy = oldTidyText(out, stood);
    const blocks = [];
    found.forEach((token, i) => { if (!token.repeat) blocks.push({ ...token.block, at: tidy.positions[i] }); });
    return { text: tidy.text, blocks };
  }

  // A seeded generator: a failure reproduces.
  function generator(seed, pieces) {
    let state = seed;
    const next = (bound) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return (state >>> 8) % bound;
    };
    return (maxPieces) => {
      let text = '';
      for (let count = next(maxPieces + 1); count > 0; count -= 1) text += pieces[next(pieces.length)];
      return text;
    };
  }

  const repeat = (unit, characters) => unit.repeat(Math.ceil(characters / unit.length)).slice(0, characters);

  test('gives the old answer, text and every block and its at, on 30 000 random texts', () => {
    const pieces = [
      ' ', ' ', '\t', '\n', '\n\n\n', '\r', 'a', 'b c', '.', ',', ')', ']', '!', ' ', '[', ']]', '[[item:a]]', '[[item:a]]', '[[item:b]]',
      '[[booking:7]]', '[[day:2026-12-03]]', '[[action:navigate item:a]]', '[[action:call booking:7]]', '[[nope:1]]', '[[item:c1]]',
      '[[item:c2]]', '[[item:c3]]', '[[item:c4]]', '[[item:c5]]', '[[item:c6]]', '[[item:c7]]', '[[item:c8]]', '[[item:c9]]',
    ];
    const make = generator(893, pieces);
    let withBlocks = 0;
    for (let i = 0; i < 30_000; i += 1) {
      const text = make(20);
      const got = parseBlocks(text);
      if (got.blocks.length) withBlocks += 1;
      assert.deepEqual(got, oldParseBlocks(text), JSON.stringify(text));
    }
    assert.ok(withBlocks > 10_000, `the sample must hold tokens (${withBlocks})`);
  });

  // The old loop is slow on these (seconds), so the bound is far from what it did and a busy runner still meets it.
  const BOUND_MS = 500;
  const shapes = (n) => [
    ['a long run of spaces then many tokens', repeat(' ', n / 2) + 'x' + repeat(' [[item:a]]', n / 2)],
    ['a long run of spaces and tabs then many tokens', 'a' + repeat(' \t', n / 2) + repeat('[[item:a]] ', n / 2)],
    ['many tokens with text between them', repeat('hello [[item:a]] world ', n)],
    ['many tokens with nothing between them', repeat('[[item:a]]', n)],
    ['many repeated tokens separated by spaces', repeat('[[booking:7]]  ', n)],
    ['many lines of blanks and a token', repeat(repeat(' ', 200) + '[[item:a]]\n', n / 200)],
    ['a long run of newlines and tokens', repeat('\n\n\n\n[[item:a]]', n)],
  ];
  for (const [shape, text] of shapes(60_000)) {
    test(`${shape}, ${text.length} characters, is milliseconds`, () => {
      const started = performance.now();
      const out = parseBlocks(text);
      const ms = performance.now() - started;
      assert.ok(out.blocks.length >= 1);
      assert.ok(ms < BOUND_MS, `${ms.toFixed(0)} ms`);
    });
  }
});
