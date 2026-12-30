// electron/selfTest.ts
//
// `vapourkit --self-test[=<data dir>]`: an end-to-end check of the real
// pipeline without a window, for CI and for "does this build work on this
// machine". It runs the same code a user's first render does:
//
//   1. core setup into the data folder (Python, VapourSynth, BestSource,
//      the pinned FFmpeg build), skipped when that folder already has it; an
//      FFmpeg that is not the pinned build is replaced, as at a user's launch;
//   2. that FFmpeg's libsvtav1 is SVT-AV1-Essential and takes a speed;
//   3. a 10-frame synthetic clip made with FFmpeg;
//   4. a script from the real generator with CPU-only filters;
//   5. the real UpscaleExecutor, vspipe into FFmpeg: the default libx264,
//      then CPU AV1 from the simple settings (Essential, 10-bit);
//   6. ffprobe counts each output's frames and checks the AV1 one's format;
//   7. on Windows, that VapourSynth still has core.avs, which AviSynth
//      plugin support depends on.
//
// The data folder defaults to <tmp>/vapourkit-self-test and is kept between
// runs, so CI can cache it; it never touches the user's own install
// (bootstrap.ts points VAPOURKIT_DATA_DIR at it before anything loads).
// GPU backends are not exercised: CI has no GPU. With --self-test-models the
// plugins are installed too and every bundled model runs (modelSelfTest.ts).

// Before anything that loads 7zip-min, as main.ts does: the setup extracts
// archives with 7-Zip, whose binary has to be found outside the asar.
import './asarFix';
import { app } from 'electron';
import { spawnSync } from 'child_process';
import * as fs from 'fs-extra';
import * as path from 'path';
import { PATHS } from './constants';
import { configManager } from './configManager';
import { DependencyManager } from './dependencyManager';
import { FFmpegManager } from './ffmpegManager';
import { FFMPEG_BUILD } from './ffmpegBuild';
import { DEFAULT_ENCODING } from './encodingSettings';
import { VapourSynthScriptGenerator, type Filter } from './scriptGenerator';
import { UpscaleExecutor } from './upscaleExecutor';
import { probeVideo } from './videoUtils';
import { setupVSEnvironment } from './utils';
import { HOST } from './platform/host';
import { runModelSelfTest } from './modelSelfTest';

const FRAMES = 10;

const step = (message: string) => console.log(`[self-test] ${message}`);

const filter = (order: number, preset: string, code: string): Filter =>
  ({ id: `self-test-${order}`, enabled: true, filterType: 'custom', preset, code, order });

