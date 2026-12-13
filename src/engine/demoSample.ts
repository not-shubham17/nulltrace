import { concatBytes, crc32, encodeAscii, encodeUtf8, writeU16BE, writeU32BE } from './bytes';

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = encodeAscii(type);
  const out = new Uint8Array(12 + data.byteLength);
  writeU32BE(out, 0, data.byteLength);
  out.set(typeBytes, 4);
  out.set(data, 8);
  const crc = crc32([typeBytes, data]);
  writeU32BE(out, 8 + data.byteLength, crc);
  return out;
}

function buildExifWithGpsAndCamera(): Uint8Array {
  // Minimal Big-Endian TIFF inside "Exif\0\0" containing Make, Model, Software, Orientation, GPSIFD (Lat/Lon)
  const make = encodeAscii('Leica Camera AG\0'); // 16 bytes
  const model = encodeAscii('M11 Monochrom\0'); // 14 bytes
  const software = encodeAscii('Firmware 2.1.0\0'); // 15 bytes
  const dt = encodeAscii('2026:12:13 17:42:09\0'); // 20 bytes

  // IFD0: 6 entries -> Offset 8 + 2 + 6*12 + 4 = 86
  const ifd0Count = 6;
  const afterIfd0 = 8 + 2 + ifd0Count * 12 + 4; // 86
  const makeOff = afterIfd0;
  const modelOff = makeOff + make.byteLength;
  const softOff = modelOff + model.byteLength;
  const dtOff = softOff + software.byteLength;
  const gpsIfdOff = dtOff + dt.byteLength; // align 2

  // GPS IFD: 4 entries (LatRef, Lat, LonRef, Lon)
  const gpsCount = 4;
  const afterGpsIfd = gpsIfdOff + 2 + gpsCount * 12 + 4;
  const latValsOff = afterGpsIfd; // 3 rationals = 24 bytes
  const lonValsOff = latValsOff + 24; // 3 rationals = 24 bytes
  const tiffLen = lonValsOff + 24;

  const tiff = new Uint8Array(tiffLen);
  tiff.set([0x4d, 0x4d, 0x00, 0x2a], 0); // MM 42
  writeU32BE(tiff, 4, 8);

  writeU16BE(tiff, 8, ifd0Count);
  const writeIfdEntry = (pos: number, tag: number, type: number, count: number, valOrOff: number) => {
    writeU16BE(tiff, pos, tag);
    writeU16BE(tiff, pos + 2, type);
    writeU32BE(tiff, pos + 4, count);
    writeU32BE(tiff, pos + 8, valOrOff);
  };

  let p = 10;
  writeIfdEntry(p, 0x010f, 2, make.byteLength, makeOff); p += 12;
  writeIfdEntry(p, 0x0110, 2, model.byteLength, modelOff); p += 12;
  // Orientation = 6 (SHORT inline in high 16 bits of 4-byte field)
  writeU16BE(tiff, p, 0x0112); writeU16BE(tiff, p + 2, 3); writeU32BE(tiff, p + 4, 1); writeU16BE(tiff, p + 8, 6); p += 12;
  writeIfdEntry(p, 0x0131, 2, software.byteLength, softOff); p += 12;
  writeIfdEntry(p, 0x0132, 2, dt.byteLength, dtOff); p += 12;
  writeIfdEntry(p, 0x8825, 4, 1, gpsIfdOff); p += 12;
  writeU32BE(tiff, p, 0);

  tiff.set(make, makeOff);
  tiff.set(model, modelOff);
  tiff.set(software, softOff);
  tiff.set(dt, dtOff);

  // GPS IFD
  writeU16BE(tiff, gpsIfdOff, gpsCount);
  let gp = gpsIfdOff + 2;
  // GPSLatitudeRef = "N\0"
  writeU16BE(tiff, gp, 0x0001); writeU16BE(tiff, gp + 2, 2); writeU32BE(tiff, gp + 4, 2); tiff[gp + 8] = 0x4e; gp += 12;
  writeIfdEntry(gp, 0x0002, 5, 3, latValsOff); gp += 12;
  // GPSLongitudeRef = "E\0"
  writeU16BE(tiff, gp, 0x0003); writeU16BE(tiff, gp + 2, 2); writeU32BE(tiff, gp + 4, 2); tiff[gp + 8] = 0x45; gp += 12;
  writeIfdEntry(gp, 0x0004, 5, 3, lonValsOff); gp += 12;
  writeU32BE(tiff, gp, 0);

  // 47 deg 22 min 37 sec
  writeU32BE(tiff, latValsOff, 47); writeU32BE(tiff, latValsOff + 4, 1);
  writeU32BE(tiff, latValsOff + 8, 22); writeU32BE(tiff, latValsOff + 12, 1);
  writeU32BE(tiff, latValsOff + 16, 37); writeU32BE(tiff, latValsOff + 20, 1);
  // 8 deg 32 min 28 sec
  writeU32BE(tiff, lonValsOff, 8); writeU32BE(tiff, lonValsOff + 4, 1);
  writeU32BE(tiff, lonValsOff + 8, 32); writeU32BE(tiff, lonValsOff + 12, 1);
  writeU32BE(tiff, lonValsOff + 16, 28); writeU32BE(tiff, lonValsOff + 20, 1);

  return concatBytes([encodeAscii('Exif\0\0'), tiff]);
}

