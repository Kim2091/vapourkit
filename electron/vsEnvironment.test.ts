import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => '/app', getPath: () => '/app' } }));
vi.mock('./logger', () => ({ logger: new Proxy({}, { get: () => vi.fn() }) }));

import { vsEnvironment } from './utils';
import { createPaths } from './platform/paths';

// The environment every vspipe, Python and vsview run gets, built for either
// platform on any host.
describe('vsEnvironment', () => {
  it('points Windows at the embedded Python with PYTHONHOME and the AVS plugins', () => {
    const paths = createPaths('win32', 'C:\\VK\\data');
    const env = vsEnvironment('win32', paths, { PATH: 'C:\\Windows' }, paths.PYTHON);
    expect(env).toEqual({
      PATH: 'C:\\VK\\data\\vapoursynth-portable;C:\\Windows',
      PYTHONHOME: 'C:\\VK\\data\\vapoursynth-portable',
      PYTHONPATH: 'C:\\VK\\data\\vapoursynth-portable\\Lib\\site-packages',
      VS_PLUGINS_PATH: 'C:\\VK\\data\\vapoursynth-portable\\Lib\\site-packages\\vapoursynth\\plugins',
      VAPOURSYNTH_PLUGINS_PATH: 'C:\\VK\\data\\vapoursynth-portable\\Lib\\site-packages\\vapoursynth\\plugins',
      VK_AVS_PLUGINS_DIR: 'C:\\VK\\data\\avs-plugins',
    });
  });

  it('runs the Linux venv without any PYTHONHOME, even an inherited one', () => {
    const paths = createPaths('linux', '/d', { fallbackPythonXY: '3.14' });
    const env = vsEnvironment('linux', paths, { PATH: '/usr/bin', PYTHONHOME: '/usr' }, paths.PYTHON);
    expect(env).toEqual({
      PATH: '/d/vapoursynth-portable/bin:/usr/bin',
      PYTHONPATH: '/d/vapoursynth-portable/lib/python3.14/site-packages',
      VS_PLUGINS_PATH: '/d/vapoursynth-portable/lib/python3.14/site-packages/vapoursynth/plugins',
      VAPOURSYNTH_PLUGINS_PATH: '/d/vapoursynth-portable/lib/python3.14/site-packages/vapoursynth/plugins',
    });
  });

  it('only sets the plugin paths without a Python, and leaves the base alone', () => {
    const base = { PATH: '/usr/bin', PYTHONHOME: '/usr' };
    const env = vsEnvironment('linux', createPaths('linux', '/d'), base);
    expect(env.PYTHONHOME).toBe('/usr');
    expect(env.PYTHONPATH).toBeUndefined();
    expect(base).toEqual({ PATH: '/usr/bin', PYTHONHOME: '/usr' });
  });
});
