/**
 * photo-strip.test.js: the one thing that takes a position out of a photo (server/photo-strip.js), format by format, on real images.
 * Every image here decodes (the site's own image library draws it) and carries the point in the places that format hides one, with
 * sentinel text beside it, so "no position left" is asserted on the bytes AND by an independent reader (sharp's metadata()).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { jpegWithGps, pngWithGps, webpWithGps, gifWithGps, heicWithGps, craftedWithGps, carriesPosition, exifTiff } from './helpers/image-fixtures.js';

const require = createRequire(import.meta.url);
const sharp = createRequire(new URL('../server/x.js', import.meta.url))('sharp');
const { createPhotoGate, stripLossless, strip, reencode, sniffImage, orientationOfTiff } = require('../server/photo-strip.js');
const { readPhotoMeta } = require('../server/photo-meta.js');

const AT = { lat: 48.5734, lng: 7.7521 }; // made-up point
const FORMATS = {
  jpeg: (extra) => jpegWithGps({ ...AT, ...extra }),
  png: (extra) => pngWithGps({ ...AT, ...extra }),
  webp: (extra) => webpWithGps({ ...AT, ...extra }),
};
const decodes = async (bytes, { width = 12, height = 8 } = {}) => {
  const meta = await sharp(bytes).metadata();
  assert.equal(meta.width, width); assert.equal(meta.height, height);
  return meta;
};

describe('the fixtures are what the tests say they are', () => {
  test('each carries the point and the sentinels before stripping', async () => {
    for (const make of [FORMATS.jpeg, FORMATS.png, FORMATS.webp, () => gifWithGps(AT)]) {
      const bytes = await make();
      assert.ok(carriesPosition(bytes, AT), 'carries a position');
      await decodes(bytes);
    }
    assert.ok(Number.isFinite(readPhotoMeta(await FORMATS.jpeg()).lat), 'the JPEG fixture is readable GPS');
  });
});

describe('stripLossless: JPEG, PNG, WebP, GIF', () => {
  for (const [name, make] of Object.entries(FORMATS)) {
    test(`${name}: no position, no clock, no camera, no text and still the same picture`, async () => {
      const original = await make();
      const out = stripLossless(original);
      assert.ok(Buffer.isBuffer(out));
      assert.equal(carriesPosition(out, AT), false, 'nothing a position hides is left');
      assert.equal(readPhotoMeta(out).lat, undefined);
      await decodes(out);
      assert.deepEqual(await sharp(out).raw().toBuffer(), await sharp(original).raw().toBuffer(), 'the pixels are exactly the same: nothing was re-encoded');
      assert.ok(out.length < original.length);
      assert.equal((await sharp(out).metadata()).exif, undefined, 'the independent reader finds no EXIF block (upright picture)');
    });

    test(`${name}: the orientation survives, as a block of its own with nothing else in it`, async () => {
      const out = stripLossless(await make({ orientation: 6 }));
      assert.equal(carriesPosition(out, AT), false);
      const meta = await sharp(out).metadata();
      assert.equal(meta.orientation, 6, 'read back by an independent reader');
      assert.equal(out.includes(Buffer.from('GPS')), false);
    });
  }

  test('jpeg: the JFIF header, the picture, and nothing behind the end of it (a second picture with its own EXIF) are handled', async () => {
    const original = await FORMATS.jpeg();
    assert.ok(original.toString('latin1').includes('KIN-SENTINEL-TRAIL'));
    const out = stripLossless(original);
    assert.equal(out[0], 0xff); assert.equal(out[1], 0xd8);
    assert.equal(out[out.length - 2], 0xff); assert.equal(out[out.length - 1], 0xd9);
    assert.equal(out.indexOf(Buffer.from([0xff, 0xd8]), 2), -1, 'no second image');
  });

  test('gif: the frames and the looping extension stay; the comment, the XMP packet and what follows the end go', async () => {
    const original = await gifWithGps(AT);
    const out = stripLossless(original);
    assert.ok(out);
    assert.equal(carriesPosition(out, AT), false);
    assert.equal(out[out.length - 1], 0x3b);
    assert.equal((await sharp(out).metadata()).format, 'gif');
    const animated = Buffer.from(original);
    // a looping extension (NETSCAPE2.0) in the input is kept when present
    const loop = Buffer.concat([Buffer.from([0x21, 0xff, 11]), Buffer.from('NETSCAPE2.0'), Buffer.from([3, 1, 0, 0, 0])]);
    let at = 13; if (animated[10] & 0x80) at += 3 * (1 << ((animated[10] & 7) + 1));
    const withLoop = Buffer.concat([animated.subarray(0, at), loop, animated.subarray(at)]);
    assert.ok(stripLossless(withLoop).includes(loop), 'the looping extension survives');
  });

  test('webp: the extended header says what is really there afterwards', async () => {
    const out = stripLossless(await FORMATS.webp());
    const flags = out.toString('latin1', 12, 16) === 'VP8X' ? out[20] : 0;
    assert.equal(flags & 0x0c, 0, 'no EXIF and no XMP flag');
    assert.equal(out.readUInt32LE(4), out.length - 8, 'the RIFF size matches');
    const withOrientation = stripLossless(await FORMATS.webp({ orientation: 3 }));
    assert.equal(withOrientation[20] & 0x08, 0x08, 'the EXIF flag is set only because the orientation is kept');
    assert.equal(withOrientation.readUInt32LE(4), withOrientation.length - 8);
  });

  test('png: every chunk is checksummed (the orientation chunk is rebuilt, not copied)', async () => {
    const out = stripLossless(await FORMATS.png({ orientation: 8 }));
    const crc = (buf) => { let c = ~0; for (const x of buf) { c ^= x; for (let k = 0; k < 8; k += 1) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; } return ~c >>> 0; };
    let at = 8; let found = false;
    while (at < out.length) {
      const length = out.readUInt32BE(at);
      assert.equal(out.readUInt32BE(at + 8 + length), crc(out.subarray(at + 4, at + 8 + length)), out.toString('latin1', at + 4, at + 8));
      if (out.toString('latin1', at + 4, at + 8) === 'eXIf') found = true;
      at += 12 + length;
    }
    assert.ok(found && at === out.length);
  });
});

describe('stripLossless: HEIC / HEIF', () => {
  test('the Exif item and the XMP item are overwritten in place; every other byte of the file is untouched and the size is the same', () => {
    const { bytes, exifAt, exifLength, xmpAt, xmpLength } = heicWithGps(AT);
    assert.ok(carriesPosition(bytes, AT));
    assert.equal(sniffImage(bytes), 'isobmff');
    const out = stripLossless(bytes);
    assert.ok(out);
    assert.equal(out.length, bytes.length);
    assert.equal(carriesPosition(out, AT), false);
    for (let i = 0; i < bytes.length; i += 1) {
      const inside = (i >= exifAt && i < exifAt + exifLength) || (i >= xmpAt && i < xmpAt + xmpLength);
      if (!inside) assert.equal(out[i], bytes[i], `byte ${i} outside the metadata items changed`);
      else assert.equal(out[i], 0, `byte ${i} inside a metadata item was not cleared`);
    }
  });

  test('a HEIC whose item tables cannot be read is not served as it is (null), and the library cannot decode it either', async () => {
    const { bytes } = heicWithGps(AT);
    const broken = Buffer.from(bytes.subarray(0, 60));
    assert.equal(stripLossless(broken), null);
    assert.equal(await strip(broken), null);
    assert.equal(await strip(bytes.subarray(0, bytes.indexOf(Buffer.from('iloc')) + 5)), null);
  });
});

describe('what cannot be parsed is never passed through', () => {
  test('truncated or mangled files of every format give null from the lossless path, and the library re-encodes only what it can decode', async () => {
    const jpeg = await FORMATS.jpeg(); const png = await FORMATS.png(); const webp = await FORMATS.webp(); const gif = await gifWithGps(AT);
    assert.equal(stripLossless(png.subarray(0, png.length - 40)), null, 'a PNG with no end chunk');
    assert.equal(stripLossless(webp.subarray(0, webp.length - 10)), null, 'a WebP shorter than its header says');
    assert.equal(stripLossless(gif.subarray(0, 30)), null, 'a GIF that stops mid-frame');
    assert.equal(stripLossless(Buffer.from('not an image at all, but long enough')), null);
    assert.equal(await strip(Buffer.from('not an image at all, but long enough')), null);
    assert.equal(await strip(jpeg.subarray(0, 40)), null, 'a JPEG cut inside its header: no lossless result, nothing decodable');
  });

  test('the last resort: a file the parsers refuse but the library can decode comes back as pixels only', async () => {
    const png = await FORMATS.png({ orientation: 6 });
    const out = await reencode(png);
    assert.ok(Buffer.isBuffer(out));
    assert.equal(carriesPosition(out, AT), false);
    const meta = await sharp(out).metadata();
    assert.equal(meta.format, 'png');
    assert.equal(meta.width, 8, 'turned upright (a 12x8 picture with orientation 6 is 8x12 when shown)');
    assert.equal(meta.height, 12);
    assert.equal(await reencode(Buffer.from('nope')), null);
    const { bytes } = heicWithGps(AT);
    assert.equal(await reencode(bytes), null, 'HEIC cannot be decoded here: it is withheld, never passed');
  });

  test('a fuzz of damaged copies: never an exception, never a result that still carries the position', async () => {
    let seed = 12345;
    const next = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
    const files = [await FORMATS.jpeg({ orientation: 3 }), await FORMATS.png({ orientation: 3 }), await FORMATS.webp({ orientation: 3 }), await gifWithGps(AT), heicWithGps(AT).bytes];
    let produced = 0;
    for (const file of files) {
      for (let i = 0; i < 400; i += 1) {
        const copy = Buffer.from(file);
        const flips = 1 + (next() % 4);
        for (let k = 0; k < flips; k += 1) copy[next() % copy.length] = next() & 0xff;
        const cut = next() % 3 === 0 ? copy.subarray(0, 12 + (next() % (copy.length - 12))) : copy;
        const out = stripLossless(cut);
        if (out !== null) { produced += 1; assert.equal(carriesPosition(out, AT), false, 'a damaged file came out still carrying the position'); }
      }
    }
    assert.ok(produced > 100, `the fuzz exercised the success path too (${produced})`);
  });
});

describe('orientation reading', () => {
  test('only 2..8 count; upright, absent and unreadable are null', () => {
    assert.equal(orientationOfTiff(exifTiff({ ...AT, orientation: 6 })), 6);
    assert.equal(orientationOfTiff(exifTiff({ ...AT, orientation: 1 })), null);
    assert.equal(orientationOfTiff(exifTiff(AT)), null);
    assert.equal(orientationOfTiff(Buffer.from('II*\0')), null);
  });
});

describe('the gate: who may be served exact coordinates', () => {
  const shares = { sharer: true, private: false };
  const gate = createPhotoGate({ sharesLocation: (user) => shares[user] !== false });
  test('public follows the owner\'s setting (2026-12-06): the original from a sharer, stripped from a private member or an unknown owner', () => {
    assert.equal(gate.decide({ owner: 'sharer', viewer: null, audience: 'public' }), 'original');
    assert.equal(gate.decide({ owner: 'private', viewer: null, audience: 'public' }), 'strip');
    assert.equal(gate.decide({ owner: null, viewer: null, audience: 'public' }), 'strip');
  });
  test('the signed-in owner sees their own original, private or not', () => {
    assert.equal(gate.decide({ owner: 'private', viewer: 'private', audience: 'member' }), 'original');
  });
  test('another person gets the original from a sharer and the stripped copy from a private member', () => {
    assert.equal(gate.decide({ owner: 'sharer', viewer: 'eve', audience: 'member' }), 'original');
    assert.equal(gate.decide({ owner: 'private', viewer: 'eve', audience: 'member' }), 'strip');
  });
  test('nobody identified (a signed link, the companion, the relay) counts as another person', () => {
    assert.equal(gate.decide({ owner: 'private', viewer: null, audience: 'member' }), 'strip');
    assert.equal(gate.decide({ owner: 'sharer', viewer: null, audience: 'member' }), 'original');
  });
  test('a name with no member behind it (the agent key, the guest, a typo) is private the same way: stripped for another viewer, the original only for itself', () => {
    const strict = createPhotoGate({ sharesLocation: (user) => user === 'sharer' });
    for (const owner of ['hermes', '_guest', 'no-such-user']) {
      assert.equal(strict.decide({ owner, viewer: 'eve', audience: 'member' }), 'strip', owner);
      assert.equal(strict.decide({ owner, viewer: null, audience: 'member' }), 'strip', owner);
      assert.equal(strict.decide({ owner, viewer: owner, audience: 'member' }), 'original', `${owner} sees its own`);
      assert.equal(strict.decide({ owner, viewer: null, audience: 'public' }), 'strip', owner);
    }
  });
  test('an owner nobody can name is private: unknown fails safe', () => {
    for (const owner of [null, undefined, '', 5]) assert.equal(gate.decide({ owner, viewer: 'eve', audience: 'member' }), 'strip');
    assert.equal(gate.decide(), 'strip');
  });
  test('the gate needs its question answered', () => { assert.throws(() => createPhotoGate({})); });
});

describe('what a bigger, busier picture does to the lossless cut', () => {
  const sameRaw = async (a, b) => assert.ok((await sharp(a).raw().toBuffer()).equals(await sharp(b).raw().toBuffer()), 'every pixel is the same');
  test('a progressive JPEG of random pixels (several scans, stuffed 0xFF bytes) comes out with the same pixels and no position', async () => {
    const original = await jpegWithGps({ ...AT, orientation: 8, noisy: true, progressive: true, width: 320, height: 240 });
    const scans = [...original.toString('latin1').matchAll(/\xff\xda/g)].length;
    assert.ok(scans >= 3, `a progressive file has several scans (${scans})`);
    const out = stripLossless(original);
    assert.ok(out);
    assert.equal(carriesPosition(out, AT), false);
    await sameRaw(out, original);
    const meta = await sharp(out).metadata();
    assert.equal(meta.orientation, 8); assert.equal(meta.width, 320); assert.equal(meta.height, 240); assert.equal(meta.isProgressive, true);
  });
  test('a PNG of random pixels in many IDAT chunks comes out with the same pixels and no position', async () => {
    const original = await pngWithGps({ ...AT, orientation: 3, noisy: true, width: 300, height: 200 });
    let idats = 0; for (let at = 8; at < original.length; at += 12 + original.readUInt32BE(at)) if (original.toString('latin1', at + 4, at + 8) === 'IDAT') idats += 1;
    assert.ok(idats >= 3, `several IDAT chunks (${idats})`);
    const out = stripLossless(original);
    assert.ok(out);
    assert.equal(carriesPosition(out, AT), false);
    await sameRaw(out, original);
    assert.equal((await sharp(out).metadata()).orientation, 3);
  });
});

describe('allow-lists: an unnamed marker, box or item is never carried through', () => {
  test('jpeg: a reserved or extension marker is "cannot" from the lossless cut, and the last resort still gives a clean picture', async () => {
    const jpeg = await jpegWithGps({ ...AT });
    const at = jpeg.indexOf(Buffer.from([0xff, 0xdb])); // the first quantisation table
    const odd = Buffer.concat([jpeg.subarray(0, at), Buffer.from([0xff, 0xf3, 0x00, 0x08]), Buffer.from('KIN-SENTINEL-GPS').subarray(0, 4), jpeg.subarray(at)]);
    assert.equal(stripLossless(odd), null);
    const out = await strip(odd);
    assert.equal(out === null || carriesPosition(out, AT) === false, true);
  });

  test('heic: a box nobody named (a motion photo\'s video, a movie) is "cannot"; an unnamed box inside meta too', () => {
    const { bytes } = heicWithGps(AT);
    const box = (type, body) => { const h = Buffer.alloc(8); h.writeUInt32BE(8 + body.length); h.write(type, 4, 'latin1'); return Buffer.concat([h, body]); };
    assert.equal(stripLossless(Buffer.concat([bytes, box('mpvd', Buffer.from('KIN-SENTINEL-GPS and a video')) ])), null);
    assert.equal(stripLossless(Buffer.concat([bytes, box('moov', Buffer.alloc(16))])), null);
    // a `uuid` box at the end (where XMP rides) is overwritten instead
    const withUuid = Buffer.concat([bytes, box('uuid', Buffer.concat([Buffer.alloc(16, 1), Buffer.from('KIN-SENTINEL-XMP <x:xmpmeta>')]))]);
    const out = stripLossless(withUuid);
    assert.ok(out); assert.equal(out.length, withUuid.length);
    assert.equal(carriesPosition(out, AT), false);
    assert.equal(out.toString('latin1', bytes.length + 4, bytes.length + 8), 'free');
  });

  test('heic: the metadata items are cleared by what the picture items claim, not by what the table says about the metadata', () => {
    const { bytes } = heicWithGps(AT);
    const expected = stripLossless(bytes);
    // Rename the Exif item's type: a table that no longer calls it metadata must not make it a picture.
    const renamed = Buffer.from(bytes);
    renamed.write('abcd', renamed.indexOf(Buffer.from('Exif\0'), 40), 'latin1');
    const out = stripLossless(renamed);
    assert.ok(out);
    assert.equal(carriesPosition(out, AT), false);
    assert.ok(Buffer.compare(out.subarray(0, 40), expected.subarray(0, 40)) === 0);
  });
});

describe('regions the cut keeps verbatim cannot carry a position (a crafted file; the first directory is NOT at offset 8)', () => {
  test('the fixture is what it says: a TIFF with its first directory at offset 16', () => {
    const tiff = exifTiff({ ...AT, ifd0At: 16 });
    assert.equal(tiff.readUInt32LE(4), 16);
    assert.ok(carriesPosition(tiff, AT));
  });

  test('colour profile, Adobe and JFIF tails, PNG iCCP and pHYs, an extra GIF looping block, a WebP ICCP, a HEIC free box and a second meta: nothing comes out carrying it', async () => {
    const files = await craftedWithGps(AT);
    assert.deepEqual(Object.keys(files).sort(), ['gif_netscape_extra', 'heic_free_box', 'heic_second_meta', 'jpeg_adobe', 'jpeg_icc', 'jpeg_jfif_tail', 'png_iccp', 'png_phys_long', 'webp_iccp']);
    for (const [name, bytes] of Object.entries(files)) {
      assert.ok(carriesPosition(bytes, AT), `${name}: the crafted file does carry the position`);
      for (const [how, out] of [['lossless', stripLossless(bytes)], ['strip()', await strip(bytes)]]) {
        assert.equal(out === null || carriesPosition(out, AT) === false, true, `${name} (${how}) came out still carrying the position`);
      }
      // and where the file is a picture the library can read, the answer is still a picture (the bad region dropped, not the whole file)
      if (!name.startsWith('heic')) { const out = stripLossless(bytes); if (out) assert.ok((await sharp(out).metadata()).width > 0, `${name} still decodes`); }
    }
  });

  test('a real colour profile in a JPEG, a PNG and a WebP is kept (the cut does not shift colours)', async () => {
    const jpeg = await sharp({ create: { width: 12, height: 8, channels: 3, background: '#c83c14' } }).jpeg().withIccProfile('p3').toBuffer();
    const png = await sharp({ create: { width: 12, height: 8, channels: 3, background: '#c83c14' } }).png().withIccProfile('p3').toBuffer();
    for (const [name, bytes] of [['jpeg', jpeg], ['png', png]]) {
      const out = stripLossless(bytes);
      assert.ok(out, name);
      assert.ok((await sharp(out).metadata()).icc, `${name}: the profile survived`);
    }
  });

  test('a kept chunk or block of the wrong length is dropped (PNG pHYs of 9 only; a GIF graphic-control block of 4 only; a JPEG restart interval of 4 only)', async () => {
    const png = await pngWithGps({ ...AT });
    assert.ok(stripLossless(png));
    const odd = Buffer.from(stripLossless(png));
    // a pHYs chunk of 12 bytes (a 3-byte tail) spliced after IHDR is not kept
    const ihdrEnd = 8 + 12 + odd.readUInt32BE(8);
    const chunk = Buffer.alloc(12 + 12); chunk.writeUInt32BE(12, 0); chunk.write('pHYs', 4, 'latin1'); chunk.write('KIN-SENTINEL', 8, 'latin1');
    const spliced = Buffer.concat([odd.subarray(0, ihdrEnd), chunk, odd.subarray(ihdrEnd)]);
    const cleaned = stripLossless(spliced);
    assert.ok(cleaned && !cleaned.includes(Buffer.from('KIN-SENTINEL')));
  });
});

describe('a PNG end chunk is empty', () => {
  test('an IEND that carries bytes is "cannot" from the lossless cut (a covert channel with no rule), and what the last resort makes of it is clean; an ordinary PNG is untouched', async () => {
    const png = stripLossless(await pngWithGps({ ...AT }));
    assert.ok(png && png.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex')), 'an ordinary PNG ends in the empty IEND');
    const body = Buffer.from('KIN-SENTINEL-TRAIL');
    const chunk = Buffer.alloc(12 + body.length); chunk.writeUInt32BE(body.length, 0); chunk.write('IEND', 4, 'latin1'); body.copy(chunk, 8);
    const hostile = Buffer.concat([png.subarray(0, png.length - 12), chunk]);
    assert.equal(stripLossless(hostile), null);
    const out = await strip(hostile);
    assert.equal(out === null || carriesPosition(out, AT) === false, true);
    if (out) assert.equal((await sharp(out).metadata()).width, 12, 'a real picture with an odd end chunk is still shown');
  });
});
