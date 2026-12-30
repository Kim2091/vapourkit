import { describe, expect, it } from 'vitest';
import { createPaths, dataDirFor } from './paths';
import { exe, hostPlatform, sharedLib } from './types';

// No Electron, no mocks: either platform's layout, on any host.
describe('createPaths', () => {
  it('lays out a Windows install beside the exe, embedded Python included', () => {
    const paths = createPaths('win32', 'C:\\Vapourkit\\data');
    expect(paths.VS).toBe('C:\\Vapourkit\\data\\vapoursynth-portable');
    expect(paths.SITE_PACKAGES).toBe('C:\\Vapourkit\\data\\vapoursynth-portable\\Lib\\site-packages');
    expect(paths.PYTHON).toBe('C:\\Vapourkit\\data\\vapoursynth-portable\\python.exe');
    expect(paths.VSPIPE).toBe('C:\\Vapourkit\\data\\vapoursynth-portable\\Lib\\site-packages\\vapoursynth\\vspipe.exe');
    expect(paths.VSVIEW_EXE).toBe('C:\\Vapourkit\\data\\vapoursynth-portable\\Scripts\\vsview.exe');
    expect(paths.BESTSOURCE_DLL).toMatch(/\\plugins\\libbestsource\.dll$/);
    expect(paths.TRT_PLUGIN_DLL).toMatch(/\\plugins\\trt\\vstrt\.dll$/);
    expect(paths.MIGX_PLUGIN_DLL).toMatch(/\\plugins\\migx\\vsmigx\.dll$/);
    expect(paths.TRTEXEC_SHIM).toBe('C:\\Vapourkit\\data\\trtexec.cmd');
    expect(paths.FFMPEG).toBe('C:\\Vapourkit\\data\\ffmpeg\\bin\\ffmpeg.exe');
    expect(paths.VIDEO_COMPARE_EXE).toBe('C:\\Vapourkit\\data\\video-compare\\video-compare.exe');
  });

  it('lays out a Linux install in a venv, asking for its site-packages', () => {
    const asked: string[] = [];
    const paths = createPaths('linux', '/home/me/.config/vapourkit-gui/data', {
      linuxSitePackages: vs => { asked.push(vs); return `${vs}/lib/python3.14/site-packages`; },
    });
    expect(paths.PYTHON).toBe('/home/me/.config/vapourkit-gui/data/vapoursynth-portable/bin/python3');
    expect(paths.VSPIPE).toBe('/home/me/.config/vapourkit-gui/data/vapoursynth-portable/lib/python3.14/site-packages/vapoursynth/vspipe');
    expect(asked[0]).toBe('/home/me/.config/vapourkit-gui/data/vapoursynth-portable');
    expect(paths.BESTSOURCE_DLL).toMatch(/\/plugins\/libbestsource\.so$/);
    expect(paths.MIGX_PLUGIN_DLL).toMatch(/\/plugins\/libvsmigx\.so$/);
    expect(paths.TRTEXEC_SHIM).toBe('/home/me/.config/vapourkit-gui/data/trtexec');
    expect(paths.VIDEO_COMPARE_EXE).toBe('video-compare');
    expect(paths.VSVIEW_EXE).toBe('/home/me/.config/vapourkit-gui/data/vapoursynth-portable/bin/vsview');
  });

  it('falls back to lib/python<X.Y> before the venv exists', () => {
    expect(createPaths('linux', '/d', { fallbackPythonXY: '3.12' }).SITE_PACKAGES)
      .toBe('/d/vapoursynth-portable/lib/python3.12/site-packages');
  });

  it("keeps the MIGraphX driver in the Windows layout", () => {
    expect(createPaths('win32', 'C:\\d').MIGX_DRIVER_WIN)
      .toBe('C:\\d\\vapoursynth-portable\\Lib\\site-packages\\vapoursynth\\plugins\\migx\\vsmlrt-hip\\migraphx-driver.exe');
  });
});

describe('platform naming', () => {
  it('names executables and libraries per platform', () => {
    expect(exe('win32', 'vspipe')).toBe('vspipe.exe');
    expect(exe('linux', 'vspipe')).toBe('vspipe');
    expect(sharedLib('win32', 'vsort')).toBe('vsort.dll');
    expect(sharedLib('linux', 'vsort')).toBe('libvsort.so');
    expect(sharedLib('linux', 'vs_api3_bridge', { libPrefix: false })).toBe('vs_api3_bridge.so');
  });

  it('names Mac libraries .dylib and keeps the venv layout', () => {
    expect(sharedLib('darwin', 'vsort')).toBe('libvsort.dylib');
    const paths = createPaths('darwin', '/Users/me/Library/Application Support/vapourkit-gui/data', { fallbackPythonXY: '3.13' });
    expect(paths.PYTHON).toMatch(/\/vapoursynth-portable\/bin\/python3$/);
    expect(paths.BESTSOURCE_DLL).toMatch(/\/plugins\/libbestsource\.dylib$/);
    expect(paths.ORT_PLUGIN_DLL).toMatch(/\/plugins\/ort\/libvsort\.dylib$/);
    expect(paths.NCNN_PLUGIN_DLL).toMatch(/\/plugins\/libvsncnn\.dylib$/);
    expect(paths.VIDEO_COMPARE_EXE).toBe('video-compare');
  });

  it('treats anything but Windows and macOS as the Linux layout', () => {
    expect(hostPlatform('win32')).toBe('win32');
    expect(hostPlatform('linux')).toBe('linux');
    expect(hostPlatform('darwin')).toBe('darwin');
    expect(hostPlatform('freebsd')).toBe('linux');
  });
});

describe('dataDirFor', () => {
  const inputs = {
    isPackaged: true,
    appPath: '/src/vapourkit',
    exePath: 'C:\\Apps\\Vapourkit\\Vapourkit.exe',
    userDataPath: '/home/u/.config/vapourkit-gui',
  };

  it('keeps a packaged Windows install portable, beside the exe', () => {
    expect(dataDirFor('win32', inputs)).toBe('C:\\Apps\\Vapourkit\\data');
  });

  it('puts a packaged Linux install in the per-user folder, as an AppImage is read-only', () => {
    expect(dataDirFor('linux', { ...inputs, exePath: '/tmp/.mount_vk/vapourkit' })).toBe('/home/u/.config/vapourkit-gui/data');
  });

  it('keeps a development run in the checkout, and lets VAPOURKIT_DATA_DIR replace either', () => {
    expect(dataDirFor('linux', { ...inputs, isPackaged: false })).toBe('/src/vapourkit/data');
    expect(dataDirFor('linux', { ...inputs, override: '/tmp/vk-test' })).toBe('/tmp/vk-test');
  });
});
