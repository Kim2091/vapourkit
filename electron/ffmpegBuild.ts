// electron/ffmpegBuild.ts
//
// The one FFmpeg build Vapourkit installs, on Windows and Linux alike: a
// BtbN-style GPL build from nekotrix/FFmpeg-Builds-SVT-AV1-Essential, whose
// libsvtav1 is SVT-AV1-Essential rather than mainline SVT-AV1. CPU AV1
// encodes get Essential's speed presets and defaults that way.
//
// Pinned, never "latest": that tag is rebuilt every day. The release is a
// dated autobuild tag and each archive is checked against its SHA-256 before
// it is unpacked. The repository prunes its autobuild releases to the newest
// 14 plus the newest build of each month for two years, so the pin is the
// last build of a month: it stays downloadable long after this release.
//
// The shared ("gpl-shared") variant: under half the size of the static one
// (the DLLs and .so files are shared by ffmpeg, ffprobe and ffplay). Windows
// loads DLLs from the executable's own folder first; the Linux binaries carry
// DT_RPATH $ORIGIN/../lib, which is searched before LD_LIBRARY_PATH, so
// neither picks up another FFmpeg's libraries.
//
// macOS has no build there. It gets Jellyfin's portable build, static and
// pinned the same way (MAC_BUILD): it has Apple's hardware encoders
// (VideoToolbox), and mainline SVT-AV1 instead of Essential, which
// ffmpegArgsFor (ffmpegConfig.ts) translates the speed setting for.
//
// To move to a newer build, change FFMPEG_BUILD and both assets' names and
// checksums (checksums.sha256 in the release), then run the gated media tests
// against it. An install whose marker names another build is replaced at the
// next launch (FFmpegManager.ensureCurrent).

import { HOST } from './platform/host';
import type { Platform } from './platform/types';

export interface FfmpegAsset {
  /** File name of the release asset. */
  name: string;
  /** Where to fetch it, tried in order; every copy must have the same SHA-256. */
  urls: string[];
  sha256: string;
  /** Size in bytes, for messages and the disk-space estimate. */
  bytes: number;
  kind: 'zip' | 'tar.xz';
  /** ffmpeg and ffprobe lie at the archive's root instead of in <folder>/bin. */
  flat?: boolean;
}

const REPOSITORY = 'https://github.com/nekotrix/FFmpeg-Builds-SVT-AV1-Essential';
const RELEASE = 'autobuild-2026-11-24-01-48';
const VERSION = 'n9.0.2-63-gb516886591';

const ESSENTIAL_BUILD = {
  id: `nekotrix-svt-av1-essential/${RELEASE}/${VERSION}`,
  /** FFmpeg's own version string (ffmpeg -version). */
  version: VERSION,
  /** The SVT-AV1-Essential release its libsvtav1 was built from. */
  svtAv1: 'SVT-AV1-Essential v4.3.1',
  repository: REPOSITORY,
  release: RELEASE,
};

const MAC_REPOSITORY = 'https://github.com/jellyfin/jellyfin-ffmpeg';
const MAC_VERSION = '8.1.4-1';
const MAC_BUILD: typeof ESSENTIAL_BUILD = {
  id: `jellyfin-ffmpeg/${MAC_VERSION}/macarm64`,
  version: `${MAC_VERSION}-Jellyfin`,
  svtAv1: 'SVT-AV1',
  repository: MAC_REPOSITORY,
  release: `v${MAC_VERSION}`,
};

export function ffmpegBuildFor(platform: Platform) {
  return platform === 'darwin' ? MAC_BUILD : ESSENTIAL_BUILD;
}

/** What an installed build is recognised by (the marker file in data/ffmpeg). */
export const FFMPEG_BUILD = ffmpegBuildFor(HOST);

function asset(name: string, sha256: string, bytes: number, kind: FfmpegAsset['kind']): FfmpegAsset {
  return { name, urls: [`${REPOSITORY}/releases/download/${RELEASE}/${name}`], sha256, bytes, kind };
}

const ASSETS: Partial<Record<string, FfmpegAsset>> = {
  'win32-x64': asset(`ffmpeg-${VERSION}-win64-gpl-shared-9.0.zip`,
    'c8daa58a1d7445a9669f085781e65ec55b9e89e904d2766ec038a75d879bc66d', 87_169_914, 'zip'),
  'linux-x64': asset(`ffmpeg-${VERSION}-linux64-gpl-shared-9.0.tar.xz`,
    'ea86f1dec64e45566137e79536a17d38eebab14095b33c62b07f1d684da8b8d5', 69_646_708, 'tar.xz'),
  'darwin-arm64': {
    name: `jellyfin-ffmpeg_${MAC_VERSION}_portable_macarm64-gpl.tar.xz`,
    urls: [`${MAC_REPOSITORY}/releases/download/v${MAC_VERSION}/jellyfin-ffmpeg_${MAC_VERSION}_portable_macarm64-gpl.tar.xz`],
    sha256: '351dd6c83ddf1645faf00e837160ee8f63f64b34722baf593aa10c84c6471d7f',
    bytes: 33_180_796,
    kind: 'tar.xz',
    flat: true,
  },
};

/**
 * The archive for this machine, or null where none is pinned (Linux on ARM:
 * there the distribution's ffmpeg on PATH is used). Windows on ARM runs the
 * x64 app under emulation, so it takes the x64 build.
 */
export function ffmpegAssetFor(platform: Platform, arch: string = process.arch): FfmpegAsset | null {
  if (platform === 'win32') return ASSETS['win32-x64'] ?? null;
  return ASSETS[`${platform}-${arch}`] ?? null;
}
