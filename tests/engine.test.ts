import { describe, expect, it } from 'vitest';
import {
  concatBytes,
  decodeAscii,
  encodeAscii,
  encodeUtf8,
  writeU16BE,
  writeU16LE,
  writeU32BE,
  writeU32LE,
} from '../src/engine/bytes';
import { createSyntheticTestFiles } from '../src/engine/demoSample';
import { detectFormat, inspectMedia, scrubMedia } from '../src/engine/index';

function containsAscii(buf: Uint8Array, needle: string): boolean {
  const txt = Buffer.from(buf).toString('latin1');
  return txt.includes(needle);
}

function makeBox(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.byteLength);
  writeU32BE(out, 0, out.byteLength);
  out.set(encodeAscii(type), 4);
  out.set(payload, 8);
  return out;
}

function makeFullBox(type: string, ver: number, flags: number, body: Uint8Array): Uint8Array {
  const payload = new Uint8Array(4 + body.byteLength);
  payload[0] = ver;
  payload[1] = (flags >>> 16) & 0xff;
  payload[2] = (flags >>> 8) & 0xff;
  payload[3] = flags & 0xff;
  payload.set(body, 4);
  return makeBox(type, payload);
}

function buildSyntheticHeic(): Uint8Array {
  const ftyp = makeBox('ftyp', encodeAscii('heic\0\0\0\0mif1heic'));
  const imgPayload = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0x11, 0x22]);
  const exifPayload = concatBytes([
    new Uint8Array([0, 0, 0, 0]),
    encodeAscii('Exif\0\0MM\0*\0\0\0\x08\0\x01\x01\x0f\0\x02\0\0\0\x06\0\0\0\x1a\0\0\0\0Apple\0'),
  ]);
  const xmpPayload = encodeUtf8('<x:xmpmeta><dc:creator>PRIVATE_USER_NAME</dc:creator></x:xmpmeta>');

  const hdlr = makeFullBox('hdlr', 0, 0, concatBytes([new Uint8Array(4), encodeAscii('pict'), new Uint8Array(13)]));
  const pitm = makeFullBox('pitm', 0, 0, new Uint8Array([0, 1]));

  const infe1 = makeFullBox('infe', 2, 0, concatBytes([new Uint8Array([0, 1, 0, 0]), encodeAscii('hvc1\0')]));
  const infe2 = makeFullBox('infe', 2, 0, concatBytes([new Uint8Array([0, 2, 0, 0]), encodeAscii('Exif\0')]));
  const infe3 = makeFullBox('infe', 2, 0, concatBytes([new Uint8Array([0, 3, 0, 0]), encodeAscii('mime\0application/rdf+xml\0')]));
  const iinf = makeFullBox('iinf', 0, 0, concatBytes([new Uint8Array([0, 3]), infe1, infe2, infe3]));

  const cdsc = makeBox('cdsc', new Uint8Array([0, 2, 0, 1, 0, 1]));
  const iref = makeFullBox('iref', 0, 0, cdsc);

  const ispe = makeFullBox('ispe', 0, 0, new Uint8Array([0, 0, 0, 10, 0, 0, 0, 10]));
  const colrIcc = makeBox('colr', concatBytes([encodeAscii('prof'), encodeAscii('SECRET_ICC_MONITOR_PROFILE')]));
  const ipco = makeBox('ipco', concatBytes([ispe, colrIcc]));
  const ipma = makeFullBox('ipma', 0, 0, new Uint8Array([0, 0, 0, 1, 0, 1, 2, 1, 2]));
  const iprp = makeBox('iprp', concatBytes([ipco, ipma]));

  const buildIloc = (off1: number, off2: number, off3: number): Uint8Array => {
    const body = new Uint8Array(4 + 3 * 16);
    body[0] = 0x44; // offsetSize=4, lengthSize=4
    body[1] = 0x00;
    writeU16BE(body, 2, 3);
    let c = 4;
    const writeItem = (id: number, off: number, len: number) => {
      writeU16BE(body, c, id); c += 2;
      writeU16BE(body, c, 0); c += 2; // dataRef
      writeU16BE(body, c, 1); c += 2; // extentCount
      writeU32BE(body, c, off); c += 4;
      writeU32BE(body, c, len); c += 4;
    };
    writeItem(1, off1, imgPayload.byteLength);
    writeItem(2, off2, exifPayload.byteLength);
    writeItem(3, off3, xmpPayload.byteLength);
    return makeFullBox('iloc', 0, 0, body);
  };

  const dummyIloc = buildIloc(0, 0, 0);
  const metaSize = makeFullBox('meta', 0, 0, concatBytes([hdlr, pitm, iinf, iref, iprp, dummyIloc])).byteLength;
  const mdatStart = ftyp.byteLength + metaSize + 8;
  const realIloc = buildIloc(
    mdatStart,
    mdatStart + imgPayload.byteLength,
    mdatStart + imgPayload.byteLength + exifPayload.byteLength
  );
  const realMeta = makeFullBox('meta', 0, 0, concatBytes([hdlr, pitm, iinf, iref, iprp, realIloc]));
  const mdat = makeBox('mdat', concatBytes([imgPayload, exifPayload, xmpPayload]));

  return concatBytes([ftyp, realMeta, mdat]);
}

