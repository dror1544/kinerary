// Where a photo was taken is the owner's to share (owner's decisions 2026-12-03/04/05/06): a member who keeps photo places private never
// has exact coordinates reach another person, and a member who shares them shares them wherever the photo goes, the public share link
// included (2026-12-06). ONE gate decides it, at the moment bytes leave the site:
//
//   createPhotoGate({ sharesLocation })  .decide({ owner, viewer, audience })  ->  'original' | 'strip'
//                                        .strip(bytes)       lossless first, re-encoded as a last resort; null when neither is safe
//                                        .stripLossless(bytes)  the same, synchronous, never re-encodes
//
// The rule, from the owner's CURRENT setting (so a later choice takes effect on old photos, with nothing rewritten on disk):
//   the signed-in owner looking at their own photo                          the original
//   anyone else, when the owner shares places                               the original (participants may see each other's location;
//                                                                           the public share page and its og:image follow the same
//                                                                           setting, owner's decision 2026-12-06)
//   anyone else, when the owner keeps them private, or the owner is unknown  stripped
//
// Stripping is an ALLOW-LIST, never a deny-list: only the segments, chunks and blocks named below survive, so a format feature nobody
// thought of carries nothing out. What is kept besides the picture: colour (ICC, gamma), the animation, and the ORIENTATION as a tiny
// EXIF block of its own, so the picture still stands upright. Everything else goes: GPS, the clock, the camera, text, XMP, thumbnails,
// maker notes, a second image hidden behind the first. Bytes that cannot be parsed reliably are never served as they are: they are
// re-encoded (pixels only), and when that fails too the answer is `null` and the caller withholds the photo.
//
// Pure functions on Buffers: nothing here touches the database, the file system or the clock.
'use strict';
const { tiffReader, directory } = require('./photo-meta');

