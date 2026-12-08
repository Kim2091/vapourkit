import { describe, expect, it } from 'vitest';
import { API3_UNSUPPORTED, api3PluginCanBeTheCause, describeApi3PluginError, describeCoreTooNew, VAPOURSYNTH_VERSION } from './vapoursynthCore';

describe('core past the pin and API 3 diagnostics', () => {
  it('recognises the R80+ API 3 refusal', () => {
    expect(API3_UNSUPPORTED.test(
      'Critical: Plugin c:\\vk\\plugins\\ort\\vsort.dll uses API 3, which is no longer supported.')).toBe(true);
    expect(API3_UNSUPPORTED.test(
      'Warning: Plugin c:\\vk\\autocrop.dll is using API3 which is deprecated and will be removed shortly.')).toBe(false);
  });

  it('blames refused API 3 plugins only for a missing namespace', () => {
    const refused = 'Warning: Plugin c:\\vk\\plugins\\bm3dcpu\\bm3dcpu.dll uses API 3, which is no longer supported.';
    expect(api3PluginCanBeTheCause(`${refused}\nNo attribute with the name bm3dcpu exists.`)).toBe(true);
    expect(api3PluginCanBeTheCause(`${refused}\nvspipe: failed to evaluate the script`)).toBe(false);
    expect(api3PluginCanBeTheCause(refused)).toBe(false);
    expect(api3PluginCanBeTheCause('No attribute with the name ort exists.')).toBe(false);
  });

  it('names the offending API 3 plugin(s) and remediation', () => {
    const msg = describeApi3PluginError(
      'Critical: Plugin c:\\vk\\plugins\\EEDI2.dll uses API 3, which is no longer supported.',
    );
    expect(msg).toContain('EEDI2.dll');
    expect(msg).toContain(`R${VAPOURSYNTH_VERSION}`);
    expect(msg).toContain('Partial reinstall');
  });

  it('names the pin and the fix for cores past the pin', () => {
    expect(describeCoreTooNew()).toContain(`newer than R${VAPOURSYNTH_VERSION}`);
    expect(describeCoreTooNew()).toContain('Restart Vapourkit');
  });
});