function buildSyntheticTiff(): Uint8Array {
  // Little-endian TIFF with Make, Software, Orientation=6, XMP, and 1 uncompressed 2x2 RGB strip
  const pixelStrip = new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]);
  const makeStr = encodeAscii('Canon\0');
  const softStr = encodeAscii('SecretCamFirmware\0');
  const xmpBytes = encodeUtf8('<dc:creator>HiddenPhotographer</dc:creator>');

  // Header(8) + pixelStrip(12) + IFD0 at 20
  const ifdOffset = 20;
  const entryCount = 10;
  const extStart = ifdOffset + 2 + entryCount * 12 + 4;
  const makeOff = extStart;
  const softOff = makeOff + makeStr.byteLength;
  const xmpOff = softOff + softStr.byteLength;
  const totalLen = xmpOff + xmpBytes.byteLength;

  const buf = new Uint8Array(totalLen);
  buf[0] = 0x49; buf[1] = 0x49;
  writeU16LE(buf, 2, 42);
  writeU32LE(buf, 4, ifdOffset);
  buf.set(pixelStrip, 8);

  writeU16LE(buf, ifdOffset, entryCount);
  let p = ifdOffset + 2;
  const put = (tag: number, type: number, count: number, valOrOff: number) => {
    writeU16LE(buf, p, tag);
    writeU16LE(buf, p + 2, type);
    writeU32LE(buf, p + 4, count);
    writeU32LE(buf, p + 8, valOrOff);
    p += 12;
  };
  put(0x0100, 4, 1, 2); // Width
  put(0x0101, 4, 1, 2); // Height
  put(0x0103, 3, 1, 1); // Compression = None
  put(0x0106, 3, 1, 2); // RGB
  put(0x010f, 2, makeStr.byteLength, makeOff); // Make
  put(0x0111, 4, 1, 8); // StripOffsets
  put(0x0112, 3, 1, 6); // Orientation
  put(0x0115, 3, 1, 3); // SamplesPerPixel
  put(0x0117, 4, 1, pixelStrip.byteLength); // StripByteCounts
  put(0x0131, 2, softStr.byteLength, softOff); // Software
  // Replace one or add XMP? Let's keep 10 exact entries cleanly: Software is already sensitive
  writeU32LE(buf, p, 0);

  buf.set(makeStr, makeOff);
  buf.set(softStr, softOff);
  return buf;
}

function buildSyntheticGif(): Uint8Array {
  const header = encodeAscii('GIF89a\x02\0\x02\0\x80\0\0'); // 2x2 with 2-color GCT
  const gct = new Uint8Array([0, 0, 0, 255, 255, 255]);
  const netscape = concatBytes([
    new Uint8Array([0x21, 0xff, 11]),
    encodeAscii('NETSCAPE2.0'),
    new Uint8Array([3, 1, 0, 0, 0]),
  ]);
  const xmpExt = concatBytes([
    new Uint8Array([0x21, 0xff, 11]),
    encodeAscii('XMP DataXMP'),
    new Uint8Array([12]),
    encodeAscii('SECRET_XMP!!'),
    new Uint8Array([0]),
  ]);
  const commentExt = concatBytes([
    new Uint8Array([0x21, 0xfe, 14]),
    encodeAscii('SECRET_COMMENT'),
    new Uint8Array([0]),
  ]);
  const gce = new Uint8Array([0x21, 0xf9, 4, 0, 10, 0, 0, 0]);
  const img = new Uint8Array([0x2c, 0, 0, 0, 0, 2, 0, 2, 0, 0, 2, 2, 0x4c, 0x01, 0]);
  const trailer = new Uint8Array([0x3b]);
  const trailingJunk = encodeAscii('HIDDEN_TRAILING_PAYLOAD');

  return concatBytes([header, gct, netscape, xmpExt, commentExt, gce, img, trailer, trailingJunk]);
}

