// electron/updateMode.ts
//
// How this copy of Vapourkit can be updated, decided once at startup:
//
//   auto      the NSIS install or an AppImage: electron-updater downloads the
//             new version (differentially on Windows) and installs it on
//             restart, after the user agrees.
//   portable  the Windows 7z build: electron-updater cannot replace an
//             unpacked folder, so the app downloads the new archive, checks
//             it against the release's SHA256SUMS.txt and shows it; the user
//             extracts it over the old folder, keeping data\.
//   manual    a dev build, or Linux without an AppImage (a distro or AUR
//             package): the app says an update exists and links the release.
//   off       no checks at all: VAPOURKIT_DISABLE_UPDATES=1, or a packager's
//             resources/update-policy.json with {"mode": "off"}.
//
// A packager can also force `manual` with {"mode": "notify"}.

import * as fs from 'fs';
import * as path from 'path';

export type { UpdateMode } from './ipc/types';
import type { UpdateMode } from './ipc/types';
import { HOST } from './platform/host';
import { stripBom } from './textFile';

export interface UpdateModeInput {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  env: NodeJS.ProcessEnv;
  /** process.execPath */
  execPath: string;
  /** process.resourcesPath */
  resourcesPath: string;
  exists: (file: string) => boolean;
  readFile: (file: string) => string;
  /** Whether the current user can replace this file. */
  writable: (file: string) => boolean;
}

function policyMode(input: UpdateModeInput): 'off' | 'notify' | null {
  const join = input.platform === 'win32' ? path.win32.join : path.posix.join;
  const file = join(input.resourcesPath, 'update-policy.json');
  if (!input.exists(file)) return null;
  try {
    const mode = (JSON.parse(stripBom(input.readFile(file))) as { mode?: unknown }).mode;
    return mode === 'off' || mode === 'notify' ? mode : null;
  } catch {
    return null;
  }
}

export function detectUpdateMode(input: UpdateModeInput): UpdateMode {
  const disabled = input.env.VAPOURKIT_DISABLE_UPDATES;
  if (disabled && disabled !== '0') return 'off';
  const policy = policyMode(input);
  if (policy === 'off') return 'off';
  if (policy === 'notify' || !input.isPackaged) return 'manual';

  if (input.platform === 'win32') {
    // The NSIS installer leaves its uninstaller beside the executable; the
    // portable archive has none. (Both carry app-update.yml, so that file
    // cannot tell them apart.) electron-builder names both after the same
    // productFilename: "Vapourkit.exe" and "Uninstall Vapourkit.exe". That is
    // build.productName, which the packaged package.json does not carry, so
    // app.getName() ("vapourkit-gui") cannot name the uninstaller.
    const exe = path.win32.basename(input.execPath).replace(/\.exe$/i, '');
    const uninstaller = path.win32.join(path.win32.dirname(input.execPath), `Uninstall ${exe}.exe`);
    return input.exists(uninstaller) ? 'auto' : 'portable';
  }
  if (input.platform === 'linux') {
    const appImage = input.env.APPIMAGE;
    return appImage && input.exists(appImage) && input.writable(appImage) ? 'auto' : 'manual';
  }
  return 'manual';
}

/** The mode for this process. */
export function currentUpdateMode(app: { isPackaged: boolean }): UpdateMode {
  return detectUpdateMode({
    platform: HOST,
    isPackaged: app.isPackaged,
    env: process.env,
    execPath: process.execPath,
    resourcesPath: process.resourcesPath ?? '',
    exists: file => fs.existsSync(file),
    readFile: file => fs.readFileSync(file, 'utf8'),
    writable: file => {
      try {
        fs.accessSync(file, fs.constants.W_OK);
        fs.accessSync(path.dirname(file), fs.constants.W_OK);
        return true;
      } catch {
        return false;
      }
    },
  });
}
