import { describe, expect, it } from 'vitest';
import { RUNWARE_UPSCALE_IMAGE_ROUTES, UPSCALE_MAX_OUTPUT_PIXELS, runwareUpscaleImageTask, upscaleImageCostCap, upscaleImageFactor, upscaleImageQuality } from '../../src/cloud/media/jobs/runware-upscale.client.js';

const wonder = RUNWARE_UPSCALE_IMAGE_ROUTES['topazlabs/wonder-4']!;
const pruna = RUNWARE_UPSCALE_IMAGE_ROUTES['prunaai/p-image-upscale']!;

describe('upscale sizes up to 64 MP (15 Dec 2026)', () => {
  it('doubles a 12 MP phone photo, which the 16.8 MP limit used to refuse', () => {
    expect(UPSCALE_MAX_OUTPUT_PIXELS).toBe(8192 * 8192);
    expect(upscaleImageFactor(wonder, 2, 4032, 3024)).toBe(2);
    expect(upscaleImageFactor(wonder, 4, 2048, 2048)).toBe(4);
    expect(upscaleImageFactor(wonder, 4, 1024, 1024)).toBe(4);
    // Asked 4x on a phone photo: only 2x fits. The tool's price check refuses this before it gets here.
    expect(upscaleImageFactor(wonder, 4, 4032, 3024)).toBe(2);
    expect(() => upscaleImageFactor(wonder, 2, 6000, 4000)).toThrow(/already large/);
  });
  it('allows the list price for each output size and refuses a bill above it', () => {
    // Wonder: $0.0428 per 8 MP. Pruna: $0.01, $0.02, $0.04, $0.06 at 8, 16, 32, 64 MP.
    for (const [megapixels, wonderCost, prunaCost] of [[4, 42_800, 5_000], [8, 42_800, 10_000], [16, 85_600, 20_000], [24, 128_400, 40_000], [32, 171_200, 40_000], [48, 256_800, 60_000], [64, 342_400, 60_000]] as const) {
      const pixels = megapixels * 1024 * 1024;
      expect(upscaleImageCostCap(wonder, pixels), `wonder ${megapixels}`).toBeGreaterThanOrEqual(wonderCost);
      expect(upscaleImageCostCap(wonder, pixels), `wonder ${megapixels}`).toBeLessThan(wonderCost * 2.2);
      expect(upscaleImageCostCap(pruna, pixels), `pruna ${megapixels}`).toBeGreaterThanOrEqual(prunaCost);
    }
  });
  it('asks for a lighter JPEG as the result grows, so it can still be stored', () => {
    expect(upscaleImageQuality(4096 * 4096)).toBe(95);
    expect(upscaleImageQuality(8064 * 6048 / 2)).toBe(90);
    expect(upscaleImageQuality(8064 * 6048)).toBe(85);
    const task = runwareUpscaleImageTask(wonder, { taskUUID: '0b0e7a52-5b8e-4a44-9d0c-1f2a3b4c5d6e', imageUrl: 'https://example.com/p.jpg', factor: 2, outputPixels: 8064 * 6048 });
    expect(task).toMatchObject({ upscaleFactor: 2, outputQuality: 85, model: 'topazlabs:wonder@4' });
  });
});