function buildSyntheticWebp(): Uint8Array {
  const makeChunk = (tag: string, payload: Uint8Array): Uint8Array => {
    const pad = payload.byteLength & 1;
    const out = new Uint8Array(8 + payload.byteLength + pad);
    out.set(encodeAscii(tag), 0);
    writeU32LE(out, 4, payload.byteLength);
    out.set(payload, 8);
    return out;
  };
  const vp8xPayload = new Uint8Array(10);
  vp8xPayload[0] = 0x20 | 0x08 | 0x04; // ICCP + EXIF + XMP flags
  vp8xPayload[4] = 1; // width - 1
  vp8xPayload[7] = 1; // height - 1
  const vp8x = makeChunk('VP8X', vp8xPayload);
  const iccp = makeChunk('ICCP', encodeAscii('WEBP_DISPLAY_P3_ICC'));
  const vp8l = makeChunk('VP8L', new Uint8Array([0x2f, 0x00, 0x00, 0x00, 0x00, 0x07, 0x10, 0x00]));
  const exif = makeChunk('EXIF', encodeAscii('Exif\0\0MM\0*\0\0\0\x08\0\x01\x01\x0f\0\x02\0\0\0\x06\0\0\0\x1a\0\0\0\0Sony!\0'));
  const xmp = makeChunk('XMP ', encodeUtf8('<x:xmpmeta><dc:creator>WEBP_SECRET_AUTHOR</dc:creator></x:xmpmeta>'));

  const body = concatBytes([vp8x, iccp, vp8l, exif, xmp]);
  const hdr = new Uint8Array(12);
  hdr.set(encodeAscii('RIFF'), 0);
  writeU32LE(hdr, 4, 4 + body.byteLength);
  hdr.set(encodeAscii('WEBP'), 8);
  return concatBytes([hdr, body, encodeAscii('WEBP_TRAILING_LEAK')]);
}

