import { describe, it, expect } from 'vitest';
import {
  ffmpegArgsFor,
  av1SpeedForPreset,
  av1SpeedOf,
  getQualityStep,
  parseFfmpegArgs,
  generateFfmpegArgs,
  getRecommendedCrfRange,
  getAvailablePresets,
  getDefaultPreset,
  getPresetDisplayName,
  supportsCrf,
  supportsPreset,
  getAvailableEncoders,
  getEncoderDisplayName,
  getEncoderShortName,
  clampQuality,
  type FfmpegConfig,
} from './ffmpegConfig';

describe('parseFfmpegArgs', () => {
  it('parses basic h264 software args', () => {
    const result = parseFfmpegArgs('-c:v libx264 -preset medium -crf 18');
    expect(result.codec).toBe('h264');
    expect(result.encoder).toBe('software');
    expect(result.preset).toBe('medium');
    expect(result.crf).toBe(18);
  });

  it('parses NVENC h265 args', () => {
    const result = parseFfmpegArgs('-c:v hevc_nvenc -preset p7 -crf 20');
    expect(result.codec).toBe('h265');
    expect(result.encoder).toBe('nvidia');
    expect(result.preset).toBe('p7');
    expect(result.crf).toBe(20);
  });

  it('parses AV1 software args saved with a numeric SVT-AV1 preset as the nearest Essential speed', () => {
    const result = parseFfmpegArgs('-c:v libsvtav1 -preset 8 -crf 25');
    expect(result.codec).toBe('av1');
    expect(result.encoder).toBe('software');
    expect(result.preset).toBe('faster');
    expect(result.crf).toBe(25);
  });

  it('parses an Essential speed and a quarter-step CRF', () => {
    const result = parseFfmpegArgs('-c:v libsvtav1 -svtav1-params speed=slow -crf 27.75 -vf setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709 -map_metadata 1');
    expect(result).toEqual({ codec: 'av1', encoder: 'software', preset: 'slow', crf: 27.75 });
  });

  it('keeps other SVT-AV1 parameters and off-step CRFs as custom', () => {
    expect(parseFfmpegArgs('-c:v libsvtav1 -svtav1-params speed=slow:film-grain=8 -crf 30').codec).toBe('custom');
    expect(parseFfmpegArgs('-c:v libsvtav1 -svtav1-params speed=slow -crf 30.3').codec).toBe('custom');
    expect(parseFfmpegArgs('-c:v libx264 -preset medium -crf 18.5').codec).toBe('custom');
  });

  it('detects custom codec as custom', () => {
    const result = parseFfmpegArgs('-c:v rawvideo');
    expect(result.codec).toBe('custom');
  });

  it('returns defaults when no args match', () => {
    const result = parseFfmpegArgs('');
    expect(result.codec).toBe('h264');
    expect(result.encoder).toBe('software');
  });

  it('marks args with extra flags as custom', () => {
    const result = parseFfmpegArgs('-c:v libx264 -preset medium -crf 18 -b:v 5M');
    expect(result.codec).toBe('custom');
    expect(result.customArgs).toBeDefined();
  });
});

describe('generateFfmpegArgs', () => {
  it('generates h264 software args', () => {
    const config: FfmpegConfig = { codec: 'h264', encoder: 'software', preset: 'medium', crf: 18 };
    const result = generateFfmpegArgs(config);
    expect(result).toContain('-c:v libx264');
    expect(result).toContain('-preset medium');
    expect(result).toContain('-crf 18');
  });

  it('generates h265 nvidia args', () => {
    const config: FfmpegConfig = { codec: 'h265', encoder: 'nvidia', preset: 'p7', crf: 20 };
    const result = generateFfmpegArgs(config);
    expect(result).toContain('-c:v hevc_nvenc');
    expect(result).toContain('-preset p7');
  });

  it('omits preset and CRF for ProRes', () => {
    const config: FfmpegConfig = { codec: 'prores', encoder: 'software', preset: 'medium', crf: 18 };
    const result = generateFfmpegArgs(config);
    expect(result).toContain('-c:v prores_ks');
    expect(result).not.toContain('-preset');
    expect(result).not.toContain('-crf');
  });

  it('returns custom args when codec is custom', () => {
    const config: FfmpegConfig = { codec: 'custom', encoder: 'software', preset: 'medium', crf: 18, customArgs: '-c:v rawvideo' };
    expect(generateFfmpegArgs(config)).toBe('-c:v rawvideo');
  });
});

