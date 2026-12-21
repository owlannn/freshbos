import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { decodePngRgb } from "./pdf-image";

/** A PNG with one IDAT chunk holding `idat` (the decoder doesn't check CRCs). */
function png(width: number, height: number, depth: number, colorType: number, idat: Uint8Array) {
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    new DataView(out.buffer).setUint32(0, data.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(data, 8);
    return out;
  };
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, width);
  new DataView(ihdr.buffer).setUint32(4, height);
  ihdr.set([depth, colorType, 0, 0, 0], 8);
  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return new Uint8Array(
    Buffer.concat([
      signature,
      chunk("IHDR", ihdr),
      chunk("IDAT", idat),
      chunk("IEND", new Uint8Array()),
    ]),
  );
}

describe("decodePngRgb", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("inflates only what the pixels need, and skips a PNG too big to hold", async () => {
    // 64 MB of zeros deflates to about 64 KB.
    const bomb = new Uint8Array(
      await new Response(
        new Blob([new Uint8Array(64 * 1024 * 1024)])
          .stream()
          .pipeThrough(new CompressionStream("deflate")),
      ).arrayBuffer(),
    );
    const Real = DecompressionStream;
    let inflated = 0;
    vi.stubGlobal(
      "DecompressionStream",
      class {
        writable: WritableStream;
        readable: ReadableStream;
        constructor(format: CompressionFormat) {
          const real = new Real(format);
          this.writable = real.writable;
          this.readable = real.readable.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              transform(chunk, out) {
                inflated += chunk.length;
                out.enqueue(chunk);
              },
            }),
          );
        }
      },
    );
    expect(await decodePngRgb(png(1, 1, 8, 2, bomb))).toMatchObject({ width: 1, height: 1 });
    expect(inflated).toBeLessThan(1024 * 1024);
    // 2000×2000 16-bit RGBA: under the pixel limit, but 32 MB of scanlines.
    expect(await decodePngRgb(png(2000, 2000, 16, 6, bomb))).toBeNull();
  });
});