// ── What a file is, from its bytes (never from its name) ─────────────────────────────────────────────────────────────────────────
function sniffImage(b) {
  if (!Buffer.isBuffer(b) || b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8) return 'jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  const head = b.toString('latin1', 0, 6);
  if (head === 'GIF87a' || head === 'GIF89a') return 'gif';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (b.toString('latin1', 4, 8) === 'ftyp') return 'isobmff'; // HEIC, HEIF, AVIF
  return null;
}
const MIME = { jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' };
const mimeOf = (bytes, fallback = 'application/octet-stream') => MIME[sniffImage(bytes)] || fallback;

// A second look at what is about to be served: a recognisable metadata signature anywhere in it means the structure was not what the
// parser took it for (a damaged or hostile file), and the answer is "cannot", never the bytes. The patterns are long enough not to
// occur by chance in pixel data.
const RESIDUE = [Buffer.from('Exif\0\0', 'latin1'), Buffer.from('<x:xmpmeta', 'latin1'), Buffer.from('<?xpacket', 'latin1'), Buffer.from('http://ns.adobe.com/xap/', 'latin1')];
const TIFF_LE = Buffer.from('II*\0', 'latin1');
const TIFF_BE = Buffer.from('MM\0*', 'latin1');
/** Whether a TIFF header sits at `at` with a first directory, at ANY offset, that reads like one (entry count and every entry's type in range). */
function tiffAt(buf, at, little) {
  if (at + 8 > buf.length) return false;
  const u16 = (o) => (little ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const offset = little ? buf.readUInt32LE(at + 4) : buf.readUInt32BE(at + 4);
  if (offset < 8 || offset > 0x100000) return false;
  const dir = at + offset;
  if (dir + 2 > buf.length) return false;
  const count = u16(dir);
  if (count < 1 || count > 512 || dir + 2 + count * 12 > buf.length) return false;
  for (let i = 0; i < count; i += 1) { const type = u16(dir + 2 + i * 12 + 2); if (type < 1 || type > 12) return false; }
  return true;
}
function carriesTiff(buf) {
  for (const [needle, little] of [[TIFF_LE, true], [TIFF_BE, false]]) {
    for (let at = buf.indexOf(needle); at >= 0; at = buf.indexOf(needle, at + 1)) if (tiffAt(buf, at, little)) return true;
  }
  return false;
}
// (A HEIC's item table spells the item type `Exif` followed by zeros, so for that container the first pattern is left out.)
const clean = (buf, { exifMarker = true } = {}) => !RESIDUE.slice(exifMarker ? 0 : 1).some((needle) => buf.includes(needle)) && !carriesTiff(buf);

// A colour profile that is what it says: the header's own size is the profile's size, the signature is there, and every tag lies inside it.
function validIcc(p) {
  if (!Buffer.isBuffer(p) || p.length < 132 || p.length > 4 * 1024 * 1024 || p.readUInt32BE(0) !== p.length || p.toString('latin1', 36, 40) !== 'acsp') return false;
  const tags = p.readUInt32BE(128);
  if (tags > 256 || 132 + tags * 12 > p.length) return false;
  for (let i = 0; i < tags; i += 1) {
    const offset = p.readUInt32BE(132 + i * 12 + 4); const size = p.readUInt32BE(132 + i * 12 + 8);
    if (offset + size > p.length) return false;
  }
  return true;
}

// ── Orientation: the one tag kept ────────────────────────────────────────────────────────────────────────────────────────────────
/** The EXIF orientation (2..8) of a TIFF block, or null (absent, upright, or unreadable). */
function orientationOfTiff(tiff) {
  try {
    const r = tiffReader(tiff);
    if (!r) return null;
    const first = r.u32(4);
    if (first === null) return null;
    const entry = directory(r, first).get(0x0112);
    const value = entry && entry.type === 3 && entry.count === 1 ? r.u16(entry.at) : null;
    return value >= 2 && value <= 8 ? value : null;
  } catch { return null; }
}
/** A TIFF block with one entry: the orientation. 26 bytes, no position, no clock, no camera. */
function orientationTiff(orientation) {
  const t = Buffer.alloc(26);
  t.write('II', 0, 'latin1'); t.writeUInt16LE(42, 2); t.writeUInt32LE(8, 4);
  t.writeUInt16LE(1, 8); // one entry
  t.writeUInt16LE(0x0112, 10); t.writeUInt16LE(3, 12); t.writeUInt32LE(1, 14); t.writeUInt16LE(orientation, 18);
  return t; // the next-IFD pointer (last four bytes) is zero
}

// ── JPEG ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Kept: every coding segment (tables, frames, scans, restart intervals), JFIF's APP0, an ICC profile (APP2 "ICC_PROFILE"), and Adobe's
// APP14 (a CMYK file is read wrongly without it). Dropped: every other APPn and every comment; EXIF becomes the orientation alone;
// whatever follows the end of the image (a second picture, a video: motion photos carry their own EXIF there) is not copied.
// The markers that carry the picture: SOF0-3, 5-7, 9-11, 13-15 (frame headers), DHT, DAC, DQT, DNL, DRI, EXP, and JPEG-LS's SOF55 and LSE.
const JPEG_CODING = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcc, 0xcd, 0xce, 0xcf, 0xdb, 0xdc, 0xdd, 0xdf, 0xf7, 0xf8]);
function stripJpeg(b) {
  const kept = []; // { head: true } = an APP0 JFIF, which must stay first
  let orientation = null;
  let at = 2;
  let ended = false;
  while (at < b.length && !ended) {
    if (b[at] !== 0xff) return null;
    while (b[at + 1] === 0xff) at += 1; // fill bytes
    const marker = b[at + 1];
    if (marker === undefined) return null;
    if (marker === 0xd9) { ended = true; break; }
    if (marker === 0x00) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { kept.push({ buf: b.subarray(at, at + 2) }); at += 2; continue; }
    if (at + 4 > b.length) return null;
    const length = b.readUInt16BE(at + 2);
    if (length < 2 || at + 2 + length > b.length) return null;
    const segment = b.subarray(at, at + 2 + length);
    const data = b.subarray(at + 4, at + 2 + length);
    if (marker === 0xe1) {
      if (data.toString('latin1', 0, 5) === 'Exif\0' && orientation === null) orientation = orientationOfTiff(data.subarray(6));
    } else if (marker === 0xe0) {
      // JFIF: 14 bytes and a thumbnail of exactly 3 bytes a pixel, nothing more.
      if (data.toString('latin1', 0, 5) === 'JFIF\0' && data.length === 14 + 3 * data[12] * data[13]) kept.push({ buf: segment, head: true });
    } else if (marker === 0xe2) {
      // A colour profile in one piece that is a real profile; a profile in several pieces, or one that is not what it says, is dropped.
      if (data.toString('latin1', 0, 12) === 'ICC_PROFILE\0' && data[12] === 1 && data[13] === 1 && validIcc(data.subarray(14))) kept.push({ buf: segment });
    } else if (marker === 0xee) {
      if (data.toString('latin1', 0, 5) === 'Adobe' && data.length === 12) kept.push({ buf: segment });
    } else if (marker >= 0xe3 && marker <= 0xef) {
      // every other application segment: dropped
    } else if (marker === 0xfe) {
      // a comment: dropped
    } else if (marker === 0xda) {
      // The scan header, then the entropy-coded data up to the next real marker. Inside it 0xFF is always followed by 0x00 (a stuffed
      // byte) or a restart marker; anything else is a marker.
      let j = at + 2 + length;
      while (j < b.length) {
        if (b[j] !== 0xff) { j += 1; continue; }
        const next = b[j + 1];
        if (next === undefined) return null;
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) { j += 2; continue; }
        if (next === 0xff) { j += 1; continue; }
        break;
      }
      kept.push({ buf: b.subarray(at, j) });
      at = j;
      if (j >= b.length) ended = true; // a file that stops without its end marker: the image as far as it goes, closed properly
      continue;
    } else if (JPEG_CODING.has(marker)) {
      if (marker === 0xdd && length !== 4) return null; // the restart interval is one number
      kept.push({ buf: segment }); // frame headers, tables, the restart interval: what a decoder needs
    } else {
      return null; // a reserved or extension marker nobody here has named: not served as it is
    }
    at += 2 + length;
  }
  if (!ended && at < b.length) return null;
  const parts = [b.subarray(0, 2)];
  for (const k of kept.filter((x) => x.head)) parts.push(k.buf);
  if (!clean(Buffer.concat(kept.map((k) => k.buf)))) return null;
  if (orientation) {
    const tiff = orientationTiff(orientation);
    const header = Buffer.alloc(10); header.writeUInt16BE(0xffe1, 0); header.writeUInt16BE(2 + 6 + tiff.length, 2); header.write('Exif\0\0', 4, 'latin1');
    parts.push(header, tiff);
  }
  for (const k of kept.filter((x) => !x.head)) parts.push(k.buf);
  parts.push(Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

// ── PNG ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Kept: the chunks a picture needs and its colour and animation chunks. Dropped: eXIf (rebuilt as the orientation alone), every text
// chunk (tEXt, zTXt, iTXt: a "Raw profile type exif" or an XMP packet lives there), tIME, and anything this list does not name.
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'sBIT', 'pHYs', 'bKGD', 'hIST', 'acTL', 'fcTL', 'fdAT', 'cICP', 'mDCV', 'cLLI']);
// What a chunk's length may be (a chunk that carries more than its fields is carrying something else). Critical chunks that fail make the
// file "cannot"; ancillary ones are dropped.
const PNG_LENGTH = {
  IHDR: (n) => n === 13, IEND: (n) => n === 0, PLTE: (n) => n % 3 === 0 && n >= 3 && n <= 768, tRNS: (n) => n >= 1 && n <= 256, gAMA: (n) => n === 4, cHRM: (n) => n === 32, sRGB: (n) => n === 1,
  sBIT: (n) => n >= 1 && n <= 4, pHYs: (n) => n === 9, bKGD: (n) => n === 1 || n === 2 || n === 6, hIST: (n) => n % 2 === 0 && n <= 512, acTL: (n) => n === 8,
  fcTL: (n) => n === 26, cICP: (n) => n === 4, mDCV: (n) => n === 24, cLLI: (n) => n === 8,
};
const PNG_CRITICAL = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND']);
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0); out.write(type, 4, 'latin1'); data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function stripPng(b) {
  const parts = [b.subarray(0, 8)];
  let orientation = null;
  let at = 8;
  let sawEnd = false;
  let afterHeader = null; // where the orientation chunk goes
  while (at + 12 <= b.length) {
    const length = b.readUInt32BE(at);
    const end = at + 12 + length;
    if (length > 0x7fffffff || end > b.length) return null;
    const type = b.toString('latin1', at + 4, at + 8);
    if (type === 'eXIf') orientation = orientation || orientationOfTiff(b.subarray(at + 8, at + 8 + length));
    else if (PNG_KEEP.has(type)) {
      let ok = PNG_LENGTH[type] ? PNG_LENGTH[type](length) : true;
      if (type === 'iCCP') { // a name, a method byte, then a deflated profile that must be a real one
        const name = b.indexOf(0, at + 8);
        try {
          const zlib = require('zlib');
          ok = name > at + 8 && name - (at + 8) <= 79 && name + 2 <= at + 8 + length && b[name + 1] === 0
            && validIcc(zlib.inflateSync(b.subarray(name + 2, at + 8 + length), { maxOutputLength: 4 * 1024 * 1024 }));
        } catch { ok = false; }
      }
      if (ok) { parts.push(b.subarray(at, end)); if (type === 'IHDR') afterHeader = parts.length; }
      else if (PNG_CRITICAL.has(type)) return null;
    }
    at = end;
    if (type === 'IEND') { sawEnd = true; break; }
  }
  if (!sawEnd || afterHeader === null || !clean(Buffer.concat(parts))) return null;
  if (orientation) parts.splice(afterHeader, 0, pngChunk('eXIf', orientationTiff(orientation)));
  return Buffer.concat(parts);
}

