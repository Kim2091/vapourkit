import { describe, it, expect, vi } from 'vitest';

// Mock the logger to avoid file I/O during tests
vi.mock('./logger', () => ({
  logger: {
    error: vi.fn(),
    warn: vi.fn(),
    getLogPath: () => '/mock/log/path.log',
  },
}));

import { ErrorMessageHandler } from './errorMessageHandler';

describe('ErrorMessageHandler.extractErrorMessage', () => {
  it('returns unknown error for empty stderr', () => {
    expect(ErrorMessageHandler.extractErrorMessage('')).toBe('Unknown error (no error details available)');
  });

  it('returns unknown error for whitespace-only stderr', () => {
    expect(ErrorMessageHandler.extractErrorMessage('   \n  ')).toBe('Unknown error (no error details available)');
  });

  it('explains a MIGraphX HIP runtime that cannot load (the process dies with no traceback)', () => {
    // Captured from a real run on a machine without an AMD driver
    const stderr = 'Warning: Plugin C:\\p\\migx\\vsmigx.dll is using API3 which is deprecated and will be removed shortly.\n' +
      'vsmigx: failed to preload C:\\p\\migx\\vsmlrt-hip\\amdhip64_6.dll\n';
    expect(ErrorMessageHandler.extractErrorMessage(stderr)).toMatch(/^MIGraphX could not start the AMD HIP runtime\..*DirectML or NCNN\.$/);
  });

  it('explains a DirectML out-of-memory error in UTF-16, whatever the system language', () => {
    // ONNX Runtime's log line as it arrives on a Spanish Windows: UTF-16, so a NUL after every character
    const line = '[E:onnxruntime:, sequential_executor.cc:671] Non-zero status code returned while running DmlFusedNode_0_1 node. '
      + 'Exception(2) tid(2a38) 8007000E No hay suficientes recursos de memoria disponibles';
    const stderr = [...line].join('\0') + '\nOutput 4 frames in 133.49 seconds (0.03 fps)\n';
    expect(ErrorMessageHandler.extractErrorMessage(stderr)).toMatch(/^The GPU ran out of video memory/);
  });

  it('explains DirectML refusing a model operation at session start', () => {
    // The shape of the error from a laptop test (a model with 9-dimension tensors).
    const stderr = 'vapoursynth.Error: Exception during initialization: '
      + 'D:\\a\\_work\\1\\s\\onnxruntime\\core\\providers\\dml\\DmlExecutionProvider\\src\\AbiCustomRegistry.cpp(519)\\onnxruntime_pybind11_state.pyd!00007FFB: '
      + '(caller: 00007FFB) Exception(1) tid(3e4c) 80070057 The parameter is incorrect.\n';
    const message = ErrorMessageHandler.extractErrorMessage(stderr);
    expect(message).toMatch(/^DirectML could not start this model/);
    expect(message).toContain('more than 8 dimensions');
    // Not every invalid-parameter error is this one.
    expect(ErrorMessageHandler.extractErrorMessage('Error: 80070057 The parameter is incorrect.')).not.toMatch(/DirectML could not start/);
  });

  it('does not show the FFmpeg version banner as the error', () => {
    const stderr = 'ffmpeg version 2026-10-22-git full_build Copyright (c) 2000-2026 the FFmpeg developers\n'
      + '  built with gcc 16.2.0\n  configuration: --enable-gpl\n'
      + '  libavfilter    12.  5.100 / 12.  5.100\n  libswscale     10.  2.100 / 10.  2.100\n'
      + '  libswresample   7.  3.101 /  7.  3.101\n';
    expect(ErrorMessageHandler.extractErrorMessage(stderr)).toBe('FFmpeg stopped before encoding anything. The log has its full output.');
  });

  it('extracts Error: pattern', () => {
    const stderr = 'Some output\nError: Could not open file\nMore output';
    expect(ErrorMessageHandler.extractErrorMessage(stderr)).toBe('Could not open file');
  });

  it('extracts Failed to retrieve frame pattern', () => {
    const stderr = 'Failed to retrieve frame 42 with error: Memory allocation failed';
    expect(ErrorMessageHandler.extractErrorMessage(stderr)).toBe('Memory allocation failed');
  });

  it('extracts Exception: pattern', () => {
    const stderr = 'Exception: Invalid model format';
    expect(ErrorMessageHandler.extractErrorMessage(stderr)).toBe('Invalid model format');
  });

  it('clips long error messages to maxLength', () => {
    const longError = 'Error: ' + 'x'.repeat(500);
    const result = ErrorMessageHandler.extractErrorMessage(longError, 50);
    expect(result.length).toBeLessThanOrEqual(53); // 50 + '...'
    expect(result.endsWith('...')).toBe(true);
  });

  it('falls back to last lines when no pattern matches', () => {
    const stderr = 'line 1\nline 2\nline 3\nline 4\nline 5';
    const result = ErrorMessageHandler.extractErrorMessage(stderr);
    expect(result).toContain('line 5');
    expect(result).toContain('line 4');
    expect(result).toContain('line 3');
  });

  it('clips fallback lines to maxLength', () => {
    const longLines = 'a'.repeat(200) + '\n' + 'b'.repeat(200);
    const result = ErrorMessageHandler.extractErrorMessage(longLines, 100);
    expect(result.length).toBeLessThanOrEqual(103);
  });

  it('respects custom maxLength parameter', () => {
    const stderr = 'Error: ' + 'a'.repeat(1000);
    const result = ErrorMessageHandler.extractErrorMessage(stderr, 100);
    expect(result.length).toBeLessThanOrEqual(103);
  });
});