function makeSampleJpegWithMetadata(): Uint8Array {
  // Valid 1x1 grayscale JPEG with injected APP1 EXIF, APP1 XMP, COM comment
  const baseJpeg = new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xdb, 0x00, 0x43, 0x00,
    ...new Array(64).fill(16), // DQT
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00, // SOF0 1x1
    0xff, 0xc4, 0x00, 0x1f, 0x00, 0x00, 0x01, 0x05, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, // DHT DC
    0xff, 0xc4, 0x00, 0x1f, 0x10, 0x00, 0x02, 0x01, 0x03, 0x03, 0x02, 0x04, 0x03, 0x05, 0x05, 0x04, 0x04, 0x00, 0x00, 0x01, 0x7d, 0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, // DHT AC
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, // SOS
    0x7f, 0x00, // minimal scan byte
    0xff, 0xd9, // EOI
  ]);

  const exifPayload = buildExifWithGpsAndCamera();
  const app1ExifHdr = new Uint8Array(4);
  app1ExifHdr[0] = 0xff; app1ExifHdr[1] = 0xe1;
  writeU16BE(app1ExifHdr, 2, exifPayload.byteLength + 2);

  const xmpPayload = encodeUtf8(
    'http://ns.adobe.com/xap/1.0/\0<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:CreatorTool="Lightroom Classic 14.0"><dc:creator>Studio Archive</dc:creator></rdf:Description></rdf:RDF></x:xmpmeta>'
  );
  const app1XmpHdr = new Uint8Array(4);
  app1XmpHdr[0] = 0xff; app1XmpHdr[1] = 0xe1;
  writeU16BE(app1XmpHdr, 2, xmpPayload.byteLength + 2);

  const comPayload = encodeUtf8('Secret internal comment + serial #SN994812');
  const comHdr = new Uint8Array(4);
  comHdr[0] = 0xff; comHdr[1] = 0xfe;
  writeU16BE(comHdr, 2, comPayload.byteLength + 2);

  return concatBytes([
    baseJpeg.subarray(0, 2),
    app1ExifHdr, exifPayload,
    app1XmpHdr, xmpPayload,
    comHdr, comPayload,
    baseJpeg.subarray(2),
  ]);
}

function makeSamplePngWithMetadata(): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  // 2x2 RGBA IHDR
  const ihdr = new Uint8Array([
    0x00, 0x00, 0x00, 0x02,
    0x00, 0x00, 0x00, 0x02,
    0x08, 0x02, 0x00, 0x00, 0x00,
  ]);
  const text1 = makePngChunk('tEXt', encodeAscii('Author\0John Doe (Studio Workstation)'));
  const text2 = makePngChunk('tEXt', encodeAscii('Software\0Adobe Photoshop 2026 (macOS)'));
  const timeChunk = makePngChunk('tIME', new Uint8Array([0x07, 0xea, 12, 13, 17, 45, 0]));
  const exifChunk = makePngChunk('eXIf', buildExifWithGpsAndCamera().subarray(6));
  // Valid zlib-compressed 2x2 RGB scanlines
  const idat = makePngChunk('IDAT', new Uint8Array([
    0x78, 0x9c, 0x63, 0xf8, 0xff, 0xff, 0x3f, 0x03, 0x29, 0x80, 0x89, 0x00, 0x00, 0x13, 0xf6, 0x02, 0xfe,
  ]));
  const iend = makePngChunk('IEND', new Uint8Array(0));
  return concatBytes([sig, makePngChunk('IHDR', ihdr), text1, text2, timeChunk, exifChunk, idat, iend]);
}