// ── WebP ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Kept: the picture, alpha, animation, colour profile. Dropped: EXIF and XMP (the EXIF chunk comes back as the orientation alone, and
// the extended header's flags are made to say what is really there).
const WEBP_KEEP = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP']);
function stripWebp(b) {
  const riffSize = b.readUInt32LE(4);
  if (riffSize < 4 || riffSize + 8 > b.length) return null;
  const limit = riffSize + 8;
  const chunks = [];
  let orientation = null;
  let droppedIcc = false;
  let at = 12;
  while (at + 8 <= limit) {
    const type = b.toString('latin1', at, at + 4);
    const size = b.readUInt32LE(at + 4);
    const end = at + 8 + size + (size & 1);
    if (at + 8 + size > limit) return null;
    const data = b.subarray(at + 8, at + 8 + size);
    if (type === 'EXIF') {
      const tiff = data.toString('latin1', 0, 6) === 'Exif\0\0' ? data.subarray(6) : data;
      orientation = orientation || orientationOfTiff(tiff);
    } else if (WEBP_KEEP.has(type)) {
      if ((type === 'VP8X' && size !== 10) || (type === 'ANIM' && size !== 6)) return null;
      if (type === 'ICCP' && !validIcc(data)) { droppedIcc = true; at = Math.min(end, limit); continue; }
      chunks.push({ type, data: Buffer.from(data) });
    }
    at = Math.min(end, limit);
  }
  if (!chunks.length) return null;
  const x = chunks.find((c) => c.type === 'VP8X');
  if (x) {
    if (x.data.length < 10) return null;
    x.data[0] &= ~(0x08 | 0x04 | (droppedIcc ? 0x20 : 0)); // no EXIF, no XMP (and no colour profile when it was not a real one)...
    if (orientation) x.data[0] |= 0x08; // ...except the orientation
  } else if (orientation) {
    return null; // an EXIF chunk with no extended header is not a file this can rebuild with certainty
  }
  if (!clean(Buffer.concat(chunks.map((c) => c.data)))) return null;
  const out = [];
  for (const c of chunks) {
    const pad = c.data.length & 1 ? Buffer.from([0]) : Buffer.alloc(0);
    const head = Buffer.alloc(8); head.write(c.type, 0, 'latin1'); head.writeUInt32LE(c.data.length, 4);
    out.push(head, c.data, pad);
  }
  if (orientation) {
    const tiff = orientationTiff(orientation);
    const head = Buffer.alloc(8); head.write('EXIF', 0, 'latin1'); head.writeUInt32LE(tiff.length, 4);
    out.push(head, tiff);
  }
  const body = Buffer.concat(out);
  const header = Buffer.alloc(12); header.write('RIFF', 0, 'latin1'); header.writeUInt32LE(4 + body.length, 4); header.write('WEBP', 8, 'latin1');
  return Buffer.concat([header, body]);
}