describe('getRecommendedCrfRange', () => {
  it('returns correct range for h264', () => {
    const range = getRecommendedCrfRange('h264');
    expect(range).toEqual({ min: 0, max: 51, default: 18 });
  });

  it('returns correct range for h265', () => {
    expect(getRecommendedCrfRange('h265').default).toBe(20);
  });

  it('returns the SVT-AV1-Essential CRF range for av1', () => {
    const range = getRecommendedCrfRange('av1');
    expect(range).toEqual({ min: 1, max: 70, default: 25 });
  });
});

describe('getAvailablePresets', () => {
  it('returns NVENC presets for nvidia', () => {
    const presets = getAvailablePresets('h264', 'nvidia');
    expect(presets).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7']);
  });

  it('returns AMF presets for amd', () => {
    const presets = getAvailablePresets('h264', 'amd');
    expect(presets).toEqual(['speed', 'balanced', 'quality']);
  });

  it('returns the Essential speeds for software av1, fastest first', () => {
    expect(getAvailablePresets('av1', 'software')).toEqual(['faster', 'fast', 'medium', 'slow', 'slower']);
  });

  it('returns single preset for prores', () => {
    expect(getAvailablePresets('prores', 'software')).toEqual(['medium']);
  });
});

describe('getDefaultPreset', () => {
  it('returns medium for software h264', () => {
    expect(getDefaultPreset('software', 'h264')).toBe('medium');
  });

  it('returns medium for software av1', () => {
    expect(getDefaultPreset('software', 'av1')).toBe('medium');
  });

  it('returns p7 for nvidia', () => {
    expect(getDefaultPreset('nvidia')).toBe('p7');
  });

  it('returns quality for amd', () => {
    expect(getDefaultPreset('amd')).toBe('quality');
  });

  it('returns veryslow for intel', () => {
    expect(getDefaultPreset('intel')).toBe('veryslow');
  });
});

describe('getPresetDisplayName', () => {
  it('maps NVENC low presets to Fastest', () => {
    expect(getPresetDisplayName('p1')).toBe('Fastest');
    expect(getPresetDisplayName('p2')).toBe('Fastest');
  });

  it('maps NVENC high presets to Best Quality', () => {
    expect(getPresetDisplayName('p5')).toBe('Best Quality');
    expect(getPresetDisplayName('p7')).toBe('Best Quality');
  });

  it('maps SVT-AV1 numeric presets', () => {
    expect(getPresetDisplayName('0')).toBe('Best Quality');
    expect(getPresetDisplayName('8')).toBe('Fast Encode');
    expect(getPresetDisplayName('12')).toBe('Fastest');
  });

  it('maps AMF presets', () => {
    expect(getPresetDisplayName('speed')).toBe('Fast Encode');
    expect(getPresetDisplayName('quality')).toBe('Best Quality');
  });

  it('maps standard x264 presets', () => {
    expect(getPresetDisplayName('ultrafast')).toBe('Fast Encode');
    expect(getPresetDisplayName('medium')).toBe('Balanced');
    expect(getPresetDisplayName('veryslow')).toBe('Best Quality');
  });
});

describe('supportsCrf', () => {
  it('returns true for h264, h265, av1', () => {
    expect(supportsCrf('h264')).toBe(true);
    expect(supportsCrf('h265')).toBe(true);
    expect(supportsCrf('av1')).toBe(true);
  });

  it('returns false for prores and custom', () => {
    expect(supportsCrf('prores')).toBe(false);
    expect(supportsCrf('custom')).toBe(false);
  });
});

describe('supportsPreset', () => {
  it('returns false for prores', () => {
    expect(supportsPreset('prores')).toBe(false);
  });
});