/** Runs the check; resolves to the process exit code. */
export async function runSelfTest(): Promise<number> {
  const started = Date.now();
  await app.whenReady();
  step(`data folder: ${PATHS.APP_DATA}`);
  await fs.ensureDir(PATHS.APP_DATA);
  await configManager.load();

  const dependencies = new DependencyManager(null);
  if (await dependencies.checkDependencies()) {
    step('core environment present');
  } else {
    step('setting up the core environment (Python, VapourSynth, BestSource)...');
    await dependencies.setupDependencies();
    if (!await dependencies.checkDependencies()) {
      console.error('[self-test] FAIL: core setup finished but the dependency check still fails');
      return 1;
    }
  }

  // The launch check replaces an FFmpeg that is not the pinned build in the
  // background; here it is awaited, so a cached data folder from an earlier
  // pin (or none) is brought up to date the way a user's is.
  const update = await FFmpegManager.ensureCurrent();
  if (!await FFmpegManager.isCurrent()) {
    console.error(`[self-test] FAIL: the pinned FFmpeg build (${FFMPEG_BUILD.id}) is not installed (update: ${update})`);
    return 1;
  }
  step(`FFmpeg ${FFMPEG_BUILD.version} (${update})`);

  const ffmpeg = FFmpegManager.getFFmpegPath();
  const ffprobe = FFmpegManager.getFFprobePath();
  if (!ffmpeg || !ffprobe) {
    console.error('[self-test] FAIL: FFmpeg or ffprobe not found');
    return 1;
  }

  // The Mac build has mainline SVT-AV1 (ffmpegBuild.ts).
  const isMac = HOST === 'darwin';
  step(isMac ? 'checking libsvtav1' : 'checking libsvtav1 is SVT-AV1-Essential');
  const essential = spawnSync(ffmpeg, [
    '-hide_banner', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=1',
    '-pix_fmt', 'yuv420p10le', '-c:v', 'libsvtav1', ...(isMac ? ['-preset', '8'] : ['-svtav1-params', 'speed=faster']), '-crf', '35', '-f', 'null', '-',
  ], { encoding: 'utf8', timeout: 120000, windowsHide: true });
  if (essential.status !== 0 || (!isMac && (!/SVT-AV1-Essential/.test(essential.stderr) || !/faster \(\d+\)/.test(essential.stderr)))) {
    console.error(`[self-test] FAIL: libsvtav1 is not SVT-AV1-Essential or did not take speed=faster\n${essential.stderr || essential.error?.message || ''}`);
    return 1;
  }
  step(essential.stderr.match(/SVT-AV1-Essential Encoder Lib \S+/)?.[0] ?? FFMPEG_BUILD.svtAv1);

  const work = path.join(PATHS.APP_DATA, 'self-test-run');
  await fs.emptyDir(work);
  const clip = path.join(work, 'clip.mkv');
  const output = path.join(work, 'out.mkv');

  step(`making a ${FRAMES}-frame test clip`);
  const made = spawnSync(ffmpeg, [
    '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24',
    '-frames:v', String(FRAMES), '-pix_fmt', 'yuv420p', '-c:v', 'ffv1', clip,
  ], { encoding: 'utf8' });
  if (made.status !== 0) {
    console.error(`[self-test] FAIL: FFmpeg could not make the test clip\n${made.stderr}`);
    return 1;
  }

  step('generating the script');
  const generator = new VapourSynthScriptGenerator();
  const script = await generator.generateScript({
    inputVideo: clip,
    filters: [
      filter(0, 'Box Blur', 'clip = core.std.BoxBlur(clip, hradius=1)'),
      filter(1, 'Levels', 'clip = core.std.Levels(clip, gamma=1.1)'),
    ],
  });

  const av1Output = path.join(work, 'out-av1.mkv');
  const savedEncoding = configManager.getEncodingSettings();
  try {
    step('rendering through vspipe and FFmpeg');
    // The default encode (H.264), whatever the data folder has saved.
    await configManager.setEncodingSettings(DEFAULT_ENCODING);
    const executor = new UpscaleExecutor(PATHS.VSPIPE, PATHS.PYTHON, null);
    const source = await probeVideo(clip);
    const outputInfo = await executor.getOutputInfo(script);
    if (outputInfo.error) {
      console.error(`[self-test] FAIL: the script did not evaluate\n${outputInfo.error}`);
      return 1;
    }
    const metadata = { source: source.streams, sourceTracks: source.display.tracks, output: outputInfo };
    await executor.execute(script, output, clip, metadata);

    // The script hands the encoder 8-bit; Essential takes only 10-bit, which
    // the render arguments ask for (pixelFormatFixFor).
    step('rendering CPU AV1 (SVT-AV1-Essential, speed faster)');
    await configManager.setEncodingSettings({
      ...DEFAULT_ENCODING,
      simple: { codec: 'av1', encoder: 'software', preset: 'faster', quality: 35 },
    });
    await new UpscaleExecutor(PATHS.VSPIPE, PATHS.PYTHON, null).execute(script, av1Output, clip, metadata);
  } finally {
    await configManager.setEncodingSettings(savedEncoding).catch(() => false);
    await generator.cleanupScript(script).catch(() => {});
  }

  let frames = 0;
  for (const [file, expected] of [[output, 'h264,yuv420p'], [av1Output, 'av1,yuv420p10le']] as const) {
    const counted = spawnSync(ffprobe, [
      '-v', 'error', '-count_frames', '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_name,pix_fmt,nb_read_frames', '-of', 'csv=p=0', file,
    ], { encoding: 'utf8' });
    const [codec, pixelFormat, read] = counted.stdout.trim().split(',');
    frames = Number.parseInt(read, 10);
    if (frames !== FRAMES || `${codec},${pixelFormat}` !== expected) {
      console.error(`[self-test] FAIL: expected ${FRAMES} frames of ${expected} in ${path.basename(file)}, ffprobe read ${counted.stdout.trim() || 'nothing'}\n${counted.stderr}`);
      return 1;
    }
    step(`${path.basename(file)}: ${frames} frames, ${codec}, ${pixelFormat}`);
  }

  if (HOST === 'win32') {
    step('checking AviSynth plugin support (core.avs)');
    const avs = spawnSync(PATHS.PYTHON, ['-I', '-c',
      "import vapoursynth as vs\nc = vs.core\nassert hasattr(c, 'avs'), 'core.avs (avscompat) is missing'\nassert hasattr(c.avs, 'LoadPlugin'), 'core.avs has no LoadPlugin'\nprint(len(list(c.avs.functions())))",
    ], { encoding: 'utf8', env: setupVSEnvironment(PATHS.PYTHON), windowsHide: true, timeout: 60000 });
    if (avs.status !== 0) {
      console.error(`[self-test] FAIL: AviSynth plugins would not load on this VapourSynth\n${avs.stderr || avs.error?.message || ''}`);
      return 1;
    }
    step(`core.avs present (${avs.stdout.trim()} function(s))`);
  }

  if (process.argv.includes('--self-test-models') && !await runModelSelfTest(ffmpeg, work)) return 1;

  step(`PASS: ${frames} frames rendered in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  return 0;
}
