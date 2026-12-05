// Real images that carry a position, built from a few bytes (hard rule 3: no binaries in git). The pictures are drawn by the image library the
// site already uses, so they DECODE; the metadata is then written by hand into each format's own container, with sentinel text in the
// places a position hides (a GPS area name, a description, an XMP packet, a comment) so a plain search of the served bytes means something.
// Made-up coordinates only.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const sharp = createRequire(path.join(here, '../../server/x.js'))('sharp');

export const SENTINELS = ['KIN-SENTINEL-GPS', 'KIN-SENTINEL-DESC', 'KIN-SENTINEL-XMP', 'KIN-SENTINEL-TEXT', 'KIN-SENTINEL-TRAIL'];
const xmp = (lat, lng) => `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description exif:GPSLatitude="${lat}" exif:GPSLongitude="${lng}" note="KIN-SENTINEL-XMP"/></rdf:RDF></x:xmpmeta>`;

/** A TIFF block: description (sentinel), orientation (when given), and a GPS IFD with the point and a sentinel area name. Little-endian. */
export function exifTiff({ lat, lng, orientation = null, ifd0At = 8 }) {
  const w16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
  const w32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
  const entry = (tag, type, count, value) => Buffer.concat([w16(tag), w16(type), w32(count), value]);
  const rational = (value) => {
    const abs = Math.abs(value); const d = Math.floor(abs); const m = Math.floor((abs - d) * 60); const s = Math.round(((abs - d) * 60 - m) * 60 * 10000);
    return Buffer.concat([w32(d), w32(1), w32(m), w32(1), w32(s), w32(10000)]);
  };
  const desc = Buffer.from('KIN-SENTINEL-DESC\0', 'latin1');
  const area = Buffer.from('ASCII\0\0\0KIN-SENTINEL-GPS', 'latin1');
  const count0 = orientation ? 3 : 2;
  const ifd0Size = 2 + count0 * 12 + 4;
  const gpsAt = ifd0At + ifd0Size; const gpsSize = 2 + 5 * 12 + 4;
  const descAt = gpsAt + gpsSize; const latAt = descAt + desc.length; const lngAt = latAt + 24; const areaAt = lngAt + 24;
  const ifd0 = [w16(count0), entry(0x010e, 2, desc.length, w32(descAt))];
  if (orientation) ifd0.push(entry(0x0112, 3, 1, Buffer.concat([w16(orientation), w16(0)])));
  ifd0.push(entry(0x8825, 4, 1, w32(gpsAt)), w32(0));
  const gps = [w16(5),
    entry(1, 2, 2, Buffer.concat([Buffer.from(`${lat < 0 ? 'S' : 'N'}\0`), Buffer.alloc(2)])), entry(2, 5, 3, w32(latAt)),
    entry(3, 2, 2, Buffer.concat([Buffer.from(`${lng < 0 ? 'W' : 'E'}\0`), Buffer.alloc(2)])), entry(4, 5, 3, w32(lngAt)),
    entry(0x1c, 7, area.length, w32(areaAt)), w32(0)];
  return Buffer.concat([Buffer.from('II'), w16(42), w32(ifd0At), Buffer.alloc(ifd0At - 8), ...ifd0, ...gps, desc, rational(lat), rational(lng), area]);
}

// `noisy`: a picture full of random pixels (so the scan data has stuffed 0xFF bytes and, for a PNG, many IDAT chunks), `progressive`: a JPEG with several scans.
const base = (format, { width = 12, height = 8, noisy = false, progressive = false } = {}) => {
  const image = noisy
    ? sharp({ create: { width, height, channels: 3, background: { r: 128, g: 128, b: 128 }, noise: { type: 'gaussian', mean: 128, sigma: 70 } } })
    : sharp({ create: { width, height, channels: 3, background: { r: 200, g: 60, b: 20 } } });
  return image[format](format === 'jpeg' && progressive ? { progressive: true, quality: 90 } : {}).toBuffer();
};