describe('ErrorMessageHandler.formatUserErrorMessage', () => {
  it('formats error type and detail', () => {
    const result = ErrorMessageHandler.formatUserErrorMessage('VapourSynth Error', 'Script failed');
    expect(result).toContain('VapourSynth Error: Script failed');
  });

  it('includes log path guidance', () => {
    const result = ErrorMessageHandler.formatUserErrorMessage('FFmpeg Error', 'Encoding failed');
    expect(result).toContain('log file');
    expect(result).toContain('/mock/log/path.log');
  });
});

describe('ErrorMessageHandler.extractErrorMessage: noise and NVENC', () => {
  const api3 = (dll: string) =>
    `Warning: Plugin c:\program files\vapourkit\data\vapoursynth-portable\Lib\site-packages\vapoursynth\plugins\${dll} is using API3 which is deprecated and will be removed shortly.`;

  it('never reports the API3 autoload notices as the error', () => {
    const stderr = [api3('vsncnn.dll'), api3('vsnlm_cuda.dll'), api3('wnnm.dll'), ''].join('\r\n');
    const result = ErrorMessageHandler.extractErrorMessage(stderr);
    expect(result).not.toContain('API3');
    expect(result).toContain('stopped without printing an error');
  });

  it('finds the real error behind the notices', () => {
    const stderr = [api3('vsncnn.dll'), 'Script evaluation failed:', 'Python exception: No module named vsmlrt'].join('\n');
    expect(ErrorMessageHandler.extractErrorMessage(stderr)).not.toContain('API3');
  });

  // R82 refuses these outright; issue #20's wheel-installed bm3d plugins.
  const refused = (dll: string) =>
    `Warning: Plugin C:\\vk\\vapoursynth\\plugins\\${dll} uses API 3, which is no longer supported.`;

  it('does not blame refused API 3 plugins for a failure that does not need them', () => {
    const stderr = [refused('bm3dcpu\\bm3dcpu.dll'), refused('bm3dhip\\bm3dhip.dll'),
      'Script evaluation failed:', 'Python exception: vsmigx: failed to compile the model'].join('\r\n');
    const result = ErrorMessageHandler.extractErrorMessage(stderr);
    expect(result).not.toContain('API 3');
    expect(result).not.toContain('newer than');
    expect(result).toContain('vsmigx: failed to compile the model');
  });

  it('explains refused API 3 plugins when the script asks for a namespace that is missing', () => {
    const stderr = [refused('bm3dcpu\\bm3dcpu.dll'), 'Script evaluation failed:',
      'Python exception: No attribute with the name bm3dcpu exists. Did you mistype a plugin namespace or forget to install a plugin?'].join('\n');
    const result = ErrorMessageHandler.extractErrorMessage(stderr);
    expect(result).toContain('bm3dcpu.dll');
    expect(result).toContain('API 3');
  });

  it('explains an NVIDIA driver too old for NVENC instead of "Output file is empty"', () => {
    const stderr = [
      '[h264_nvenc @ 000002bc1db72000] Driver does not support the required nvenc API version. Required: 13.1 Found: 13.0',
      '[h264_nvenc @ 000002bc1db72000] The minimum required Nvidia driver for nvenc is 610.00 or newer',
      '[out#1/image2pipe @ 000002bc1c0f7300] Output file is empty, nothing was encoded',
      'Conversion failed!',
    ].join('\r\n');
    const result = ErrorMessageHandler.extractErrorMessage(stderr);
    expect(result).toContain('NVIDIA driver is too old');
    expect(result).toContain('610 or newer');
  });
});


describe('ErrorMessageHandler.extractErrorMessage for an engine that will not load', () => {
  it('gives the plain sentence for a render whose engine fails to deserialize', () => {
    const stderr = [
      'Critical: IRuntime::deserializeCudaEngine: Error Code 1: Serialization (Serialization assertion plan.header.size == blobSize failed. In nvinfer1::Runtime::parsePlan at C:\\_src\\runtime\\dispatch\\runtime.cpp:804)',
      'Script evaluation failed:',
      'Python exception: TensorRT could not load the engine D:/models/2x_Bar_bf16_4k.engine. It was most likely built for another TensorRT version, GPU or driver. Rebuild it.',
    ].join('\n');
    expect(ErrorMessageHandler.extractErrorMessage(stderr)).toBe('The TensorRT engine for 2x_Bar could not be loaded. It was most likely built for another TensorRT version, '
      + 'graphics card or driver. Rebuild it with Rebuild engine at the top of the window.');
  });
});