describe('getAvailableEncoders', () => {
  it('returns all encoders for h264/h265/av1', () => {
    expect(getAvailableEncoders('h264')).toEqual(['software', 'nvidia', 'amd', 'intel', 'apple']);
    expect(getAvailableEncoders('av1')).toEqual(['software', 'nvidia', 'amd', 'intel']);
  });

  it('writes and reads back VideoToolbox arguments', () => {
    const args = generateFfmpegArgs({ codec: 'h265', encoder: 'apple', preset: 'medium', crf: 65 });
    expect(args).toContain('-c:v hevc_videotoolbox -tag:v hvc1 -q:v 65');
    expect(args).not.toContain('-preset');
    expect(parseFfmpegArgs(args)).toMatchObject({ codec: 'h265', encoder: 'apple', crf: 65 });
  });

  it('turns an AV1 speed into a numeric preset on macOS only', () => {
    const args = generateFfmpegArgs({ codec: 'av1', encoder: 'software', preset: 'slow', crf: 25 });
    expect(ffmpegArgsFor(args, 'linux')).toBe(args);
    expect(ffmpegArgsFor(args, 'darwin')).toContain('-c:v libsvtav1 -preset 4 -crf 25');
  });

  it('returns only software for prores', () => {
    expect(getAvailableEncoders('prores')).toEqual(['software']);
  });
});

describe('getEncoderDisplayName', () => {
  it('returns correct display names', () => {
    expect(getEncoderDisplayName('software')).toBe('CPU (Software)');
    expect(getEncoderDisplayName('nvidia')).toBe('NVIDIA (NVENC)');
  });
});

describe('getEncoderShortName', () => {
  it('returns correct short names', () => {
    expect(getEncoderShortName('software')).toBe('CPU');
    expect(getEncoderShortName('nvidia')).toBe('NVIDIA');
  });
});

describe('hardware encoder rate control', () => {
  it('uses -cq instead of -crf for NVENC, which ignores -crf entirely', () => {
    const config: FfmpegConfig = { codec: 'av1', encoder: 'nvidia', preset: 'p7', crf: 20 };
    const result = generateFfmpegArgs(config);
    expect(result).toContain('-c:v av1_nvenc');
    expect(result).toContain('-cq 20');
    expect(result).not.toContain('-crf');
  });

  it('pairs -cq with -b:v 0 so the default bitrate cap does not bound quality', () => {
    const config: FfmpegConfig = { codec: 'av1', encoder: 'nvidia', preset: 'p7', crf: 20 };
    expect(generateFfmpegArgs(config)).toContain('-b:v 0');
  });

  it('lifts NVENC quality 0 to 1, since 0 means "automatic" not "lossless"', () => {
    const config: FfmpegConfig = { codec: 'av1', encoder: 'nvidia', preset: 'p7', crf: 0 };
    const result = generateFfmpegArgs(config);
    expect(result).toContain('-cq 1');
    expect(result).not.toContain('-cq 0');
  });

  it('uses cqp quantisers for AMF', () => {
    const config: FfmpegConfig = { codec: 'h264', encoder: 'amd', preset: 'quality', crf: 20 };
    const result = generateFfmpegArgs(config);
    expect(result).toContain('-rc cqp');
    expect(result).toContain('-qp_i 20');
    expect(result).toContain('-qp_p 20');
    expect(result).toContain('-qp_b 20');
    expect(result).not.toContain('-crf');
  });

  it('omits -qp_b for hevc_amf, which has no such option', () => {
    const config: FfmpegConfig = { codec: 'h265', encoder: 'amd', preset: 'quality', crf: 20 };
    const result = generateFfmpegArgs(config);
    expect(result).toContain('-qp_i 20');
    expect(result).not.toContain('-qp_b');
  });

  it('uses -global_quality for QSV', () => {
    const config: FfmpegConfig = { codec: 'h265', encoder: 'intel', preset: 'veryslow', crf: 22 };
    const result = generateFfmpegArgs(config);
    expect(result).toContain('-global_quality 22');
    expect(result).not.toContain('-crf');
  });

  it('keeps -crf for software encoders', () => {
    const config: FfmpegConfig = { codec: 'av1', encoder: 'software', preset: 'medium', crf: 25 };
    const result = generateFfmpegArgs(config);
    expect(result).toContain('-crf 25');
    expect(result).not.toContain('-cq');
  });

  it('gives SVT-AV1-Essential its speed in -svtav1-params and no -preset', () => {
    expect(generateFfmpegArgs({ codec: 'av1', encoder: 'software', preset: 'slow', crf: 27.25 }))
      .toBe('-c:v libsvtav1 -svtav1-params speed=slow -crf 27.25 -vf setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709 -map_metadata 1');
    // A numeric preset that reaches here (an old queue item) becomes its nearest speed.
    expect(generateFfmpegArgs({ codec: 'av1', encoder: 'software', preset: '10', crf: 30 })).toContain('-svtav1-params speed=faster');
    expect(generateFfmpegArgs({ codec: 'av1', encoder: 'software', preset: 'ultrafast', crf: 30 })).toContain('-svtav1-params speed=medium');
  });

  it('round-trips every Essential speed through the argument string', () => {
    for (const preset of getAvailablePresets('av1', 'software')) {
      const parsed = parseFfmpegArgs(generateFfmpegArgs({ codec: 'av1', encoder: 'software', preset, crf: 32.5 }));
      expect(parsed).toEqual({ codec: 'av1', encoder: 'software', preset, crf: 32.5 });
    }
  });
});

