import { describe, expect, it } from 'vitest';
import { detectUpdateMode, type UpdateModeInput } from './updateMode';

function input(overrides: Partial<UpdateModeInput> & { files?: Record<string, string> } = {}): UpdateModeInput {
  const files = overrides.files ?? {};
  return {
    platform: 'win32',
    isPackaged: true,
    env: {},
    execPath: 'C:\\Users\\me\\AppData\\Local\\Programs\\Vapourkit\\Vapourkit.exe',
    resourcesPath: 'C:\\Users\\me\\AppData\\Local\\Programs\\Vapourkit\\resources',
    productName: 'Vapourkit',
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

  it('ignores an unreadable policy file', () => {
    expect(detectUpdateMode(input({ files: { [UNINSTALLER]: '', [POLICY_WIN]: '{not json' } }))).toBe('auto');
  });
});