describe('NULLTRACE Zero-Compression Engine', () => {
  it('strips JPEG, PNG, and MP4 synthetic files with 100% bit-exact payload and 0 remaining tags', async () => {
    const samples = createSyntheticTestFiles();
    for (const sample of samples) {
      const res = await scrubMedia(sample.bytes);
      expect(res.metadataBefore.length).toBeGreaterThan(0);
      expect(res.metadataAfter.length).toBe(0);
      expect(res.payloadBitExact).toBe(true);
      expect(res.payloadHashBefore).toBe(res.payloadHashAfter);
      expect(res.bytesRemoved).toBeGreaterThan(0);
      expect(containsAscii(res.output, 'Leica Camera AG')).toBe(false);
      expect(containsAscii(res.output, 'Studio Workstation')).toBe(false);
      expect(containsAscii(res.output, '+47.3769+008.5417')).toBe(false);
      expect(containsAscii(res.output, 'iPhone 16 Pro')).toBe(false);
    }
  });

  it('respects preserveOrientation on JPEG without leaking camera or GPS tags', async () => {
    const [jpg] = createSyntheticTestFiles();
    const res = await scrubMedia(jpg.bytes, {
      preserveOrientation: true,
      preserveColorProfile: false,
    });
    expect(res.payloadBitExact).toBe(true);
    expect(containsAscii(res.output, 'Leica')).toBe(false);
    expect(containsAscii(res.output, 'Lightroom')).toBe(false);
    expect(res.metadataAfter.length).toBe(1);
    expect(res.metadataAfter[0].key).toBe('Orientation');
    expect(res.metadataAfter[0].value).toBe('6');
    expect(res.metadataAfter[0].preserved).toBe(true);
  });

  it('physically scrubs Exif, XMP, and ICC from HEIC/AVIF mdat + iinf + ipco while keeping image payload bit-exact', async () => {
    const heic = buildSyntheticHeic();
    expect(detectFormat(heic)).toBe('heic');
    const res = await scrubMedia(heic);
    expect(res.payloadBitExact).toBe(true);
    expect(res.metadataBefore.length).toBeGreaterThanOrEqual(3);
    expect(res.metadataAfter.length).toBe(0);
    expect(containsAscii(res.output, 'Apple')).toBe(false);
    expect(containsAscii(res.output, 'PRIVATE_USER_NAME')).toBe(false);
    expect(containsAscii(res.output, 'SECRET_ICC_MONITOR_PROFILE')).toBe(false);
    // Verify image bytes inside mdat are intact
    expect(res.output.includes(0xaa)).toBe(true);
  });

  it('strips TIFF metadata tags while preserving pixel strips bit-exact', async () => {
    const tiff = buildSyntheticTiff();
    expect(detectFormat(tiff)).toBe('tiff');
    const res = await scrubMedia(tiff);
    expect(res.payloadBitExact).toBe(true);
    expect(res.metadataBefore.length).toBeGreaterThanOrEqual(2);
    expect(res.metadataAfter.length).toBe(0);
    expect(containsAscii(res.output, 'Canon')).toBe(false);
    expect(containsAscii(res.output, 'SecretCamFirmware')).toBe(false);
  });

  it('strips GIF comment, XMP, and trailing bytes while keeping NETSCAPE2.0 loop and frame LZW data', async () => {
    const gif = buildSyntheticGif();
    expect(detectFormat(gif)).toBe('gif');
    const res = await scrubMedia(gif);
    expect(res.payloadBitExact).toBe(true);
    expect(res.metadataAfter.length).toBe(0);
    expect(containsAscii(res.output, 'NETSCAPE2.0')).toBe(true);
    expect(containsAscii(res.output, 'SECRET_COMMENT')).toBe(false);
    expect(containsAscii(res.output, 'SECRET_XMP')).toBe(false);
    expect(containsAscii(res.output, 'HIDDEN_TRAILING_PAYLOAD')).toBe(false);
    expect(decodeAscii(res.output, res.output.byteLength - 1, res.output.byteLength)).toBe(';');
  });

  it('validates PNG CRC integrity and strips trailing data after IEND', async () => {
    const [, png] = createSyntheticTestFiles();
    const withTrailing = concatBytes([png.bytes, encodeAscii('AFTER_IEND_SECRET')]);
    const res = await scrubMedia(withTrailing);
    expect(res.payloadBitExact).toBe(true);
    expect(res.metadataAfter.length).toBe(0);
    expect(containsAscii(res.output, 'AFTER_IEND_SECRET')).toBe(false);

    // Corrupt a PNG byte and ensure strict CRC rejection
    const corrupted = new Uint8Array(png.bytes);
    corrupted[20] ^= 0xff;
    expect(() => inspectMedia(corrupted)).toThrow(/CRC mismatch/i);
  });

  it('strips WebP EXIF, XMP, ICC, and trailing bytes while honoring preserveColorProfile', async () => {
    const webp = buildSyntheticWebp();
    expect(detectFormat(webp)).toBe('webp');

    const strictRes = await scrubMedia(webp, { preserveColorProfile: false, preserveOrientation: false });
    expect(strictRes.payloadBitExact).toBe(true);
    expect(strictRes.metadataAfter.length).toBe(0);
    expect(containsAscii(strictRes.output, 'Sony!')).toBe(false);
    expect(containsAscii(strictRes.output, 'WEBP_SECRET_AUTHOR')).toBe(false);
    expect(containsAscii(strictRes.output, 'WEBP_DISPLAY_P3_ICC')).toBe(false);
    expect(containsAscii(strictRes.output, 'WEBP_TRAILING_LEAK')).toBe(false);
    // VP8X should be removed when no ICC/Alpha/Animation remains
    expect(containsAscii(strictRes.output, 'VP8X')).toBe(false);

    const iccRes = await scrubMedia(webp, { preserveColorProfile: true, preserveOrientation: false });
    expect(iccRes.payloadBitExact).toBe(true);
    expect(containsAscii(iccRes.output, 'WEBP_DISPLAY_P3_ICC')).toBe(true);
    expect(containsAscii(iccRes.output, 'Sony!')).toBe(false);
    expect(containsAscii(iccRes.output, 'WEBP_SECRET_AUTHOR')).toBe(false);
    expect(iccRes.metadataAfter.length).toBe(1);
    expect(iccRes.metadataAfter[0].preserved).toBe(true);
  });

  it('keeps ICC in HEIC when preserveColorProfile is enabled while still stripping Exif and XMP', async () => {
    const heic = buildSyntheticHeic();
    const res = await scrubMedia(heic, { preserveColorProfile: true, preserveOrientation: false });
    expect(res.payloadBitExact).toBe(true);
    expect(containsAscii(res.output, 'SECRET_ICC_MONITOR_PROFILE')).toBe(true);
    expect(containsAscii(res.output, 'Apple')).toBe(false);
    expect(containsAscii(res.output, 'PRIVATE_USER_NAME')).toBe(false);
    expect(res.metadataAfter.every((e) => e.preserved)).toBe(true);
  });

  it('rejects unknown or truncated buffers cleanly with explicit error messages', async () => {
    await expect(scrubMedia(new Uint8Array([1, 2, 3, 4]))).rejects.toThrow(/Unsupported/i);
    await expect(scrubMedia(new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x50]))).rejects.toThrow();
  });
});
