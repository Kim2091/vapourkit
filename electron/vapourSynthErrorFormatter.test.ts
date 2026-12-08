import { describe, expect, it } from 'vitest';
import { formatVapourSynthValidationError } from './vapourSynthErrorFormatter';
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
