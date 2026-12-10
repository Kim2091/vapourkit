import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { detectUpdateMode, type UpdateModeInput } from './updateMode';

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')) as {
  name: string;
  productName?: string;
  build: { productName: string; executableName?: string; win?: { executableName?: string } };
};

function input(overrides: Partial<UpdateModeInput> & { files?: Record<string, string> } = {}): UpdateModeInput {
  const files = overrides.files ?? {};
  return {
    platform: 'win32',
    isPackaged: true,
    env: {},
    execPath: 'C:\\Users\\me\\AppData\\Local\\Programs\\Vapourkit\\Vapourkit.exe',
    resourcesPath: 'C:\\Users\\me\\AppData\\Local\\Programs\\Vapourkit\\resources',
    exists: file => file in files,
    readFile: file => files[file] ?? '',
    writable: () => true,
    ...overrides,
  };
}

const UNINSTALLER = 'C:\\Users\\me\\AppData\\Local\\Programs\\Vapourkit\\Uninstall Vapourkit.exe';
const POLICY_WIN = 'C:\\Users\\me\\AppData\\Local\\Programs\\Vapourkit\\resources\\update-policy.json';

describe('detectUpdateMode', () => {
  it('is auto for the NSIS install (its uninstaller sits beside the exe)', () => {
    expect(detectUpdateMode(input({ files: { [UNINSTALLER]: '' } }))).toBe('auto');
  });

  it('is portable for the unpacked 7z build', () => {
    expect(detectUpdateMode(input({ execPath: 'D:\\Tools\\Vapourkit\\Vapourkit.exe' }))).toBe('portable');
  });

  // The folders as electron-builder lays them out. It names the executable and
  // NSIS's uninstaller after build.productName ("${productFilename}.exe" and
  // "Uninstall ${productFilename}.exe"); the packaged package.json has only
  // the npm name, so app.getName() is "vapourkit-gui" and cannot name either.
  describe('Windows layouts', () => {
    const product = pkg.build.win?.executableName ?? pkg.build.executableName ?? pkg.build.productName;
    const common = [`${product}.exe`, 'ffmpeg.dll', 'resources.pak', 'resources\\app.asar', 'resources\\app-update.yml', 'resources\\elevate.exe'];
    const layout = (dir: string, names: string[]) => input({
      execPath: `${dir}\\${product}.exe`,
      resourcesPath: `${dir}\\resources`,
      files: Object.fromEntries(names.map(name => [`${dir}\\${name}`, ''])),
    });

    it('keeps the npm name apart from the product name', () => {
      // A top-level productName would move userData (~/.config/vapourkit-gui).
      expect(pkg.productName).toBeUndefined();
      expect(pkg.name).toBe('vapourkit-gui');
      expect(product).toBe('Vapourkit');
    });

    it('is auto for the Setup install, wherever it was installed', () => {
      for (const dir of ['C:\\Users\\me\\AppData\\Local\\Programs\\Vapourkit', 'E:\\Apps\\Video Tools']) {
        expect(detectUpdateMode(layout(dir, [...common, `Uninstall ${product}.exe`]))).toBe('auto');
      }
    });

    it('is portable for the 7z extract, wherever it was extracted, data folder and all', () => {
      for (const dir of ['C:\\Users\\me\\AppData\\Local\\Programs\\Vapourkit', 'D:\\Vapourkit-2.2.0', 'C:\\Program Files\\Vapourkit']) {
        expect(detectUpdateMode(layout(dir, [...common, 'data\\config\\config.json']))).toBe('portable');
      }
    });

    it('does not take an uninstaller named after the npm name for an install', () => {
      expect(detectUpdateMode(layout('D:\\Vapourkit', [...common, `Uninstall ${pkg.name}.exe`]))).toBe('portable');
    });
  });

  it('is auto for a writable AppImage', () => {
    const appImage = '/home/me/Apps/Vapourkit.AppImage';
    expect(detectUpdateMode(input({
      platform: 'linux', env: { APPIMAGE: appImage }, execPath: '/tmp/.mount_x/vapourkit',
      resourcesPath: '/tmp/.mount_x/resources', files: { [appImage]: '' },
    }))).toBe('auto');
  });

  it('is manual for an AppImage the user cannot replace', () => {
    const appImage = '/opt/Vapourkit.AppImage';
    expect(detectUpdateMode(input({
      platform: 'linux', env: { APPIMAGE: appImage }, resourcesPath: '/tmp/r',
      files: { [appImage]: '' }, writable: () => false,
    }))).toBe('manual');
  });

  it('is manual on Linux without an AppImage (a distro or AUR package)', () => {
    expect(detectUpdateMode(input({ platform: 'linux', execPath: '/usr/lib/vapourkit/vapourkit', resourcesPath: '/usr/lib/vapourkit/resources' })))
      .toBe('manual');
  });

  it('is manual in development', () => {
    expect(detectUpdateMode(input({ isPackaged: false, files: { [UNINSTALLER]: '' } }))).toBe('manual');
  });

  it.each([['1', 'off'], ['true', 'off'], ['0', 'auto']] as const)('VAPOURKIT_DISABLE_UPDATES=%s gives %s', (value, expected) => {
    expect(detectUpdateMode(input({ env: { VAPOURKIT_DISABLE_UPDATES: value }, files: { [UNINSTALLER]: '' } }))).toBe(expected);
  });

  it("honours a packager's update-policy.json", () => {
    const linux = (mode: string) => input({
      platform: 'linux', resourcesPath: '/usr/lib/vapourkit/resources', env: { APPIMAGE: '/a.AppImage' },
      files: { '/a.AppImage': '', '/usr/lib/vapourkit/resources/update-policy.json': JSON.stringify({ mode }) },
    });
    expect(detectUpdateMode(linux('off'))).toBe('off');
    expect(detectUpdateMode(linux('notify'))).toBe('manual');
    expect(detectUpdateMode(linux('something else'))).toBe('auto');
  });

  it('reads a policy file saved with a byte order mark', () => {
    expect(detectUpdateMode(input({ files: { [UNINSTALLER]: '', [POLICY_WIN]: '\uFEFF{"mode":"off"}' } }))).toBe('off');
  });

  it('ignores an unreadable policy file', () => {
    expect(detectUpdateMode(input({ files: { [UNINSTALLER]: '', [POLICY_WIN]: '{not json' } }))).toBe('auto');
  });
});
