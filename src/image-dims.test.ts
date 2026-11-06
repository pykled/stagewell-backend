import { describe, expect, test } from "bun:test";
import { readImageDimensions, readJpegDims, readPngDims, readWebpDims } from "./lib/image-dims";

function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(33, 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

function jpeg(width: number, height: number, withApp1 = true): Buffer {
  const parts: Buffer[] = [Buffer.from([0xff, 0xd8])];
  if (withApp1) {
    // APP1 segment with 100 bytes of payload
    const app1 = Buffer.alloc(2 + 2 + 100, 0);
    app1[0] = 0xff; app1[1] = 0xe1; app1.writeUInt16BE(102, 2);
    parts.push(app1);
  }
  // SOF0: FF C0, len 17, precision 8, height, width, components 3
  const sof = Buffer.alloc(2 + 17, 0);
  sof[0] = 0xff; sof[1] = 0xc0; sof.writeUInt16BE(17, 2); sof[4] = 8;
  sof.writeUInt16BE(height, 5); sof.writeUInt16BE(width, 7); sof[9] = 3;
  parts.push(sof, Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

function webpVp8x(width: number, height: number): Buffer {
  const b = Buffer.alloc(30, 0);
  b.write("RIFF", 0, "ascii"); b.writeUInt32LE(22, 4); b.write("WEBP", 8, "ascii");
  b.write("VP8X", 12, "ascii"); b.writeUInt32LE(10, 16);
  b.writeUIntLE(width - 1, 24, 3); b.writeUIntLE(height - 1, 27, 3);
  return b;
}

function webpVp8l(width: number, height: number): Buffer {
  const b = Buffer.alloc(30, 0);
  b.write("RIFF", 0, "ascii"); b.write("WEBP", 8, "ascii"); b.write("VP8L", 12, "ascii");
  b[20] = 0x2f;
  const w = width - 1, h = height - 1;
  const bits = (w & 0x3fff) | ((h & 0x3fff) << 14); // 14 bits each, then alpha/version
  b.writeUInt32LE(bits >>> 0, 21);
  return b;
}

describe("image dimension sniffing", () => {
  test("PNG IHDR", () => {
    expect(readPngDims(png(4032, 3024))).toEqual({ width: 4032, height: 3024 });
    expect(readPngDims(Buffer.alloc(10))).toBeNull();
  });

  test("JPEG SOF0 after APP1", () => {
    expect(readJpegDims(jpeg(3000, 2000))).toEqual({ width: 3000, height: 2000 });
    expect(readJpegDims(jpeg(640, 480, false))).toEqual({ width: 640, height: 480 });
    expect(readJpegDims(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))).toBeNull();
  });

  test("WebP VP8X and VP8L", () => {
    expect(readWebpDims(webpVp8x(5000, 4000))).toEqual({ width: 5000, height: 4000 });
    expect(readWebpDims(webpVp8l(1024, 768))).toEqual({ width: 1024, height: 768 });
    expect(readWebpDims(Buffer.alloc(30))).toBeNull();
  });

  test("dispatch by mime; declared mime that does not match bytes yields null", () => {
    expect(readImageDimensions(png(10, 10), "image/png")).toEqual({ width: 10, height: 10 });
    expect(readImageDimensions(png(10, 10), "image/jpeg")).toBeNull();
    expect(readImageDimensions(jpeg(10, 10), "image/webp")).toBeNull();
  });

  test("oversized declared dimensions are reported, so the route can reject them", () => {
    const huge = png(60000, 60000);
    const d = readPngDims(huge)!;
    expect(d.width * d.height).toBeGreaterThan(25_000_000);
  });
});
