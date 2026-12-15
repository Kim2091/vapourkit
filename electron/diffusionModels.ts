// electron/diffusionModels.ts
//
// Diffusion models: a folder with a `<name>.vkmodel` manifest and safetensors
// weights, run by include/vk_diffusion.py. A model step points at the
// manifest. Pure module: the renderer process reads the settings from here.

export const DIFFUSION_EXTENSION = '.vkmodel';
/** Where they live under the models folder, each in a folder of its own. */
export const DIFFUSION_FOLDER = 'diffusion';

export const isDiffusionModel = (modelPath: string | null | undefined): boolean => !!modelPath && /\.vkmodel$/i.test(modelPath);

/** Why a diffusion model can't be used with this GPU vendor, or null. */
export function diffusionUnavailable(vendor: string | null | undefined): string | null {
  return vendor === 'nvidia' ? null : 'Needs an NVIDIA GPU';
}

interface DiffusionSetting {
  type: 'number' | 'string';
  default: number | string;
  label: string;
  description: string;
  options?: Array<{ value: number | string; label: string }>;
}

/** What a diffusion step's card offers. The values are kept in the step's `parameters`. */
export const DIFFUSION_SETTINGS: Record<'scale' | 'seed' | 'color_match', DiffusionSetting> = {
  scale: {
    type: 'number', default: 2, label: 'Output size',
    description: 'How much larger the video becomes. The time per frame grows with the output size.',
    options: [
      { value: 1, label: 'Same size (restore only)' },
      { value: 2, label: '2x' },
      { value: 3, label: '3x' },
      { value: 4, label: '4x' },
    ],
  },
  color_match: {
    type: 'string', default: 'detail', label: 'Colors',
    description: 'Keep the colors of the source and take only the detail from the model, or use the model\'s own colors.',
    options: [{ value: 'detail', label: 'Keep the source\'s' }, { value: 'off', label: 'Use the model\'s' }],
  },
  seed: {
    type: 'number', default: 42, label: 'Detail variation',
    description: 'A whole number. Another number gives slightly different invented detail. Every frame uses the same one, which keeps still areas still.',
  },
};

/** The values a step runs with: its own where they are valid, else the defaults. */
export function diffusionValues(parameters: Record<string, unknown> | undefined): { scale: number; seed: number; color_match: string } {
  const pick = <T extends number | string>(key: 'scale' | 'color_match'): T => {
    const setting = DIFFUSION_SETTINGS[key];
    return (setting.options!.some(option => option.value === parameters?.[key]) ? parameters![key] : setting.default) as T;
  };
  const seed = parameters?.seed;
  return {
    scale: pick<number>('scale'),
    color_match: pick<string>('color_match'),
    seed: typeof seed === 'number' && Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff ? seed : DIFFUSION_SETTINGS.seed.default as number,
  };
}