/** A JPEG with EXIF (GPS, description, optional orientation), an XMP packet, a comment, and a second "picture" with its own EXIF behind the first. */
export async function jpegWithGps({ lat, lng, orientation = null, width, height, noisy, progressive } = {}) {
  const plain = await base('jpeg', { width, height, noisy, progressive });
  const seg = (marker, data) => { const h = Buffer.alloc(4); h.writeUInt16BE(marker, 0); h.writeUInt16BE(data.length + 2, 2); return Buffer.concat([h, data]); };
  const exif = seg(0xffe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), exifTiff({ lat, lng, orientation })]));
  const packet = seg(0xffe1, Buffer.from(`http://ns.adobe.com/xap/1.0/\0${xmp(lat, lng)}`, 'latin1'));
  const comment = seg(0xfffe, Buffer.from('KIN-SENTINEL-TEXT'));
  const mpf = seg(0xffe2, Buffer.concat([Buffer.from('MPF\0'), Buffer.alloc(20)]));
  // after SOI (and after JFIF if the library wrote one)
  let at = 2;
  if (plain[2] === 0xff && plain[3] === 0xe0) at += 2 + plain.readUInt16BE(4);
  const second = Buffer.concat([Buffer.from([0xff, 0xd8]), exif, Buffer.from([0xff, 0xd9])]);
  return Buffer.concat([plain.subarray(0, at), exif, packet, comment, mpf, plain.subarray(at), second, Buffer.from('KIN-SENTINEL-TRAIL')]);
}

const crcTable = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const pngChunk = (type, data) => { const out = Buffer.alloc(12 + data.length); out.writeUInt32BE(data.length, 0); out.write(type, 4, 'latin1'); data.copy(out, 8); out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length); return out; };

/** A PNG with an eXIf chunk (GPS), a tEXt chunk, an iTXt XMP packet, and a tIME chunk. */
export async function pngWithGps({ lat, lng, orientation = null, width, height, noisy } = {}) {
  const plain = await base('png', { width, height, noisy });
  const at = 8 + 12 + plain.readUInt32BE(8); // after IHDR
  const extra = Buffer.concat([
    pngChunk('eXIf', exifTiff({ lat, lng, orientation })),
    pngChunk('tEXt', Buffer.from('Comment\0KIN-SENTINEL-TEXT')),
    pngChunk('iTXt', Buffer.from(`XML:com.adobe.xmp\0\0\0\0\0${xmp(lat, lng)}`)),
    pngChunk('tIME', Buffer.from([7, 234, 12, 5, 10, 0, 0])),
  ]);
  return Buffer.concat([plain.subarray(0, at), extra, plain.subarray(at), Buffer.from('KIN-SENTINEL-TRAIL')]);
}