describe('SVT-AV1-Essential speeds', () => {
  it('maps each numeric SVT-AV1 preset to the nearest speed, ties to the slower', () => {
    const expected: Record<string, string> = {
      '-2': 'slower', '-1': 'slower', '0': 'slower', '1': 'slower', '2': 'slower', '3': 'slower', '4': 'slow',
      '5': 'medium', '6': 'fast', '7': 'fast', '8': 'faster', '9': 'faster', '12': 'faster', '13': 'faster',
    };
    for (const [preset, speed] of Object.entries(expected)) expect(av1SpeedForPreset(preset), preset).toBe(speed);
    expect(av1SpeedForPreset('medium')).toBeNull();
    expect(av1SpeedForPreset('p7')).toBeNull();
  });

  it('reads the speed out of -svtav1-params', () => {
    expect(av1SpeedOf('-c:v libsvtav1 -svtav1-params speed=fast -crf 30')).toBe('fast');
    expect(av1SpeedOf('-c:v libsvtav1 -svtav1-params tune=0:speed=slower')).toBe('slower');
    expect(av1SpeedOf('-c:v libsvtav1 -svtav1-params speed=bogus')).toBeNull();
    expect(av1SpeedOf('-c:v libsvtav1 -preset 6')).toBeNull();
  });

  it('moves the quality in quarter steps for CPU AV1 only', () => {
    expect(getQualityStep('av1', 'software')).toBe(0.25);
    expect(getQualityStep('av1', 'nvidia')).toBe(1);
    expect(getQualityStep('h264', 'software')).toBe(1);
    expect(clampQuality('av1', 'software', 27.3)).toBe(27.25);
    expect(clampQuality('av1', 'software', 0)).toBe(1);
    expect(clampQuality('av1', 'software', 80)).toBe(70);
    expect(clampQuality('h264', 'software', 18.6)).toBe(19);
  });
});

describe('encoder-aware quality ranges', () => {
  it('starts NVENC ranges at 1 rather than 0', () => {
    expect(getRecommendedCrfRange('av1', 'nvidia').min).toBe(1);
    expect(getRecommendedCrfRange('h264', 'nvidia').min).toBe(1);
  });

  it('keeps 0 available on software encoders', () => {
    expect(getRecommendedCrfRange('h264', 'software').min).toBe(0);
  });

  it('uses the 0-255 qindex scale for AMF AV1', () => {
    expect(getRecommendedCrfRange('av1', 'amd').max).toBe(255);
  });

  it('caps AV1 on QSV at the 1-51 ICQ scale', () => {
    expect(getRecommendedCrfRange('av1', 'intel').max).toBe(51);
  });

  it('defaults to the software range when no encoder is given', () => {
    expect(getRecommendedCrfRange('av1')).toEqual(getRecommendedCrfRange('av1', 'software'));
  });

  it('clamps values into the target encoder range', () => {
    expect(clampQuality('av1', 'nvidia', 0)).toBe(1);
    expect(clampQuality('av1', 'intel', 63)).toBe(51);
    expect(clampQuality('av1', 'amd', 300)).toBe(255);
    expect(clampQuality('h264', 'software', 18)).toBe(18);
  });
});

