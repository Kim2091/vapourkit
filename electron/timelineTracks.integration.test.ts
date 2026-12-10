import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { buildPipeFFmpegArgs, timelineFilterGraph, type PipeArgsInput } from './ffmpegPipeArgs';
import { filterScriptOption, filterScriptPathFor } from './filterScript';
import { timelineTracksFor } from './timelineTracks';
import type { ResolvedAudioLane, ResolvedSubtitleLane } from './mediaTracks';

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

// A timeline keeping an ASS track: the cut track is text only, so the fonts
// its file carries come from that file, into a Matroska output.
describe.skipIf(process.env.VK_MEDIA_TESTS !== '1')('a timeline\'s styled subtitles through real FFmpeg', () => {
  let dir: string; let source: string; let cutAss: string;
  const ass = [
    '[Script Info]', 'ScriptType: v4.00+', '', '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Default,Funky,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,1,0,2,10,10,10,1',
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: 0,0:00:00.50,0:00:01.50,Default,,0,0,0,,Hello', '',
  ].join('\n');
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vk-timeline-fonts-'));
    source = join(dir, 'episode.mkv');
    writeFileSync(join(dir, 'source.ass'), ass, 'utf-8');
    writeFileSync(join(dir, 'Funky.otf'), Buffer.alloc(512, 7));
    const built = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=24:duration=4', '-i', join(dir, 'source.ass'),
      '-attach', join(dir, 'Funky.otf'), '-metadata:s:t', 'mimetype=font/otf', '-metadata:s:t', 'filename=Funky.otf',
      '-map', '0:v', '-map', '1:s', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:s', 'copy', '-y', source], { encoding: 'utf8', timeout: 30000 });
    expect(built.status, built.stderr).toBe(0);
    cutAss = join(dir, 'cut.ass');
    writeFileSync(cutAss, ass, 'utf-8');
  }, 40000);
  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  const render = async (outputName: string) => {
    const lane = { token: 'src:0', origin: 'source', ordinal: 0, enabled: true, delayMs: 0, isDefault: true, forced: false, burnIn: false } as ResolvedSubtitleLane;
    const output = join(dir, outputName);
    const tracks = timelineTracksFor({
      edl: { fps: [24, 1], frames: 48, items: [{ path: source, start: 0, duration: 2 }] },
      sourceOf: () => ({ hasAudio: false, audioStreams: 0, formatStart: 0 }),
      audio: [], subtitles: [{ file: cutAss, lane, fontsFrom: source }], fallback: null, outputPath: output,
    });
    const args = buildPipeFFmpegArgs({
      inputPath: source, outputPath: output,
      metadata: { hasAudio: false, hasSubtitles: true, dar: null, duration: 4, startTime: 0, audioStreams: 0, subtitleStreams: 1 },
      outputInfo: { frames: 48, resolution: '160x90', fps: 24, fpsString: '24/1', pixelFormat: 'YUV420P8' },
      ffmpegConfig: { videoArgs: ['-c:v', 'libx264', '-preset', 'ultrafast'] },
      audioTrim: { start: null, duration: null, exact: true }, timelineAudio: tracks, previewEnabled: false,
    });
    const producer = spawn('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=24:duration=2',
      '-c:v', 'rawvideo', '-pix_fmt', 'yuv420p', '-f', 'matroska', '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const consumer = spawn('ffmpeg', args, { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
    let error = ''; for (const child of [producer, consumer]) child.stderr!.on('data', data => { error = (error + data.toString()).slice(-10000); });
    consumer.stdout!.resume(); consumer.stdin!.on('error', () => {}); producer.stdout!.pipe(consumer.stdin!);
    const statuses = await Promise.all([producer, consumer].map(child => new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); })));
    expect(statuses, error).toEqual([0, 0]);
    const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name:stream_tags=filename', '-of', 'json', output], { encoding: 'utf8' });
    return JSON.parse(probe.stdout).streams as Array<{ codec_type: string; codec_name?: string; tags?: { filename?: string } }>;
  };

  it('carries the video\'s attached fonts with its kept ASS track into MKV', async () => {
    const streams = await render('out.mkv');
    expect(streams.map(stream => stream.codec_type)).toEqual(['video', 'subtitle', 'attachment']);
    expect(streams[2].tags?.filename).toBe('Funky.otf');
  }, 40000);

  it('leaves them out of MP4, which cannot hold them, and still writes the file', async () => {
    const streams = await render('out.mp4');
    expect(streams.map(stream => stream.codec_type)).toEqual(['video', 'subtitle']);
    expect(streams[1].codec_name).toBe('mov_text');
  }, 40000);

  // The unedited path: the video's own SRT and ASS, which MP4 cannot copy.
  it('writes the video\'s SRT and ASS into MP4 as mov_text, and copies them with fonts into MKV', async () => {
    const withSrt = join(dir, 'two-subs.mkv');
    writeFileSync(join(dir, 'source.srt'), '1\n00:00:00,500 --> 00:00:01,500\nHello\n', 'utf-8');
    const built = spawnSync('ffmpeg', ['-v', 'error', '-i', source, '-i', join(dir, 'source.srt'),
      '-map', '0', '-map', '1:s', '-c', 'copy', '-y', withSrt], { encoding: 'utf8', timeout: 30000 });
    expect(built.status, built.stderr).toBe(0);
    const sourceTracks = [
      { type: 'subtitle' as const, index: 1, ordinal: 0, codec: 'ass', isDefault: true, forced: false },
      { type: 'subtitle' as const, index: 3, ordinal: 1, codec: 'subrip', isDefault: false, forced: false },
    ];
    const run = async (outputName: string) => {
      const output = join(dir, outputName);
      const args = buildPipeFFmpegArgs({
        inputPath: withSrt, outputPath: output, sourceTracks,
        metadata: { hasAudio: false, hasSubtitles: true, dar: null, duration: 4, startTime: 0, audioStreams: 0, subtitleStreams: 2 },
        outputInfo: { frames: 48, resolution: '160x90', fps: 24, fpsString: '24/1', pixelFormat: 'YUV420P8' },
        ffmpegConfig: { videoArgs: ['-c:v', 'libx264', '-preset', 'ultrafast'] },
        audioTrim: { start: null, duration: null, exact: true }, previewEnabled: false,
      });
      const producer = spawn('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=24:duration=2',
        '-c:v', 'rawvideo', '-pix_fmt', 'yuv420p', '-f', 'matroska', '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
      const consumer = spawn('ffmpeg', args, { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
      let error = ''; for (const child of [producer, consumer]) child.stderr!.on('data', data => { error = (error + data.toString()).slice(-10000); });
      consumer.stdout!.resume(); consumer.stdin!.on('error', () => {}); producer.stdout!.pipe(consumer.stdin!);
      const statuses = await Promise.all([producer, consumer].map(child => new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); })));
      expect(statuses, error).toEqual([0, 0]);
      const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'json', output], { encoding: 'utf8' });
      return (JSON.parse(probe.stdout).streams as Array<{ codec_type: string; codec_name?: string }>).map(stream => `${stream.codec_type}:${stream.codec_name ?? ''}`);
    };
    expect(await run('plain.mp4')).toEqual(['video:h264', 'subtitle:mov_text', 'subtitle:mov_text']);
    expect(await run('plain.mkv')).toEqual(['video:h264', 'subtitle:ass', 'subtitle:subrip', 'attachment:']);
  }, 60000);
});