/** A WebP made extended (VP8X) with EXIF and XMP chunks. */
export async function webpWithGps({ lat, lng, orientation = null, width = 12, height = 8 } = {}) {
  const plain = await base('webp', { width, height });
  const chunk = (type, data) => { const h = Buffer.alloc(8); h.write(type, 0, 'latin1'); h.writeUInt32LE(data.length, 4); return Buffer.concat([h, data, data.length & 1 ? Buffer.from([0]) : Buffer.alloc(0)]); };
  const picture = plain.subarray(12); // the VP8 / VP8L chunk of a simple file
  const x = Buffer.alloc(10); x[0] = 0x08 | 0x04; x.writeUIntLE(width - 1, 4, 3); x.writeUIntLE(height - 1, 7, 3);
  const body = Buffer.concat([Buffer.from('WEBP'), chunk('VP8X', x), picture, chunk('EXIF', exifTiff({ lat, lng, orientation })), chunk('XMP ', Buffer.from(xmp(lat, lng)))]);
  const head = Buffer.alloc(8); head.write('RIFF', 0, 'latin1'); head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

/** A GIF with a comment, an XMP application extension, and a looping extension that must survive. */
export async function gifWithGps({ lat, lng } = {}) {
  const plain = await base('gif');
  const sub = (data) => Buffer.concat([Buffer.from([data.length]), data, Buffer.from([0])]);
  const comment = Buffer.concat([Buffer.from([0x21, 0xfe]), sub(Buffer.from('KIN-SENTINEL-TEXT'))]);
  // As Adobe writes it: the packet, then a 258-byte "magic trailer" (0x01, 0xFF, 0xFE ... 0x01, 0x00, 0x00) that makes the packet's own bytes
  // read as sub-blocks of the right lengths, so a reader that knows nothing of XMP walks through it and out the other side.
  const trailer = Buffer.from([0x01, ...Array.from({ length: 255 }, (_, i) => 0xff - i), 0x00, 0x00]);
  const packet = Buffer.concat([Buffer.from([0x21, 0xff, 11]), Buffer.from('XMP DataXMP'), Buffer.from(xmp(lat, lng)), trailer]);
  let at = 13; if (plain[10] & 0x80) at += 3 * (1 << ((plain[10] & 7) + 1));
  return Buffer.concat([plain.subarray(0, at), comment, packet, plain.subarray(at, plain.length - 1), Buffer.from([0x3b]), Buffer.from('KIN-SENTINEL-TRAIL')]);
}

/**
 * A HEIF container built by hand: ftyp, a meta box with an item table naming a picture item, an Exif item and an XMP item, and an mdat that
 * holds them. It has no decodable HEVC picture (the library cannot make one); it is the structure a real HEIC has, which is what the
 * stripper reads. Returns the bytes and where the metadata sits, so a test can check that exactly those bytes changed.
 */
export function heicWithGps({ lat, lng } = {}) {
  const box = (type, ...parts) => { const body = Buffer.concat(parts); const h = Buffer.alloc(8); h.writeUInt32BE(8 + body.length, 0); h.write(type, 4, 'latin1'); return Buffer.concat([h, body]); };
  const full = (type, version, ...parts) => box(type, Buffer.from([version, 0, 0, 0]), ...parts);
  const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16BE(v); return b; };
  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v); return b; };
  const picture = Buffer.from('KIN-PICTURE-DATA-NOT-REAL-HEVC');
  const exifItem = Buffer.concat([u32(0), exifTiff({ lat, lng, orientation: 6 })]);
  const xmpItem = Buffer.from(xmp(lat, lng));
  const infe = (id, type, extra = Buffer.alloc(0)) => full('infe', 2, u16(id), u16(0), Buffer.from(type, 'latin1'), Buffer.from('\0'), extra);
  const iinf = full('iinf', 0, u16(3), infe(1, 'hvc1'), infe(2, 'Exif'), infe(3, 'mime', Buffer.from('application/rdf+xml\0')));
  const ftyp = box('ftyp', Buffer.from('heic'), u32(0), Buffer.from('mif1heic'));
  const hdlr = full('hdlr', 0, u32(0), Buffer.from('pict'), Buffer.alloc(12), Buffer.from('\0'));
  const pitm = full('pitm', 0, u16(1));
  const ilocLen = full('iloc', 1, Buffer.from([0x44, 0x00]), u16(3), ...[1, 2, 3].map(() => Buffer.alloc(16))).length;
  const metaLen = 8 + 4 + hdlr.length + pitm.length + iinf.length + ilocLen;
  const mdatAt = ftyp.length + metaLen + 8;
  const items = [picture, exifItem, xmpItem];
  let offset = mdatAt;
  const iloc = full('iloc', 1, Buffer.from([0x44, 0x00]), u16(3), ...items.map((item, i) => { const e = Buffer.concat([u16(i + 1), u16(0), u16(0), u16(1), u32(offset), u32(item.length)]); offset += item.length; return e; }));
  const meta = full('meta', 0, hdlr, pitm, iinf, iloc);
  const mdat = box('mdat', ...items);
  const bytes = Buffer.concat([ftyp, meta, mdat]);
  return { bytes, picture, exifAt: bytes.indexOf(exifItem), exifLength: exifItem.length, xmpAt: bytes.indexOf(xmpItem), xmpLength: xmpItem.length };
}

/** Whether any of what a position hides is left in these bytes: the sentinels, or the point's own TIFF encoding. */
export const carriesPosition = (bytes, { lat, lng } = {}) => {
  const text = Buffer.from(bytes).toString('latin1');
  if (SENTINELS.some((s) => text.includes(s))) return true;
  if (lat !== undefined) {
    const tiff = exifTiff({ lat, lng });
    if (Buffer.from(bytes).includes(tiff.subarray(tiff.length - 24 - 24 - 24, tiff.length - 24))) return true; // the two rational triples
  }
  return false;
};

