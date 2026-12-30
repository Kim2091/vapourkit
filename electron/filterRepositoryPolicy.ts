import { z } from 'zod';
import { normalizePackageName } from './packageNames';
import { VAPOURSYNTH_VERSION, compareReleaseVersions } from './vapoursynthCore';
import type { RepositoryBlocker, RepositoryEntry } from './filterRepositoryTypes';
import { HOST } from './platform/host';

export const PYPI_USER_AGENT = 'Vapourkit/2.2.0 (+https://github.com/Kim2091/vapourkit)';

export const CURATED_SCRIPT_PACKAGES: readonly string[] = [
  'vs-placebo',
  'vs-align',
  'vs-degrade',
  'vs-debandshit',
  'vs-colorfix',
  'vs-grain',
  'vs-temporalfix',
  'vs-undistort',
  'vs-tiletools',
  'vsscale',
  'vsdenoise',
  'vsdehalo',
  'vsdeinterlace',
  'vsaa',
  'vsmasktools',
  'vstools',
  'vsexprtools',
  'vskernels',
  'vsrgtools',
  'vsdeband',
  'vssource',
  'vspreview',
  'havsfunc',
  'mvsfunc',
  'muvsfunc',
];

const MANAGED_EXACT = new Set([
  'vapoursynth',
  'vapoursynth-portable',
  'vapoursynth-bestsource',
  'vapoursynth-mlrt-trt',
  'vapoursynth-mlrt-trt-rtx',
  'vapoursynth-mlrt-ort',
  'vapoursynth-mlrt-ort-cuda',
  'vapoursynth-mlrt-ncnn',
  'vapoursynth-mlrt-migx',
  'vapoursynth-mlrt-ov',
  'torch',
  'torchvision',
  'onnxruntime',
  'vsview',
  'vsjetpack',
]);

const MANAGED_PREFIXES = ['tensorrt', 'nvidia-', 'cuda-'];

const PEP508_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

export function isValidPyPiPackageName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length > 0 && trimmed.length <= 200 && PEP508_NAME.test(trimmed);
}

export function isManagedPackage(name: string): boolean {
  const norm = normalizePackageName(name);
  return MANAGED_EXACT.has(norm) || MANAGED_PREFIXES.some(prefix => norm.startsWith(prefix));
}

export const pypiWheelFileSchema = z.object({
  filename: z.string(),
  url: z.string().url(),
  packagetype: z.string().default(''),
  size: z.number().int().nonnegative().optional(),
  upload_time_iso_8601: z.string().optional(),
  yanked: z.boolean().optional(),
});

export const pypiPackageRecordSchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  summary: z.string().default(''),
  requiresDist: z.array(z.string()).default([]),
  created: z.string().optional(),
  updated: z.string().optional(),
  website: z.string().optional(),
  urls: z.array(pypiWheelFileSchema).default([]),
  sourceIndex: z.enum(['pypi', 'vs-wheels']).default('pypi'),
});

export type PyPiWheelFile = z.infer<typeof pypiWheelFileSchema>;
export type PyPiPackageRecord = z.infer<typeof pypiPackageRecordSchema>;

export function allowedWheelUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password &&
      ['files.pythonhosted.org', 'jaded-encoding-thaumaturgy.github.io', 'github.com', 'objects.githubusercontent.com'].includes(url.hostname);
  } catch {
    return false;
  }
}

export function isPurePythonWheel(filename: string): boolean {
  return /-none-any\.whl$/i.test(filename);
}

export function wheelMatchesRuntime(
  filename: string,
  platform: NodeJS.Platform = HOST,
  arch: string = process.arch,
): boolean {
  if (!filename.toLowerCase().endsWith('.whl')) return false;
  if (isPurePythonWheel(filename)) return true;
  if (platform === 'darwin') {
    return arch === 'arm64' && /macosx_\d+_\d+_(?:arm64|universal2)\.whl$/i.test(filename);
  }
  if (arch !== 'x64') return false;
  if (platform === 'win32') {
    return /win_amd64\.whl$/i.test(filename);
  }
  if (platform === 'linux') {
    return /(?:manylinux[^.]*|linux)_x86_64\.whl$/i.test(filename) && !/musllinux/i.test(filename);
  }
  return false;
}

