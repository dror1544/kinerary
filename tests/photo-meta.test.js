/**
 * photo-meta.test.js: what a photo says about itself (its own GPS and day) and the city name made from it.
 * The JPEGs are built here from a few bytes and an EXIF block (hard rule 3: no binaries in git).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { jpegWith } from './helpers/exif-jpeg.js';

const require = createRequire(import.meta.url);
const { readPhotoMeta, createPlaceLookup, stripJpegLocation } = require('../server/photo-meta.js');

describe('readPhotoMeta', () => {
  test("a phone photo's own GPS point and day are read (Strasbourg, 3 December)", () => {
    const meta = readPhotoMeta(jpegWith({ lat: 48.5734, lng: 7.7521, taken: '2026:12:03 14:20:05' }));
    assert.ok(Math.abs(meta.lat - 48.5734) < 0.0005 && Math.abs(meta.lng - 7.7521) < 0.0005, JSON.stringify(meta));
    assert.equal(meta.takenDay, '2026-12-03');
    assert.equal(meta.takenAt, '2026-12-03T14:20:05');
    assert.match(meta.sha256, /^[0-9a-f]{64}$/);
  });

  test('west and south are negative, and a big-endian file reads the same', () => {
    const a = readPhotoMeta(jpegWith({ lat: -33.8688, lng: -70.6693, taken: '2026:01:02 03:04:05' }));
    assert.ok(a.lat < 0 && a.lng < 0, JSON.stringify(a));
    const b = readPhotoMeta(jpegWith({ lat: 48.5734, lng: 7.7521, taken: '2026:12:03 14:20:05', big: true }));
    assert.ok(Math.abs(b.lat - 48.5734) < 0.0005 && b.takenDay === '2026-12-03', JSON.stringify(b));
  });

  test('time alone and GPS alone each work; no EXIF, a PNG, empty bytes and garbage give a hash and nothing else', () => {
    assert.equal(readPhotoMeta(jpegWith({ taken: '2026:12:03 14:20:05' })).lat, undefined);
    assert.equal(readPhotoMeta(jpegWith({ lat: 48.5, lng: 7.7 })).takenDay, undefined);
    for (const bytes of [Buffer.from([0xff, 0xd8, 0xff, 0xd9]), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(40)]), Buffer.alloc(0), Buffer.from('not an image')]) {
      const meta = readPhotoMeta(bytes);
      assert.deepEqual(Object.keys(meta), ['sha256']);
    }
  });

  test('a camera with no fix (0,0), an out-of-range point, a malformed date and a truncated or hostile file are no place and never an exception', () => {
    assert.equal(readPhotoMeta(jpegWith({ lat: 0, lng: 0 })).lat, undefined, '(0,0) is no fix');
    assert.equal(readPhotoMeta(jpegWith({ lat: 95, lng: 10 })).lat, undefined);
    assert.equal(readPhotoMeta(jpegWith({ taken: '2026:13:45 00:00:00' })).takenDay, undefined);
    const good = jpegWith({ lat: 48.5734, lng: 7.7521, taken: '2026:12:03 14:20:05' });
    for (let cut = 4; cut < good.length; cut += 7) assert.doesNotThrow(() => readPhotoMeta(good.subarray(0, cut)), `cut at ${cut}`);
    const hostile = Buffer.from(good);
    hostile.writeUInt32LE(0xfffffff0, 12 + 4 + 6 + 4 + 2 + 8 + 4 - 4); // an offset far outside the block
    assert.doesNotThrow(() => readPhotoMeta(hostile));
  });

  test('the same bytes always have the same hash, different bytes do not, and nothing but the hash, the point and the day is returned', () => {
    const a = jpegWith({ lat: 48.5, lng: 7.7, taken: '2026:12:03 14:20:05' });
    assert.equal(readPhotoMeta(a).sha256, readPhotoMeta(Buffer.from(a)).sha256);
    assert.notEqual(readPhotoMeta(a).sha256, readPhotoMeta(jpegWith({ lat: 48.5, lng: 7.7, taken: '2026:12:03 14:20:06' })).sha256);
    assert.deepEqual(Object.keys(readPhotoMeta(a)).sort(), ['lat', 'lng', 'sha256', 'takenAt', 'takenDay']);
  });
});

describe('createPlaceLookup', () => {
  const answer = (address) => async () => ({ ok: true, json: async () => ({ address }) });

  test('the city of a point, from a rounded point only; the request names no trip, person or photo; one answer is remembered', async () => {
    const seen = [];
    const lookup = createPlaceLookup({ fetchImpl: async (url, init) => { seen.push({ url: String(url), init }); return { ok: true, json: async () => ({ address: { city: 'Strasbourg', country: 'France' } }) }; }, minGapMs: 0 });
    assert.equal(await lookup(48.57342, 7.75213), 'Strasbourg');
    assert.equal(await lookup(48.57349, 7.75219), 'Strasbourg');
    assert.equal(seen.length, 1, 'the same kilometre is asked once');
    assert.match(seen[0].url, /lat=48\.57&lon=7\.75/, 'rounded to about a kilometre');
    assert.match(seen[0].url, /zoom=10/, 'city level');
    assert.equal(seen[0].init.headers['user-agent'], 'kinerary-trip-site/1.0', 'a generic client name');
    assert.ok(!/48\.5734|7\.7521/.test(seen[0].url), 'the exact point never leaves the site');
  });

  test('a town, a village or a county stands in for a missing city; an answer with no name, a failure and a bad status are no name', async () => {
    assert.equal(await createPlaceLookup({ fetchImpl: answer({ town: 'Colmar' }), minGapMs: 0 })(48.08, 7.36), 'Colmar');
    assert.equal(await createPlaceLookup({ fetchImpl: answer({ village: 'Eguisheim' }), minGapMs: 0 })(48.04, 7.30), 'Eguisheim');
    assert.equal(await createPlaceLookup({ fetchImpl: answer({ country: 'France' }), minGapMs: 0 })(1, 1), null);
    assert.equal(await createPlaceLookup({ fetchImpl: async () => { throw new Error('offline'); }, minGapMs: 0 })(48, 7), null);
    assert.equal(await createPlaceLookup({ fetchImpl: async () => ({ ok: false }), minGapMs: 0 })(48, 7), null);
    assert.equal(await createPlaceLookup({ fetchImpl: async () => ({ ok: true, json: async () => { throw new Error('not json'); } }), minGapMs: 0 })(48, 7), null);
  });

  test('a failure is asked again next time; calls are queued at least a gap apart; disabled never calls out; markup in a name is stripped', async () => {
    let calls = 0;
    const flaky = createPlaceLookup({ fetchImpl: async () => { calls += 1; if (calls === 1) throw new Error('timeout'); return { ok: true, json: async () => ({ address: { city: 'Basel' } }) }; }, minGapMs: 0 });
    assert.equal(await flaky(47.55, 7.59), null);
    assert.equal(await flaky(47.55, 7.59), 'Basel');

    let clock = 0; const times = [];
    const gapped = createPlaceLookup({ fetchImpl: async () => { times.push(clock); return { ok: true, json: async () => ({ address: { city: `C${times.length}` } }) }; }, minGapMs: 1100, now: () => clock, sleep: async (ms) => { clock += ms; } });
    await Promise.all([gapped(10, 10), gapped(20, 20), gapped(30, 30)]);
    assert.ok(times[1] - times[0] >= 1100 && times[2] - times[1] >= 1100, JSON.stringify(times));

    let touched = false;
    const off = createPlaceLookup({ fetchImpl: async () => { touched = true; return { ok: true, json: async () => ({}) }; }, enabled: false });
    assert.equal(await off(48, 7), null);
    assert.equal(touched, false);

    const dirty = createPlaceLookup({ fetchImpl: answer({ city: '<b>Strasbourg</b>‮' }), minGapMs: 0 });
    assert.equal(await dirty(48.6, 7.8), 'bStrasbourg/b');
    for (const bad of [[NaN, 1], [91, 0], [0, 181], ['a', 'b']]) assert.equal(await createPlaceLookup({ fetchImpl: answer({ city: 'X' }), minGapMs: 0 })(...bad), null);
  });
});

describe('stripJpegLocation', () => {
  test('a JPEG loses its EXIF block and with it the position; a file that is not a JPEG comes back as it was', () => {
    const image = jpegWith({ lat: 48.58392, lng: 7.74554, taken: '2026:12:02 10:00:00' });
    assert.ok(Number.isFinite(readPhotoMeta(image).lat));
    const { bytes, stripped } = stripJpegLocation(image);
    assert.equal(stripped, true);
    assert.equal(readPhotoMeta(bytes).lat, undefined);
    assert.equal(bytes[0], 0xff); assert.equal(bytes[1], 0xd8);
    const png = Buffer.from('89504e470d0a1a0a0000', 'hex');
    assert.deepEqual(stripJpegLocation(png), { bytes: png, stripped: false });
    assert.equal(stripJpegLocation(image.subarray(0, 12)).stripped, false);
  });
});
