import { describe, expect, it } from 'vitest';
import { cleanConsoleText, engineLoadFailure, formatVapourSynthValidationError, knownFailureCause, setEngineLoadFailureListener } from './vapourSynthErrorFormatter';
import { describeApi3PluginError } from './vapoursynthCore';

describe('formatVapourSynthValidationError', () => {
  it('removes API3 plugin deprecation notices while preserving the actual error', () => {
    const output = [
      'Warning: Plugin C:\\plugins\\autocrop.dll is using API3 which is deprecated and will be removed shortly.',
      'Warning: Plugin C:\\plugins\\fgrain_cuda.dll is using API3 which is deprecated and will be removed shortly.',
      'Script evaluation failed:',
      'Python exception: ModuleNotFoundError: No module named \'vs_undistort\'',
    ].join('\r\n');

    const message = formatVapourSynthValidationError(output);
    expect(message).toContain('Plugins');
    expect(message).toContain('Partial reinstall');
    expect(message).toContain("Script evaluation failed:\nPython exception: ModuleNotFoundError: No module named 'vs_undistort'");
  });

  it('identifies missing application modules without recommending plugin reinstall', () => {
    const message = formatVapourSynthValidationError("ModuleNotFoundError: No module named 'vk_model_runtime'");
    expect(message).toContain('application-file or Python search-path problem');
    expect(message).not.toContain('Partial reinstall');
    expect(message).not.toContain('Open Plugins');
  });

  it('preserves other warnings that may help diagnose the failure', () => {
    const output = [
      'Warning: Plugin C:\\plugins\\autocrop.dll is using API3 which is deprecated and will be removed shortly.',
      'Warning: model file is missing',
      'Script evaluation failed',
    ].join('\n');

    expect(formatVapourSynthValidationError(output)).toBe(
      'Warning: model file is missing\nScript evaluation failed',
    );
  });

  it('uses a concise fallback when startup notices are the only output', () => {
    const output = 'Warning: Plugin C:\\plugins\\autocrop.dll is using API3 which is deprecated and will be removed shortly.';

    expect(formatVapourSynthValidationError(output)).toBe(
      'VapourSynth failed before producing output. Check the log for details.',
    );
  });

  it('does not put refused API 3 plugins ahead of an unrelated error (issue #20)', () => {
    const output = [
      'Warning: Plugin C:\\vk\\plugins\\bm3dcpu\\bm3dcpu.dll uses API 3, which is no longer supported.',
      'Warning: Plugin C:\\vk\\plugins\\bm3dhip\\bm3dhip.dll uses API 3, which is no longer supported.',
      'Script evaluation failed:',
      'Python exception: MIGraphX: failed to parse the model',
    ].join('\r\n');

    expect(formatVapourSynthValidationError(output)).toBe(
      'Script evaluation failed:\nPython exception: MIGraphX: failed to parse the model',
    );
  });

  it('does not name refused API 3 plugins when vspipe stopped without an error of its own', () => {
    const output = 'Warning: Plugin C:\\vk\\plugins\\bm3dcpu\\bm3dcpu.dll uses API 3, which is no longer supported.';

    expect(formatVapourSynthValidationError(output)).toBe(
      'VapourSynth failed before producing output. Check the log for details.',
    );
  });

  it('explains unbridged API 3 plugins instead of the misleading missing-namespace error', () => {
    const output = [
      'Warning: Plugin c:\\vk\\plugins\\EEDI2.dll uses API 3, which is no longer supported.',
      'Critical: Plugin c:\\vk\\plugins\\ort\\vsort.dll uses API 3, which is no longer supported.',
      'Script evaluation failed:',
      'Python exception: No attribute with the name ort exists. Did you mistype a plugin namespace or forget to install a plugin?',
    ].join('\r\n');

    expect(formatVapourSynthValidationError(output)).toBe(
      `${describeApi3PluginError(output)}\n\nScript evaluation failed:\n` +
      'Python exception: No attribute with the name ort exists. Did you mistype a plugin namespace or forget to install a plugin?',
    );
  });
});

describe('output from ONNX Runtime and the GPU backends', () => {
  const utf16 = (text: string) => text.split('').map(c => `${c}\0`).join('');
  const directMlRefusal = 'Exception during initialization: D:\\a\\_work\\onnxruntime\\core\\providers\\dml\\DmlExecutionProvider\\src\\AbiCustomRegistry.cpp(519)\\onnxruntime.dll!00007FFB: '
    + '(caller: 00007FFB) Exception(1) tid(3e4c) 80070057 The parameter is incorrect.';

  it('reads UTF-16 and coloured warnings as plain text', () => {
    expect(cleanConsoleText(utf16('\x1b[0;93m2026-12-10 [W:onnxruntime] warning\x1b[m'))).toBe('2026-12-10 [W:onnxruntime] warning');
    expect(cleanConsoleText('plain\ntext')).toBe('plain\ntext');
  });

  it('leads a validation or preview error with the plain cause, and keeps the output after it', () => {
    const message = formatVapourSynthValidationError(`${utf16('[W:onnxruntime] note\n')}Python exception: ${directMlRefusal}`);
    expect(message).toMatch(/^DirectML could not start this model/);
    expect(message).toContain('AbiCustomRegistry.cpp(519)');
    expect(message).not.toContain('\0');
  });

  it('knows a GPU out of memory, a DirectML refusal and MIGraphX failing to start, and nothing else', () => {
    expect(knownFailureCause(directMlRefusal)).toMatch(/^DirectML could not start/);
    expect(knownFailureCause(utf16(directMlRefusal))).toMatch(/^DirectML could not start/);
    expect(knownFailureCause('CUDA_ERROR_OUT_OF_MEMORY')).toMatch(/ran out of video memory/);
    expect(knownFailureCause('vsmigx: failed to preload C:\\x\\amdhip64_6.dll')).toMatch(/^MIGraphX could not start/);
    expect(knownFailureCause('Python exception: No module named foo')).toBeNull();
    expect(knownFailureCause('Error: 80070057 The parameter is incorrect.')).toBeNull();
  });
});

