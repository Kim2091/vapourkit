// electron/selfTest.ts
//
// `vapourkit --self-test[=<data dir>]`: an end-to-end check of the real
// pipeline without a window, for CI and for "does this build work on this
// machine". It runs the same code a user's first render does:
//
//   1. core setup into the data folder (Python, VapourSynth, BestSource,
//      FFmpeg on Windows), skipped when that folder already has it;
//   2. a 10-frame synthetic clip made with FFmpeg;
//   3. a script from the real generator with CPU-only filters;
//   4. the real UpscaleExecutor, vspipe into FFmpeg (the default libx264);
//   5. ffprobe counts the output's frames;
//   6. on Windows, that VapourSynth still has core.avs, which AviSynth
//      plugin support depends on.
//
// The data folder defaults to <tmp>/vapourkit-self-test and is kept between
// runs, so CI can cache it; it never touches the user's own install
// (bootstrap.ts points VAPOURKIT_DATA_DIR at it before anything loads).
// GPU backends are not exercised: CI has no GPU.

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
import { VapourSynthScriptGenerator, type Filter } from './scriptGenerator';
import { UpscaleExecutor } from './upscaleExecutor';
import { probeVideo } from './videoUtils';
import { setupVSEnvironment } from './utils';
import { HOST } from './platform/host';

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

  const ffmpeg = FFmpegManager.getFFmpegPath();
  const ffprobe = FFmpegManager.getFFprobePath();
  if (!ffmpeg || !ffprobe) {
    console.error('[self-test] FAIL: FFmpeg or ffprobe not found');
    return 1;
  }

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

  try {
    step('rendering through vspipe and FFmpeg');
    const executor = new UpscaleExecutor(PATHS.VSPIPE, PATHS.PYTHON, null);
    const source = await probeVideo(clip);
    const outputInfo = await executor.getOutputInfo(script);
    if (outputInfo.error) {
      console.error(`[self-test] FAIL: the script did not evaluate\n${outputInfo.error}`);
      return 1;
    }
    await executor.execute(script, output, clip, {
      source: source.streams,
      sourceTracks: source.display.tracks,
      output: outputInfo,
    });
  } finally {
    await generator.cleanupScript(script).catch(() => {});
  }

  const counted = spawnSync(ffprobe, [
    '-v', 'error', '-count_frames', '-select_streams', 'v:0',
    '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', output,
  ], { encoding: 'utf8' });
  const frames = Number.parseInt(counted.stdout.trim(), 10);
  if (frames !== FRAMES) {
    console.error(`[self-test] FAIL: expected ${FRAMES} frames in the output, ffprobe read ${counted.stdout.trim() || 'none'}\n${counted.stderr}`);
    return 1;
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

  step(`PASS: ${frames} frames rendered in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  return 0;
}