// ── GIF ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Kept: the frames, the graphic-control blocks and the looping extension. Dropped: comments, plain-text blocks and every other
// application extension (an XMP packet is "XMP DataXMP"), and anything after the trailer.
function stripGif(b) {
  let at = 13;
  if (at > b.length) return null;
  if (b[10] & 0x80) at += 3 * (1 << ((b[10] & 7) + 1));
  const parts = [b.subarray(0, at)];
  const subBlocks = (from) => { // the index just past a chain of sub-blocks and its zero terminator, or -1
    let p = from;
    while (p < b.length) { const n = b[p]; p += 1; if (n === 0) return p; p += n; }
    return -1;
  };
  while (at < b.length) {
    const introducer = b[at];
    if (introducer === 0x3b) { parts.push(Buffer.from([0x3b])); const out = Buffer.concat(parts); return clean(out) ? out : null; }
    if (introducer === 0x21) {
      const label = b[at + 1];
      const end = subBlocks(at + 2);
      if (end < 0) return null;
      // A graphic-control block is exactly 8 bytes; the looping extension is exactly its 11-byte name and one 3-byte block: 19 bytes.
      let keep = label === 0xf9 && end - at === 8 && b[at + 2] === 4;
      if (label === 0xff && b[at + 2] === 11) {
        const id = b.toString('latin1', at + 3, at + 14);
        keep = (id === 'NETSCAPE2.0' || id === 'ANIMEXTS1.0') && end - at === 19 && b[at + 14] === 3;
      }
      if (keep) parts.push(b.subarray(at, end));
      at = end;
    } else if (introducer === 0x2c) {
      if (at + 10 > b.length) return null;
      let p = at + 10;
      if (b[at + 9] & 0x80) p += 3 * (1 << ((b[at + 9] & 7) + 1));
      p += 1; // the LZW minimum code size
      const end = subBlocks(p);
      if (end < 0) return null;
      parts.push(b.subarray(at, end));
      at = end;
    } else {
      return null;
    }
  }
  return null; // no trailer
}

