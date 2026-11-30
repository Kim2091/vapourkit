import { describe, expect, it } from 'vitest';
import { applyPipCudaLibraryPath, pipCudaLibraryDirs } from './pipCudaLibraries';

const sp = '/venv/lib/python3.14/site-packages';

describe('pip CUDA library path', () => {
  it('lists the nvidia/<pkg>/lib folders that exist', () => {
    const dirs = pipCudaLibraryDirs(sp, () => ['cu13', 'cudnn', 'empty'], dir => !dir.includes('/empty/'));
    expect(dirs).toEqual([`${sp}/nvidia/cu13/lib`, `${sp}/nvidia/cudnn/lib`]);
    expect(pipCudaLibraryDirs(sp, () => { throw new Error('ENOENT'); })).toEqual([]);
  });

  it('puts them ahead of the inherited LD_LIBRARY_PATH on Linux, in order', () => {
    const env = applyPipCudaLibraryPath({ LD_LIBRARY_PATH: '/usr/local/cuda/lib64' }, sp, 'linux', ['/a', '/b']);
    expect(env.LD_LIBRARY_PATH).toBe('/a:/b:/usr/local/cuda/lib64');
  });

  it('leaves Windows alone', () => {
    expect(applyPipCudaLibraryPath({}, sp, 'win32', ['/a'])).toEqual({});
  });
});
