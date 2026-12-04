import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handleVideoRequest, parseRange, videoPathFromUrl, videoUrlFor } from './videoProtocol';
import { authorizePath, clearAuthorizedPaths } from './pathSecurity';

describe('video URLs', () => {
  it.each([
    'C:\\Videos\\out.mkv',
    '\\\\server\\share\\clip 01.mp4',
    '/home/user/Clips/say "hi" $& ünïcödé \\ back?#%.mkv',
    '/tmp/100% done #1?.webm',
  ])('round-trips %s', (filePath) => {
    expect(videoPathFromUrl(videoUrlFor(filePath, 123))).toBe(filePath);
  });

  it('matches the URL the renderer builds', () => {
    // src/hooks/useVideoProcessing.ts writes this shape by hand.
    const filePath = 'C:\\a b\\c.mkv';
    expect(videoUrlFor(filePath, 5)).toBe(`video://file/${encodeURIComponent(filePath)}?t=5`);
  });

  it('rejects other URLs and broken escapes', () => {
    expect(videoPathFromUrl('video://C:\\x.mkv')).toBeNull();
    expect(videoPathFromUrl('https://file/x')).toBeNull();
    expect(videoPathFromUrl('video://file/%E0%A4%A')).toBeNull();
    expect(videoPathFromUrl('video://file/?t=1')).toBeNull();
  });
});

describe('parseRange', () => {
  it.each([
    [null, null],
    ['bytes=0-', { start: 0, end: 99 }],
    ['bytes=10-19', { start: 10, end: 19 }],
    ['bytes=90-500', { start: 90, end: 99 }],
    ['bytes=-10', { start: 90, end: 99 }],
    ['bytes=-500', { start: 0, end: 99 }],
    ['bytes=100-', 'unsatisfiable'],
    ['bytes=20-10', 'unsatisfiable'],
    ['bytes=-0', 'unsatisfiable'],
    ['bytes=0-1,5-6', null],
    ['items=0-1', null],
    ['bytes=-', null],
  ] as const)('%s', (header, expected) => {
    expect(parseRange(header, 100)).toEqual(expected);
  });
});

describe('handleVideoRequest', () => {
  const dir = path.join(os.tmpdir(), `vk-video-protocol-${process.pid}`);
  const file = path.join(dir, 'clip #1 100%.mkv');
  const data = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));

  beforeAll(() => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, data);
    authorizePath('video-playback', file);
  });
  afterAll(() => {
    clearAuthorizedPaths('video-playback');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const get = (filePath: string, headers: Record<string, string> = {}, method = 'GET') =>
    handleVideoRequest(new Request(videoUrlFor(filePath), { method, headers }));

  it('sends the whole file without a Range header', async () => {
    const response = await get(file);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('video/x-matroska');
    expect(response.headers.get('Accept-Ranges')).toBe('bytes');
    expect(response.headers.get('Content-Length')).toBe('1000');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(data);
  });

  it('rejects unauthorized paths and non-video extensions with 403', async () => {
    const secret = path.join(dir, 'secret.txt');
    const otherVideo = path.join(dir, 'other.mkv');
    fs.writeFileSync(secret, 'top-secret');
    fs.writeFileSync(otherVideo, data);
    authorizePath('video-playback', secret);

    expect((await get(otherVideo)).status).toBe(403);
    expect((await get(secret)).status).toBe(403);
  });

  it('sends the requested range for seeking', async () => {
    const response = await get(file, { Range: 'bytes=500-599' });
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toBe('bytes 500-599/1000');
    expect(response.headers.get('Content-Length')).toBe('100');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(data.subarray(500, 600));
  });

  it('answers a range past the end with 416', async () => {
    const response = await get(file, { Range: 'bytes=5000-' });
    expect(response.status).toBe(416);
    expect(response.headers.get('Content-Range')).toBe('bytes */1000');
  });

  it('sends no body for HEAD', async () => {
    const response = await get(file, {}, 'HEAD');
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Length')).toBe('1000');
    expect(response.body).toBeNull();
  });

  it('404s an authorized missing file or directory', async () => {
    const missing = path.join(dir, 'missing.mkv');
    const folderNamedMkv = path.join(dir, 'folder.mkv');
    fs.mkdirSync(folderNamedMkv, { recursive: true });
    authorizePath('video-playback', missing);
    authorizePath('video-playback', folderNamedMkv);
    expect((await get(missing)).status).toBe(404);
    expect((await get(folderNamedMkv)).status).toBe(404);
  });

  it('400s a URL that is not ours', async () => {
    expect((await handleVideoRequest(new Request('video://other/x'))).status).toBe(400);
  });
});
