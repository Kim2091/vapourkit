import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { buildPipeFFmpegArgs, timelineFilterGraph, type PipeArgsInput } from './ffmpegPipeArgs';
import { filterScriptOption, filterScriptPathFor } from './filterScript';
import { timelineTracksFor } from './timelineTracks';
import type { ResolvedAudioLane } from './mediaTracks';

// A long timeline through the real ffmpeg: 150 stretches of a source in a
// folder whose name has every character the graph parsers split on.
describe.skipIf(process.env.VK_MEDIA_TESTS !== '1')('a long timeline through real FFmpeg', () => {
  let dir: string; let work: string; let source: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vk-timeline-tests-'));
    const folder = join(dir, "C:\\Users\\Some One\\It's [a], b; c=d ü 日本");
    mkdirSync(folder);
    source = join(folder, 'episode.mkv');
    work = join(dir, 'work');
    mkdirSync(work);
    const built = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=24:duration=60',
      '-f', 'lavfi', '-i', "aevalsrc='0.4*sin(2*PI*(200+10*floor(t))*t)':s=48000:d=60",
      '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'flac', '-output_ts_offset', '0.5', '-y', source], { encoding: 'utf8', timeout: 60000 });
    expect(built.status, built.stderr).toBe(0);
  }, 70000);
  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it('cuts and joins every stretch from a graph file', async () => {
    const clips = 150;
    const items = Array.from({ length: clips }, (_, i) => (i % 25 === 7
      ? { path: null, start: 0, duration: 0.25 }
      : { path: source, start: 0.5 + ((i * 7.3) % 55), duration: 0.25 }));
    const lane = { token: 'src:0', origin: 'source', ordinal: 0, enabled: true, inheritMutedByGlobal: false, configuredAction: 'inherit',
      effectiveAction: 'copy', autoEncodedForDsp: false, gainDb: 0, loudnessNorm: false, delayMs: 0, isDefault: true } as ResolvedAudioLane;
    const output = join(dir, 'out.mkv');
    const tracks = timelineTracksFor({
      edl: { fps: [24, 1], frames: clips * 6, items },
      sourceOf: () => ({ hasAudio: true, audioStreams: 1, formatStart: 0.5 }),
      audio: [lane], subtitles: [], fallback: { codec: 'flac', channels: 2, sampleRate: 48000 }, outputPath: output,
    });
    const script = join(work, 'VSR_test.vpy');
    const input: PipeArgsInput = {
      inputPath: source, outputPath: output,
      metadata: { hasAudio: true, hasSubtitles: false, dar: null, duration: 60, startTime: 0.5, audioStreams: 1, subtitleStreams: 0 },
      outputInfo: { frames: clips * 6, resolution: '160x90', fps: 24, fpsString: '24/1', pixelFormat: 'YUV420P8' },
      ffmpegConfig: { videoArgs: ['-c:v', 'libx264', '-preset', 'ultrafast'] },
      audioTrim: { start: null, duration: null, exact: true }, timelineAudio: tracks,
    };
    const graphFile = filterScriptPathFor(script);
    writeFileSync(graphFile, timelineFilterGraph(input)!, 'utf-8');
    const option = await filterScriptOption('ffmpeg', script);
    const args = buildPipeFFmpegArgs({ ...input, filterScript: { option, file: basename(graphFile) } });
    expect(args.join(' ').length).toBeLessThan(1000);

    const producer = spawn('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc=size=160x90:rate=24:duration=${clips * 0.25}`,
      '-c:v', 'rawvideo', '-pix_fmt', 'yuv420p', '-f', 'matroska', '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const consumer = spawn('ffmpeg', args, { cwd: work, stdio: ['pipe', 'pipe', 'pipe'] });
    let error = ''; for (const child of [producer, consumer]) child.stderr!.on('data', data => { error = (error + data.toString()).slice(-10000); });
    consumer.stdout!.resume(); consumer.stdin!.on('error', () => {}); producer.stdout!.pipe(consumer.stdin!);
    const statuses = await Promise.all([producer, consumer].map(child => new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); })));
    expect(statuses, error).toEqual([0, 0]);

    // Every stretch is 12,000 samples at 48 kHz: the joined track is exactly their sum.
    const decoded = spawnSync('ffmpeg', ['-v', 'error', '-i', output, '-map', '0:a:0', '-ac', '1', '-f', 's16le', '-'], { timeout: 20000, maxBuffer: 64 << 20 });
    expect(decoded.status, decoded.stderr?.toString()).toBe(0);
    expect(decoded.stdout.length / 2).toBe(clips * 12000);
  }, 120000);
});