describe('round-tripping hardware args', () => {
  it('reads back generated NVENC args without falling back to custom', () => {
    const config: FfmpegConfig = { codec: 'av1', encoder: 'nvidia', preset: 'p7', crf: 30 };
    const parsed = parseFfmpegArgs(generateFfmpegArgs(config));
    expect(parsed.codec).toBe('av1');
    expect(parsed.encoder).toBe('nvidia');
    expect(parsed.preset).toBe('p7');
    expect(parsed.crf).toBe(30);
  });

  it('reads back generated AMF args', () => {
    const config: FfmpegConfig = { codec: 'h264', encoder: 'amd', preset: 'quality', crf: 24 };
    const parsed = parseFfmpegArgs(generateFfmpegArgs(config));
    expect(parsed.codec).toBe('h264');
    expect(parsed.encoder).toBe('amd');
    expect(parsed.crf).toBe(24);
  });

  it('reads back generated QSV args', () => {
    const config: FfmpegConfig = { codec: 'h265', encoder: 'intel', preset: 'veryslow', crf: 26 };
    const parsed = parseFfmpegArgs(generateFfmpegArgs(config));
    expect(parsed.encoder).toBe('intel');
    expect(parsed.crf).toBe(26);
  });

  it('migrates a saved -crf on a hardware encoder into that encoder range', () => {
    // What users had stored before the fix
    const parsed = parseFfmpegArgs('-c:v av1_nvenc -preset p7 -crf 0');
    expect(parsed.encoder).toBe('nvidia');
    expect(parsed.crf).toBe(1);
    expect(generateFfmpegArgs(parsed)).toContain('-cq 1');
  });

  it('still treats a real bitrate target as custom', () => {
    const parsed = parseFfmpegArgs('-c:v av1_nvenc -preset p7 -cq 20 -b:v 5M');
    expect(parsed.codec).toBe('custom');
  });
});

describe('colour tags and metadata mapping the user wrote', () => {
  const DEFAULT_ARGS = '-c:v libx264 -preset medium -crf 18 -vf setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709 -map_metadata 1';

  it('treats the default args as standard', () => {
    expect(parseFfmpegArgs(DEFAULT_ARGS).codec).toBe('h264');
    expect(generateFfmpegArgs(parseFfmpegArgs(DEFAULT_ARGS))).toBe(DEFAULT_ARGS);
  });

  it('keeps an HDR -vf instead of rewriting it to bt709', () => {
    const hdr = '-c:v libx265 -preset slow -crf 16 -vf setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc -map_metadata 1';
    const parsed = parseFfmpegArgs(hdr);
    expect(parsed.codec).toBe('custom');
    expect(generateFfmpegArgs(parsed)).toBe(hdr);
  });

  it('keeps any other -vf', () => {
    const scaled = '-c:v libx264 -preset medium -crf 18 -vf scale=1920:-2 -map_metadata 1';
    expect(generateFfmpegArgs(parseFfmpegArgs(scaled))).toBe(scaled);
  });

  it('keeps a different -map_metadata', () => {
    const args = '-c:v libx264 -preset medium -crf 18 -vf setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709 -map_metadata 0';
    expect(parseFfmpegArgs(args).codec).toBe('custom');
    expect(generateFfmpegArgs(parseFfmpegArgs(args))).toBe(args);
  });

  it('does not take a longer -vf that starts like the default for the default', () => {
    const args = '-c:v libx264 -preset medium -crf 18 -vf setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709,scale=1280:-2 -map_metadata 1';
    expect(parseFfmpegArgs(args).codec).toBe('custom');
  });
});
