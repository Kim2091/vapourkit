import { describe, expect, it, vi } from 'vitest';
import { JpegSplitter, MAX_PICTURES, nearestPicture, pictureStep, scrubCacheArgs } from './scrubCache';

vi.mock('./logger', () => ({ logger: new Proxy({}, { get: () => vi.fn() }) }));

const jpeg = (body: number[]) => Buffer.from([0xff, 0xd8, ...body, 0xff, 0xd9]);

describe('pictureStep', () => {
  it('keeps every frame of a short clip and spaces out a long one', () => {
    expect(pictureStep(1439)).toBe(1);
    expect(pictureStep(MAX_PICTURES)).toBe(1);
    expect(pictureStep(MAX_PICTURES + 1)).toBe(2);
    expect(pictureStep(24 * 3600)).toBe(11);
  });
});

describe('scrubCacheArgs', () => {
  it('selects every step-th frame only when frames are skipped', () => {
    expect(scrubCacheArgs('/v.mkv', 1).join(' ')).not.toContain('select=');
    expect(scrubCacheArgs('/v.mkv', 3).join(' ')).toContain("select='not(mod(n\\,3))'");
  });

  it('writes JPEGs to stdout, video only, never scaling up', () => {
    const args = scrubCacheArgs('/v.mkv', 1);
    expect(args.slice(-1)).toEqual(['pipe:1']);
    expect(args).toEqual(expect.arrayContaining(['-an', '-sn', 'mjpeg']));
    expect(args.join(' ')).toContain("min(ih,360)");
  });
});

describe('JpegSplitter', () => {
  it('finds each picture in one chunk', () => {
    const a = jpeg([1, 2, 3]);
    const b = jpeg([0xff, 0x00, 4]);
    expect(new JpegSplitter().push(Buffer.concat([a, b]))).toEqual([a.length, b.length]);
  });

  it('finds a picture split across chunks, even between FF and D9', () => {
    const a = jpeg([1, 2, 3, 4]);
    const b = jpeg([5]);
    const all = Buffer.concat([a, b]);
    const splitter = new JpegSplitter();
    const cut = a.length - 1; // between the FF and the D9 of the first end marker
    expect(splitter.push(all.subarray(0, cut))).toEqual([]);
    expect(splitter.push(all.subarray(cut, cut + 3))).toEqual([a.length]);
    expect(splitter.push(all.subarray(cut + 3))).toEqual([b.length]);
  });

  it('counts the bytes of a picture that spans many chunks', () => {
    const a = jpeg(Array.from({ length: 100 }, (_, i) => i % 200));
    const splitter = new JpegSplitter();
    const found: number[] = [];
    for (let i = 0; i < a.length; i += 7) found.push(...splitter.push(a.subarray(i, i + 7)));
    expect(found).toEqual([a.length]);
  });
});

describe('nearestPicture', () => {
  it('rounds to the nearest kept frame', () => {
    expect(nearestPicture(10, 1, 100)).toBe(10);
    expect(nearestPicture(10, 4, 100)).toBe(3);
    expect(nearestPicture(11, 4, 100)).toBe(3);
  });

  it('serves only what has been made, and the last one only when close', () => {
    expect(nearestPicture(5, 1, 0)).toBeNull();
    expect(nearestPicture(50, 1, 50)).toBe(49);
    expect(nearestPicture(60, 1, 50)).toBeNull();
    expect(nearestPicture(-1, 1, 50)).toBeNull();
  });
});