describe('a frame size the model cannot divide', () => {
  it('is said in plain words for TensorRT and for ONNX Runtime', () => {
    // The tester's 1080p render of the shipped FDAT on TensorRT, and the same on the CPU.
    const tensorrt = "[E] IShuffleLayer /groups/groups.0/blocks.0/attn/Reshape: reshaping failed for tensor: /groups/groups.0/blocks.0/attn/Transpose_output_0 "
      + 'Reshape would change volume 62208000 to 62668800 ... input dims{1 518400 120} reshape dims{1 68 8 120 8 120}\n'
      + 'Python exception: operator (): failed to get internal activation buffer size';
    const onnxRuntime = "Non-zero status code returned while running Reshape node. Name:'/groups/groups.0/blocks.0/attn/Reshape' "
      + 'Status Message: The input tensor cannot be reshaped to the requested shape. Input shape:{1,1296,120}, requested shape:{1,5,8,5,8,120}';
    for (const output of [tensorrt, onnxRuntime, 'Error: operator (): failed to get internal activation buffer size']) {
      const cause = knownFailureCause(output);
      expect(cause).toMatch(/^The model could not run at this frame size/);
      expect(cause).toContain('1920x1088 instead of 1920x1080');
    }
  });
});

describe('a TensorRT engine that will not load', () => {
  // vspipe's output on a Windows laptop (TensorRT 11.5) for a damaged engine.
  const damaged = [
    'Critical: IRuntime::deserializeCudaEngine: Error Code 1: Serialization (Serialization assertion plan.header.size == blobSize failed. In nvinfer1::Runtime::parsePlan at C:\\_src\\runtime\\dispatch\\runtime.cpp:804)',
    'Script evaluation failed:',
    'Python exception: operator (): engine deserialization failed',
    'Traceback (most recent call last):',
    'vapoursynth.Error: operator (): engine deserialization failed',
  ].join('\r\n');
  const named = [
    damaged,
    '',
    'The above exception was the direct cause of the following exception:',
    '',
    'RuntimeError: TensorRT could not load the engine C:/Users/A B/Vapourkit/models/4x-Foo_fp16_1080p.engine. It was most likely built for another TensorRT version, GPU or driver. Rebuild it.',
  ].join('\r\n');

  it('is recognised from vs-mlrt\'s own lines, without naming an engine', () => {
    expect(engineLoadFailure(damaged)).toEqual({ enginePath: null });
    expect(knownFailureCause(damaged)).toMatch(/^A TensorRT engine of this workflow could not be loaded\. It was most likely built for another TensorRT version, graphics card or driver\./);
  });

  it('names the engine and its model when the runtime says which it was', () => {
    expect(engineLoadFailure(named)).toEqual({ enginePath: 'C:/Users/A B/Vapourkit/models/4x-Foo_fp16_1080p.engine' });
    expect(knownFailureCause(named)).toBe('The TensorRT engine for 4x-Foo could not be loaded. It was most likely built for another TensorRT version, '
      + 'graphics card or driver. Rebuild it with Rebuild engine at the top of the window.');
  });

  it.each([
    'Error Code 6: API Usage Error (The engine plan file is not compatible with this version of TensorRT, expecting library version 11.5.0.63 got 10.13.0.35, please rebuild.)',
    'Serialization assertion stdVersionRead == kSERIALIZATION_VERSION failed.Version tag does not match',
    'The engine plan file is generated on an incompatible device, expecting compute 8.9 got compute 12.0, please rebuild.',
  ])('is recognised from TensorRT\'s mismatch message: %s', line => {
    expect(engineLoadFailure(`Critical: ${line}`)).toEqual({ enginePath: null });
  });

  it('leads the preview and Validate message, and tells the listener which engine', () => {
    const heard: string[] = [];
    setEngineLoadFailureListener(path => heard.push(path));
    try {
      const message = formatVapourSynthValidationError(named);
      expect(message.split('\n')[0]).toMatch(/^The TensorRT engine for 4x-Foo could not be loaded\./);
      formatVapourSynthValidationError(damaged);
      formatVapourSynthValidationError('Python exception: something else');
    } finally {
      setEngineLoadFailureListener(null);
    }
    expect(heard).toEqual(['C:/Users/A B/Vapourkit/models/4x-Foo_fp16_1080p.engine']);
  });

  it('is not claimed for other failures', () => {
    expect(engineLoadFailure('Python exception: No attribute with the name trt exists')).toBeNull();
    expect(engineLoadFailure('RuntimeError: The engine for foo is missing. Use Rebuild engine in the main window.')).toBeNull();
  });
});
