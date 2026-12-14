import sharp from 'sharp';
import { describe, it, expect } from 'vitest';
import { applySourceAlpha, hasTransparency } from '../../src/tools/tool-runware-upscale.service.js';

// A cut-out as background removal makes it: the old background (brown) is still there under alpha 0.
async function cutout(): Promise<Buffer> {
  const w = 40, h = 40, px = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4, mug = x >= 10 && x < 30 && y >= 10 && y < 30;
    px.set(mug ? [200, 20, 20, 255] : [120, 80, 40, 0], i);
  }
  return sharp(px, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
}

describe('upscaling a cut-out', () => {
  it('knows a cut-out from a flat photo', async () => {
    expect(await hasTransparency(await cutout())).toBe(true);
    expect(await hasTransparency(await sharp({ create: { width: 8, height: 8, channels: 3, background: '#fff' } }).jpeg().toBuffer())).toBe(false);
    expect(await hasTransparency(await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 1 } } }).png().toBuffer())).toBe(false);
  });

  it('puts the transparency back on the flat JPEG the upscaler answers', async () => {
    const source = await cutout();
    const flatJpeg = await sharp(source).removeAlpha().resize(80, 80).jpeg().toBuffer(); // the old background shows again
    const out = Buffer.from(await applySourceAlpha(source, flatJpeg), 'base64');
    const meta = await sharp(out).metadata();
    expect([meta.format, meta.width, meta.height, meta.hasAlpha]).toEqual(['png', 80, 80, true]);
    const { data } = await sharp(out).raw().toBuffer({ resolveWithObject: true });
    const at = (x: number, y: number) => data[(y * 80 + x) * 4 + 3];
    expect(at(2, 2)).toBe(0);     // old background stays see-through
    expect(at(40, 40)).toBe(255); // the mug stays solid
  });
});