/**
 * Files an owner could craft to carry a position through a region the stripper KEEPS (a colour profile, a looping extension, a free box):
 * a GPS TIFF whose first directory is NOT at offset 8, so it is not the usual EXIF signature. Each one is a real, decodable picture
 * (the heic one is the hand-built container) with the TIFF added where that format keeps bytes verbatim.
 */
export async function craftedWithGps({ lat, lng }) {
  const tiff = () => exifTiff({ lat, lng, ifd0At: 16 });
  const out = {};
  const seg = (m, d) => { const h = Buffer.from([0xff, m, 0, 0]); h.writeUInt16BE(d.length + 2, 2); return Buffer.concat([h, d]); };
  const j = await base('jpeg'); const app0End = 4 + j.readUInt16BE(4);
  out.jpeg_jfif_tail = Buffer.concat([j.subarray(0, 2), seg(0xe0, Buffer.concat([j.subarray(6, app0End), tiff()])), j.subarray(app0End)]);
  out.jpeg_icc = Buffer.concat([j.subarray(0, app0End), seg(0xe2, Buffer.concat([Buffer.from('ICC_PROFILE\0\x01\x01', 'latin1'), tiff()])), j.subarray(app0End)]);
  out.jpeg_adobe = Buffer.concat([j.subarray(0, app0End), seg(0xee, Buffer.concat([Buffer.from('Adobe', 'latin1'), tiff()])), j.subarray(app0End)]);
  const p = await base('png'); const ihdrEnd = 8 + 12 + p.readUInt32BE(8);
  const zlib = createRequire(import.meta.url)('zlib');
  out.png_iccp = Buffer.concat([p.subarray(0, ihdrEnd), pngChunk('iCCP', Buffer.concat([Buffer.from('x\0\0'), zlib.deflateSync(tiff(), { level: 0 })])), p.subarray(ihdrEnd)]);
  out.png_phys_long = Buffer.concat([p.subarray(0, ihdrEnd), pngChunk('pHYs', Buffer.concat([Buffer.alloc(9), tiff()])), p.subarray(ihdrEnd)]);
  const g = await base('gif'); let ga = 13; if (g[10] & 0x80) ga += 3 * (1 << ((g[10] & 7) + 1));
  const sub = (d) => { const o = []; for (let i = 0; i < d.length; i += 255) { const c = d.subarray(i, i + 255); o.push(Buffer.from([c.length]), c); } o.push(Buffer.from([0])); return Buffer.concat(o); };
  out.gif_netscape_extra = Buffer.concat([g.subarray(0, ga), Buffer.from([0x21, 0xff, 11]), Buffer.from('NETSCAPE2.0'), Buffer.from([3, 1, 0, 0]), sub(tiff()), g.subarray(ga)]);
  const w = await webpWithGps({ lat, lng }); // VP8X + picture + EXIF + XMP; put the TIFF in an ICCP chunk after the VP8X
  const riff = (t, d) => { const h = Buffer.alloc(8); h.write(t, 0, 'latin1'); h.writeUInt32LE(d.length, 4); return Buffer.concat([h, d, d.length & 1 ? Buffer.from([0]) : Buffer.alloc(0)]); };
  const vp8xEnd = 12 + 8 + 10;
  const wb = Buffer.concat([w.subarray(12, vp8xEnd), riff('ICCP', tiff()), w.subarray(vp8xEnd)]);
  const wh = Buffer.alloc(12); wh.write('RIFF', 0, 'latin1'); wh.writeUInt32LE(4 + wb.length - 0, 4); wh.write('WEBP', 8, 'latin1');
  out.webp_iccp = Buffer.concat([wh, wb]);
  const box = (type, body) => { const h = Buffer.alloc(8); h.writeUInt32BE(8 + body.length); h.write(type, 4, 'latin1'); return Buffer.concat([h, body]); };
  const heic = heicWithGps({ lat: 1, lng: 1 }).bytes; // its own metadata is fine: the point is the extra box
  out.heic_free_box = Buffer.concat([heic, box('free', tiff())]);
  out.heic_second_meta = Buffer.concat([heic, box('meta', Buffer.concat([Buffer.alloc(4), tiff()]))]);
  return out;
}
