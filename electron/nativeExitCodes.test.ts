import { describe, expect, it } from 'vitest';
import { backendLabelsInUse, describeNativeExitCode } from './nativeExitCodes';

describe('describeNativeExitCode', () => {
  it('explains a missing function in a runtime DLL, naming the backend (#20)', () => {
    const message = describeNativeExitCode(3228369023, ['MIGraphX']);
    expect(message).toContain('0xC06D007F');
    expect(message).toContain('not the version it was built for');
    expect(message).toContain('MIGraphX backend');
    expect(message).toContain('such as DirectML');
  });

  it('explains a missing runtime DLL, also from a signed code', () => {
    const message = describeNativeExitCode(0xC06D007E | 0, ['TensorRT']);
    expect(message).toContain('0xC06D007E');
    expect(message).toContain('could not find a DLL');
    expect(message).toContain('TensorRT backend');
  });

  it('does not suggest DirectML to a DirectML run, and stays general without a backend', () => {
    expect(describeNativeExitCode(0xC06D007F, ['DirectML'])).not.toContain('such as DirectML');
    expect(describeNativeExitCode(0xC06D007F)).toContain('usually a GPU runtime that is missing or the wrong version');
  });

  it('leaves other codes alone', () => {
    expect(describeNativeExitCode(1)).toBeNull();
    expect(describeNativeExitCode(0xC0000005)).toBeNull();
    expect(describeNativeExitCode(null)).toBeNull();
    expect(describeNativeExitCode(undefined)).toBeNull();
  });
});

describe('backendLabelsInUse', () => {
  const model = (backend?: string, enabled = true) => ({ enabled, filterType: 'aiModel', modelPath: 'C:/m.onnx', backend: backend as never });

  it('names the backends of the enabled model steps as the script resolves them', () => {
    expect(backendLabelsInUse('directml', [model(), model('ncnn'), model('tensorrt', false), { enabled: true, filterType: 'custom' }], 'win32'))
      .toEqual(['DirectML', 'NCNN Vulkan']);
  });

  it('names DirectML for a MIGraphX selection on Windows, which runs there', () => {
    expect(backendLabelsInUse('migraphx', [model()], 'win32')).toEqual(['DirectML']);
    expect(backendLabelsInUse('migraphx', [model()], 'linux')).toEqual(['MIGraphX']);
  });

  it('is empty without model steps', () => {
    expect(backendLabelsInUse('tensorrt', undefined, 'win32')).toEqual([]);
  });
});
