/**
 * Cheap image dimension sniffing from container headers (no decoder needed).
 * Supports the three formats /api/stage accepts: JPEG, PNG, WebP.
 * Returns null when the header is malformed or unsupported, so callers can
 * reject the upload before it is base64-encoded and sent to Gemini.
 */
export interface ImageDims {
  width: number;
  height: number;
}

export function readPngDims(buf: Buffer): ImageDims | null {
  // 8-byte signature, then IHDR chunk: length(4) "IHDR"(4) width(4) height(4)
  if (buf.length < 24) return null;
  if (buf.toString("ascii", 12, 16) !== "IHDR") return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

export function readJpegDims(buf: Buffer): ImageDims | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = buf[i + 1];
    if (marker === undefined) return null;
    // Padding / standalone markers
    if (marker === 0xff) { i++; continue; }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { i += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) return null; // EOI / SOS before any SOF
    const segLen = buf.readUInt16BE(i + 2);
    if (segLen < 2) return null;
    const isSOF =
      (marker >= 0xc0 && marker <= 0xcf) && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSOF) {
      if (i + 9 > buf.length) return null;
      const height = buf.readUInt16BE(i + 5);
      const width = buf.readUInt16BE(i + 7);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    i += 2 + segLen;
  }
  return null;
}

export function readWebpDims(buf: Buffer): ImageDims | null {
  if (buf.length < 30) return null;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WEBP") return null;
  const chunk = buf.toString("ascii", 12, 16);
  if (chunk === "VP8 ") {
    // Key frame: 3-byte frame tag, 3-byte start code 9d 01 2a, then 14-bit width/height
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === "VP8L") {
    if (buf[20] !== 0x2f) return null;
    const b0 = buf[21] ?? 0, b1 = buf[22] ?? 0, b2 = buf[23] ?? 0, b3 = buf[24] ?? 0;
    const width = 1 + (((b1 & 0x3f) << 8) | b0);
    const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
    return { width, height };
  }
  if (chunk === "VP8X") {
    // 24-bit canvas width-1 / height-1 at offsets 24 and 27
    const width = 1 + (buf.readUIntLE(24, 3));
    const height = 1 + (buf.readUIntLE(27, 3));
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

export function readImageDimensions(buf: Buffer, mime: "image/jpeg" | "image/png" | "image/webp"): ImageDims | null {
  switch (mime) {
    case "image/png": return readPngDims(buf);
    case "image/jpeg": return readJpegDims(buf);
    case "image/webp": return readWebpDims(buf);
  }
}