// ── HEIC / HEIF / AVIF ───────────────────────────────────────────────────────────────────────────────────────────────────────────
// The metadata lives in items the file's tables point at (the EXIF item, an XMP item) and in a few boxes. Rewriting the file would move
// every offset, so the bytes are overwritten IN A COPY at the same length: every byte of the data boxes that no picture item claims
// becomes zero, and a metadata box becomes `free`. The picture, its rotation (irot/imir properties) and its size are untouched. A file with a box nobody
// here has named (a movie, a motion photo's video), or whose tables cannot be read, is `null`.
// Boxes that may stay at the top of the file and inside `meta`; `uuid`, `xml ` and `bxml` are metadata containers (XMP rides in a uuid box)
// and are overwritten; any other box (a motion photo's embedded video, a movie box, something nobody here has named) is not served as it is.
const HEIF_TOP = new Set(['ftyp', 'meta', 'mdat', 'free', 'skip']);
const HEIF_META = new Set(['hdlr', 'dinf', 'pitm', 'iinf', 'iloc', 'iref', 'iprp', 'idat', 'grpl', 'free']);
const HEIF_BLANK = new Set(['uuid', 'xml ', 'bxml', 'free', 'skip']); // free space is blanked too: nothing may ride in it
// The item types that ARE a picture (or built from pictures). Every other item (Exif, XMP, anything unnamed) has its payload overwritten.
const HEIF_PICTURE_ITEMS = new Set(['hvc1', 'hev1', 'av01', 'avc1', 'avc3', 'vvc1', 'jpeg', 'j2k1', 'grid', 'iovl', 'iden', 'tmap', 'mski', 'unci']);
function stripIsobmff(b) {
  const out = Buffer.from(b);
  const boxes = (from, to) => {
    const list = [];
    let at = from;
    while (at + 8 <= to) {
      let size = b.readUInt32BE(at);
      let header = 8;
      if (size === 1) { if (at + 16 > to) return null; const big = b.readBigUInt64BE(at + 8); if (big > BigInt(to)) return null; size = Number(big); header = 16; }
      else if (size === 0) size = to - at;
      if (size < header || at + size > to) return null;
      list.push({ type: b.toString('latin1', at + 4, at + 8), start: at, body: at + header, end: at + size });
      at += size;
    }
    return at === to ? list : null;
  };
  const top = boxes(0, b.length);
  if (!top) return null;
  const meta = top.find((x) => x.type === 'meta');
  if (!meta || top.filter((x) => x.type === 'meta').length !== 1) return null;
  const children = boxes(meta.body + 4, meta.end);
  if (!children) return null;
  const blank = (from, to) => { if (!(Number.isInteger(from) && Number.isInteger(to) && from >= 0 && to <= out.length && from <= to)) return false; out.fill(0, from, to); return true; };
  const rename = (box) => { out.write('free', box.start + 4, 'latin1'); return blank(box.body, box.end); };
  // Boxes that carry metadata of their own become free space; a box that is neither allowed nor blanked is a file this cannot vouch for.
  for (const box of top) { if (HEIF_BLANK.has(box.type)) { if (!rename(box)) return null; } else if (!HEIF_TOP.has(box.type)) return null; }
  for (const box of children) { if (HEIF_BLANK.has(box.type)) { if (!rename(box)) return null; } else if (!HEIF_META.has(box.type)) return null; }
  const iinf = children.find((x) => x.type === 'iinf');
  const iloc = children.find((x) => x.type === 'iloc');
  const idat = children.find((x) => x.type === 'idat');
  if (!iinf || !iloc) return null; // no item tables: nothing says where the picture is, nor where its metadata is
  // The items to KEEP: those whose type is a picture. Everything else in the item table is overwritten, and so is anything the location
  // table names that the item table does not.
  const keep = new Set();
  const kept = []; // [start, end) of the data of every picture item
  {
    const version = b[iinf.body];
    let p = iinf.body + 4 + (version === 0 ? 2 : 4);
    const entries = boxes(p, iinf.end);
    if (!entries) return null;
    for (const e of entries) {
      if (e.type !== 'infe') continue;
      const v = b[e.body];
      if (v < 2) return null; // a v0/v1 entry has no item type: which one is metadata cannot be told
      let q = e.body + 4;
      const id = v === 2 ? b.readUInt16BE(q) : b.readUInt32BE(q);
      q += (v === 2 ? 2 : 4) + 2;
      const type = b.toString('latin1', q, q + 4);
      q += 4;
      if (HEIF_PICTURE_ITEMS.has(type)) keep.add(id);
    }
  }
  {
    const version = b[iloc.body];
    if (version > 2) return null;
    let p = iloc.body + 4;
    const offsetSize = b[p] >> 4; const lengthSize = b[p] & 15; p += 1;
    const baseSize = b[p] >> 4; const indexSize = version === 1 || version === 2 ? b[p] & 15 : 0; p += 1;
    const num = (size) => { // an unsigned integer of 0, 4 or 8 bytes
      if (size === 0) return 0;
      if (size === 4) { const v = b.readUInt32BE(p); p += 4; return v; }
      if (size === 8) { const v = b.readBigUInt64BE(p); p += 8; return Number(v); }
      throw new Error('size');
    };
    try {
      const count = version < 2 ? b.readUInt16BE(p) : b.readUInt32BE(p); p += version < 2 ? 2 : 4;
      for (let i = 0; i < count; i += 1) {
        const id = version < 2 ? b.readUInt16BE(p) : b.readUInt32BE(p); p += version < 2 ? 2 : 4;
        let method = 0;
        if (version === 1 || version === 2) { method = b.readUInt16BE(p) & 15; p += 2; }
        p += 2; // data reference index
        const base = num(baseSize);
        const extents = b.readUInt16BE(p); p += 2;
        for (let k = 0; k < extents; k += 1) {
          if (indexSize) num(indexSize);
          const offset = num(offsetSize); const length = num(lengthSize);
          if (!keep.has(id)) continue;
          if (length === 0) return null;
          if (method === 0) kept.push([base + offset, base + offset + length]);
          else if (method === 1 && idat) kept.push([idat.body + base + offset, idat.body + base + offset + length]);
          else return null;
        }
      }
    } catch { return null; }
  }
  // Everything in the data boxes that no picture item claims is overwritten: the Exif item and the XMP item, wherever the table puts
  // them, and anything the table does not mention at all. (Clearing by what the table says about the metadata would trust the table
  // exactly where a damaged or hostile one is least to be trusted.)
  kept.sort((x, y) => x[0] - y[0]);
  for (const box of [...top.filter((x) => x.type === 'mdat'), ...(idat ? [idat] : [])]) {
    let at = box.body;
    for (const [from, to] of kept) {
      if (to <= at || from >= box.end) continue;
      if (from > at && !blank(at, Math.min(from, box.end))) return null;
      at = Math.max(at, Math.min(to, box.end));
    }
    if (at < box.end && !blank(at, box.end)) return null;
  }
  return clean(out, { exifMarker: false }) ? out : null;
}

