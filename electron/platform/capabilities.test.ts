import { describe, expect, it } from 'vitest';
import { capabilitiesFor } from './capabilities';
import { getBackendsForPlatform, getWithdrawnBackends } from '../providers/descriptors';

describe('capabilitiesFor', () => {
  it('describes the Windows build', () => {
    expect(capabilitiesFor('win32')).toEqual({
      pathsCaseSensitive: false,
      backends: getBackendsForPlatform('win32').map(backend => backend.id),
      defaultBackend: 'tensorrt',
      withdrawnBackends: getWithdrawnBackends('win32'),
      pythonVenv: false,
      bundledVideoCompare: true,
      videoEncoders: ['software', 'nvidia', 'amd', 'intel'],
    });
  });

  it('describes the Mac build', () => {
    expect(capabilitiesFor('darwin')).toMatchObject({
      pathsCaseSensitive: false, backends: ['coreml', 'ncnn'], defaultBackend: 'coreml', pythonVenv: true, bundledVideoCompare: false,
      videoEncoders: ['software', 'apple'],
    });
  });

  it('describes the Linux build', () => {
    const linux = capabilitiesFor('linux');
    expect(linux).toMatchObject({ pathsCaseSensitive: true, pythonVenv: true, bundledVideoCompare: false });
    expect(linux.backends).toEqual(getBackendsForPlatform('linux').map(backend => backend.id));
    expect(linux.backends).toContain(linux.defaultBackend);
    expect(linux.backends).not.toContain('directml');
  });
});