function makeBox(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.byteLength);
  writeU32BE(out, 0, out.byteLength);
  out.set(encodeAscii(type), 4);
  out.set(payload, 8);
  return out;
}

function makeSampleMp4WithMetadata(): Uint8Array {
  const ftyp = makeBox('ftyp', encodeAscii('isom\0\0\x02\0isomiso2mp41'));
  const mvhdPayload = new Uint8Array(100);
  writeU32BE(mvhdPayload, 4, 3880012345); // creation_time leak
  writeU32BE(mvhdPayload, 8, 3880012400); // modification_time leak
  writeU32BE(mvhdPayload, 12, 1000);
  writeU32BE(mvhdPayload, 16, 1000);
  const mvhd = makeBox('mvhd', mvhdPayload);

  const hdlrPayload = concatBytes([new Uint8Array(24), encodeAscii('Core Media Video (iPhone 16 Pro)\0')]);
  hdlrPayload.set(encodeAscii('vide'), 8);
  const hdlr = makeBox('hdlr', hdlrPayload);

  const stcoPayload = new Uint8Array(12);
  writeU32BE(stcoPayload, 4, 1);
  // Chunk offset will be patched after measuring moov
  const stcoPlaceholder = makeBox('stco', stcoPayload);
  const stbl = makeBox('stbl', stcoPlaceholder);
  const minf = makeBox('minf', stbl);
  const mdhdPayload = new Uint8Array(24);
  writeU32BE(mdhdPayload, 4, 3880012345);
  writeU32BE(mdhdPayload, 8, 3880012400);
  const mdhd = makeBox('mdhd', mdhdPayload);
  const mdia = makeBox('mdia', concatBytes([mdhd, hdlr, minf]));
  const tkhdPayload = new Uint8Array(84);
  writeU32BE(tkhdPayload, 4, 3880012345);
  writeU32BE(tkhdPayload, 8, 3880012400);
  const tkhd = makeBox('tkhd', tkhdPayload);
  const trak = makeBox('trak', concatBytes([tkhd, mdia]));

  const gpsData = makeBox('data', concatBytes([new Uint8Array(8), encodeUtf8('+47.3769+008.5417/')]));
  const gpsItem = makeBox('\xa9xyz', gpsData);
  const toolData = makeBox('data', concatBytes([new Uint8Array(8), encodeUtf8('Apple iOS 20.1 QuickTime')]));
  const toolItem = makeBox('\xa9too', toolData);
  const ilst = makeBox('ilst', concatBytes([gpsItem, toolItem]));
  const meta = makeBox('meta', concatBytes([new Uint8Array(4), ilst]));
  const udta = makeBox('udta', meta);

  const moovPreliminary = makeBox('moov', concatBytes([mvhd, trak, udta]));
  const mdatPayload = new Uint8Array([0x00, 0x00, 0x00, 0x04, 0xde, 0xad, 0xbe, 0xef]);
  const mdatOffset = ftyp.byteLength + moovPreliminary.byteLength + 8;

  writeU32BE(stcoPayload, 8, mdatOffset);
  const stblReal = makeBox('stbl', makeBox('stco', stcoPayload));
  const minfReal = makeBox('minf', stblReal);
  const mdiaReal = makeBox('mdia', concatBytes([mdhd, hdlr, minfReal]));
  const trakReal = makeBox('trak', concatBytes([tkhd, mdiaReal]));
  const moovReal = makeBox('moov', concatBytes([mvhd, trakReal, udta]));
  const mdat = makeBox('mdat', mdatPayload);

  return concatBytes([ftyp, moovReal, mdat]);
}

export function createSyntheticTestFiles(): Array<{ name: string; bytes: Uint8Array }> {
  return [
    { name: 'leica_street_gps.jpg', bytes: makeSampleJpegWithMetadata() },
    { name: 'studio_render_exif.png', bytes: makeSamplePngWithMetadata() },
    { name: 'iphone_capture_gps.mp4', bytes: makeSampleMp4WithMetadata() },
  ];
}