export function selectCompatibleWheel(
  urls: readonly PyPiWheelFile[],
  platform: NodeJS.Platform = HOST,
  arch: string = process.arch,
): PyPiWheelFile | null {
  const candidates = urls.filter(u => !u.yanked && u.packagetype === 'bdist_wheel' && wheelMatchesRuntime(u.filename, platform, arch));
  if (candidates.length === 0) return null;
  // Prefer native platform wheels over universal fallback when both exist.
  const platformSpecific = candidates.find(u => !isPurePythonWheel(u.filename));
  return platformSpecific ?? candidates[0];
}

const CORE_REQUIREMENT = /^vapoursynth(?=[\s(<>=!~;]|$)\s*\(?\s*([^;)]*)/i;

/**
 * Checks whether any `Requires-Dist: vapoursynth...` specifier excludes the
 * pinned VapourSynth core (default R82).
 */
export function checkCoreCompatibility(
  requiresDist: readonly string[],
  coreVersion: string = VAPOURSYNTH_VERSION,
): { compatible: true } | { compatible: false; reason: string } {
  for (const raw of requiresDist) {
    if (/extra\s*==/i.test(raw)) continue;
    const match = CORE_REQUIREMENT.exec(raw.trim());
    if (!match) continue;
    const specText = match[1].trim();
    if (!specText) continue;

    for (const part of specText.split(',')) {
      const m = /^(>=|<=|==|!=|>|<)\s*([^\s,]+)$/.exec(part.trim());
      if (!m) continue;
      const [, op, targetRaw] = m;
      const target = targetRaw.replace(/\.\*$/, '');
      const cmp = compareReleaseVersions(coreVersion, target);
      if (cmp === null) continue;

      let satisfied = true;
      if (op === '>=') satisfied = cmp >= 0;
      else if (op === '>') satisfied = cmp > 0;
      else if (op === '<=') satisfied = cmp <= 0;
      else if (op === '<') satisfied = cmp < 0;
      else if (op === '==') satisfied = cmp === 0;
      else if (op === '!=') satisfied = cmp !== 0;

      if (!satisfied) {
        return {
          compatible: false,
          reason: `Requires VapourSynth ${op}${targetRaw} (current runtime is R${coreVersion}).`,
        };
      }
    }
  }
  return { compatible: true };
}

export function classifyPackageKind(wheelFilename: string | undefined, normalizedName: string): 'VSPlugin' | 'PyScript' {
  if (wheelFilename && isPurePythonWheel(wheelFilename)) {
    return 'PyScript';
  }
  if (normalizedName.startsWith('vapoursynth-')) {
    return 'VSPlugin';
  }
  return wheelFilename ? 'VSPlugin' : 'PyScript';
}

export function inferNamespace(normalizedName: string): string {
  if (normalizedName.startsWith('vapoursynth-')) {
    return normalizedName.slice('vapoursynth-'.length).replace(/-/g, '_');
  }
  return normalizedName.replace(/-/g, '_');
}

export function inferCategory(normalizedName: string, summary: string, kind: 'VSPlugin' | 'PyScript'): string {
  const hay = `${normalizedName} ${summary}`.toLowerCase();
  if (/cuda|nvrtc|cufft/.test(hay)) return 'CUDA';
  if (/vulkan|vk\b|opencl|\bcl\b|\bhip\b|gpu/.test(hay)) return 'GPU / Vulkan';
  if (/source|ffms|lsmas|d2v|dvd|mxf|braw|bestsource|imageseq|rawz/.test(hay)) return 'Source';
  if (/denois|bm3d|dfttest|nlm|wnnm|vnlb/.test(hay)) return 'Denoise';
  if (/deinterlac|ivtc|tivtc|vivtc|bwdif|eedi|nnedi|znedi|sangnom/.test(hay)) return 'Deinterlace';
  if (/deband|deblock|resize|descale|sharpen|awarp|cas\b|grain|mask|edge|hysteresis/.test(hay)) return 'Filtering';
  return kind === 'PyScript' ? 'Scripts' : 'Plugins';
}

export class RepositoryBlock extends Error {
  constructor(readonly blocker: RepositoryBlocker, message: string) {
    super(message);
  }
}

export function checkedPyPiPackage(
  record: PyPiPackageRecord,
  platform: NodeJS.Platform = HOST,
  arch: string = process.arch,
  coreVersion: string = VAPOURSYNTH_VERSION,
): { wheel: PyPiWheelFile; kind: 'VSPlugin' | 'PyScript' } {
  const id = normalizePackageName(record.id);
  if (!isValidPyPiPackageName(record.name)) {
    throw new RepositoryBlock('other', `${record.name}: invalid PyPI package name.`);
  }
  if (isManagedPackage(id)) {
    throw new RepositoryBlock(
      'managed',
      `${record.name}: Managed by Vapourkit. Use Plugins to install or repair this package; the filter browser must not replace the pinned runtime.`,
    );
  }
  const wheel = selectCompatibleWheel(record.urls, platform, arch);
  if (!wheel) {
    throw new RepositoryBlock(
      'platform',
      `${record.name}: no prebuilt wheel for ${platform} ${arch} (only source tarballs or other platforms were found).`,
    );
  }
  if (!allowedWheelUrl(wheel.url)) {
    throw new RepositoryBlock('source', `${record.name}: unsupported wheel host (${new URL(wheel.url).hostname}).`);
  }
  const coreCheck = checkCoreCompatibility(record.requiresDist, coreVersion);
  if (!coreCheck.compatible) {
    throw new RepositoryBlock('platform', `${record.name}: ${coreCheck.reason}`);
  }
  return { wheel, kind: classifyPackageKind(wheel.filename, id) };
}

export function evaluatePyPiPackage(
  record: PyPiPackageRecord,
  installedNames: ReadonlySet<string>,
  platform: NodeJS.Platform = HOST,
  arch: string = process.arch,
  coreVersion: string = VAPOURSYNTH_VERSION,
): RepositoryEntry {
  const id = normalizePackageName(record.id);
  const installed = installedNames.has(id);
  const managed = isManagedPackage(id);
  let reason = '';
  let blocker: RepositoryBlocker | undefined;
  let chosenWheel: PyPiWheelFile | null = null;
  let kind: 'VSPlugin' | 'PyScript' = classifyPackageKind(record.urls[0]?.filename, id);

  try {
    const checked = checkedPyPiPackage(record, platform, arch, coreVersion);
    chosenWheel = checked.wheel;
    kind = checked.kind;
  } catch (error) {
    if (error instanceof RepositoryBlock) {
      blocker = error.blocker;
      reason = error.message;
    } else {
      blocker = 'other';
      reason = error instanceof Error ? error.message : String(error);
    }
  }

  return {
    id,
    name: record.name,
    description: record.summary,
    kind,
    version: record.version,
    api: kind === 'VSPlugin' ? 4 : null,
    namespace: inferNamespace(id),
    compatible: !reason,
    reason,
    blocker,
    category: inferCategory(id, record.summary, kind),
    created: record.created,
    updated: record.updated,
    downloadBytes: chosenWheel?.size,
    website: record.website || `https://pypi.org/project/${id}/`,
    sourceIndex: record.sourceIndex,
    installed,
    canUninstall: installed && !managed,
  };
}

/**
 * Generates pip `--constraint` file lines pinning VapourSynth and every
 * currently installed VapourKit-managed package so third-party filters cannot
 * upgrade or replace the core runtime or GPU stack.
 */
export function buildConstraintLines(
  coreVersion: string,
  installedPackages: ReadonlyArray<{ name: string; version: string }>,
): string[] {
  const lines = [`vapoursynth==${coreVersion}`];
  const seen = new Set(['vapoursynth']);
  for (const pkg of installedPackages) {
    const norm = normalizePackageName(pkg.name);
    if (seen.has(norm) || !isManagedPackage(norm) || !pkg.version) continue;
    seen.add(norm);
    lines.push(`${norm}==${pkg.version}`);
  }
  return lines;
}