// ── The last resort: pixels only ─────────────────────────────────────────────────────────────────────────────────────────────────
// A file the parsers above could not read is decoded and written again by the image library the site already has. It carries no
// metadata when written, and the picture is turned upright first. Lossy for a JPEG, which is why it is only the last resort. HEIC
// cannot be decoded by that library; it comes back null (withheld).
async function reencode(bytes) {
  try {
    const sharp = require('sharp');
    const kind = sniffImage(bytes);
    const animated = kind === 'gif' || kind === 'webp';
    let image = sharp(bytes, { limitInputPixels: 40_000_000, animated, failOn: 'error' });
    const meta = await image.metadata();
    if (!meta.width || !meta.height) return null;
    if (!animated) image = image.rotate();
    if (meta.format === 'jpeg') return await image.jpeg({ quality: 92 }).toBuffer();
    if (meta.format === 'png') return await image.png().toBuffer();
    if (meta.format === 'webp') return await image.webp({ quality: 92 }).toBuffer();
    if (meta.format === 'gif') return await image.gif().toBuffer();
    return null; // tiff, avif, heif ...: not a format the site serves as a photo
  } catch { return null; }
}

/** Lossless and synchronous: the photo with only what is safe left, or null when its structure cannot be read with certainty. */
function stripLossless(bytes) {
  try {
    switch (sniffImage(bytes)) {
      case 'jpeg': return stripJpeg(bytes);
      case 'png': return stripPng(bytes);
      case 'webp': return stripWebp(bytes);
      case 'gif': return stripGif(bytes);
      case 'isobmff': return stripIsobmff(bytes);
      default: return null;
    }
  } catch { return null; } // a surprise in a hostile file is "cannot", never an exception and never the original
}
/** Lossless, else re-encoded, else null. */
async function strip(bytes) {
  return stripLossless(bytes) || reencode(bytes);
}

/**
 * `sharesLocation(username)` -> whether that member lets their photos carry the place they were taken at.
 * `decide({ owner, viewer, audience })`: owner = the username that took the photo (null/unknown is treated as private), viewer = the
 * signed-in member looking (null when the request carries no identity: a signed link, the companion, the relay, the public share page).
 * `audience` is accepted and no longer changes the answer (2026-12-06): the public follows the owner's setting like everyone else.
 */
function createPhotoGate({ sharesLocation }) {
  if (typeof sharesLocation !== 'function') throw new Error('photo-strip: a sharesLocation function is required');
  function decide({ owner, viewer } = {}) {
    if (typeof owner !== 'string' || !owner) return 'strip';
    if (typeof viewer === 'string' && viewer === owner) return 'original';
    return sharesLocation(owner) ? 'original' : 'strip';
  }
  return { decide, strip, stripLossless };
}

module.exports = { createPhotoGate, stripLossless, strip, reencode, sniffImage, mimeOf, orientationOfTiff, orientationTiff };
