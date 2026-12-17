import { describe, expect, it } from 'vitest';
import { scriptKeyOf } from './previewScriptKey';

const script = (dir: string, stem: string) => `core.std.LoadPlugin(r"x")\nclip = source(r"${dir}${stem}_index")\n# ${dir.replace(/\\/g, '\\\\')}${stem}.json\n`;

describe('scriptKeyOf', () => {
  it('matches two Windows scripts for the same chain, whatever slashes they use for their folder', () => {
    const a = scriptKeyOf(script('C:/Users/me/AppData/Local/Temp/', 'VSR_upscale_1_aaa'), 'C:\\Users\\me\\AppData\\Local\\Temp\\VSR_upscale_1_aaa.vpy');
    const b = scriptKeyOf(script('C:\\Users\\me\\AppData\\Local\\Temp\\', 'VSR_upscale_2_bbb'), 'C:\\Users\\me\\AppData\\Local\\Temp\\VSR_upscale_2_bbb.vpy');
    const c = scriptKeyOf(script('C:\\Users\\me\\AppData\\Local\\Temp\\', 'VSR_upscale_3_ccc'), 'C:\\Users\\me\\AppData\\Local\\Temp\\VSR_upscale_3_ccc.vpy');
    expect(a).not.toContain('VSR_upscale_1');
    expect(b).toBe(c);
  });

  it('matches two Linux scripts and tells different chains apart', () => {
    const a = scriptKeyOf('clip = f("/tmp/VSR_upscale_1_aaa_index", 2)', '/tmp/VSR_upscale_1_aaa.vpy');
    const b = scriptKeyOf('clip = f("/tmp/VSR_upscale_2_bbb_index", 2)', '/tmp/VSR_upscale_2_bbb.vpy');
    const c = scriptKeyOf('clip = f("/tmp/VSR_upscale_3_ccc_index", 4)', '/tmp/VSR_upscale_3_ccc.vpy');
    expect(a).toBe(b);
    expect(c).not.toBe(a);
  });
});
