// A JPEG with an EXIF block, built from a few bytes (hard rule 3: no binaries in git). Shared by the photo-meta and photo-place tests.
/** GPS (lat, lng in degrees) and/or a DateTimeOriginal. Little-endian, as most phones write; `big` writes big-endian. */
export function jpegWith({ lat, lng, taken, latRef = lat < 0 ? 'S' : 'N', lngRef = lng < 0 ? 'W' : 'E', big = false }) {
  const w16 = (v) => { const b = Buffer.alloc(2); big ? b.writeUInt16BE(v) : b.writeUInt16LE(v); return b; };
  const w32 = (v) => { const b = Buffer.alloc(4); big ? b.writeUInt32BE(v) : b.writeUInt32LE(v); return b; };
  const rationals = (value) => {
    const abs = Math.abs(value);
    const d = Math.floor(abs); const m = Math.floor((abs - d) * 60); const s = Math.round(((abs - d) * 60 - m) * 60 * 10000);
    return Buffer.concat([w32(d), w32(1), w32(m), w32(1), w32(s), w32(10000)]);
  };
  const entry = (tag, type, count, valueOrOffset) => Buffer.concat([w16(tag), w16(type), w32(count), valueOrOffset]);
  const hasGps = lat !== undefined;
  const hasTime = taken !== undefined;
  // Layout: header(8) | IFD0 | [Exif IFD] | [GPS IFD] | data
  const ifd0Entries = (hasTime ? 1 : 0) + (hasGps ? 1 : 0);
  const ifd0Size = 2 + ifd0Entries * 12 + 4;
  let cursor = 8 + ifd0Size;
  const exifIfdAt = cursor; const exifIfdSize = hasTime ? 2 + 12 + 4 : 0; cursor += exifIfdSize;
  const gpsIfdAt = cursor; const gpsIfdSize = hasGps ? 2 + 4 * 12 + 4 : 0; cursor += gpsIfdSize;
  const timeAt = cursor; const timeBytes = hasTime ? Buffer.from(`${taken}\0`, 'latin1') : Buffer.alloc(0); cursor += timeBytes.length;
  const latAt = cursor; cursor += hasGps ? 24 : 0;
  const lngAt = cursor; cursor += hasGps ? 24 : 0;
  const parts = [Buffer.from(big ? 'MM' : 'II', 'latin1'), w16(42), w32(8)];
  const ifd0 = [w16(ifd0Entries)];
  if (hasTime) ifd0.push(entry(0x8769, 4, 1, w32(exifIfdAt)));
  if (hasGps) ifd0.push(entry(0x8825, 4, 1, w32(gpsIfdAt)));
  ifd0.push(w32(0));
  parts.push(...ifd0);
  if (hasTime) parts.push(w16(1), entry(0x9003, 2, timeBytes.length, w32(timeAt)), w32(0));
  if (hasGps) {
    parts.push(w16(4),
      entry(1, 2, 2, Buffer.concat([Buffer.from(`${latRef}\0`, 'latin1'), Buffer.alloc(2)])),
      entry(2, 5, 3, w32(latAt)),
      entry(3, 2, 2, Buffer.concat([Buffer.from(`${lngRef}\0`, 'latin1'), Buffer.alloc(2)])),
      entry(4, 5, 3, w32(lngAt)),
      w32(0));
  }
  if (hasTime) parts.push(timeBytes);
  if (hasGps) parts.push(rationals(lat), rationals(lng));
  const tiff = Buffer.concat(parts);
  const app1 = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const length = Buffer.alloc(2); length.writeUInt16BE(app1.length + 2);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), length, app1, Buffer.from([0xff, 0xd9])]);
}

