import { describe, expect, it } from 'vitest';
import { createPaths } from './paths';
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

  it('treats anything but Windows as the Linux layout', () => {
    expect(hostPlatform('win32')).toBe('win32');
    expect(hostPlatform('linux')).toBe('linux');
    expect(hostPlatform('darwin')).toBe('linux');
  });
});
