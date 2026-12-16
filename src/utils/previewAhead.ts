/**
 * Whether the preview session may be opened in the background, ahead of Play.
 *
 * Only for chains that take no graphics memory: an AI model step, or a
 * custom step that runs a model or a GPU library, would load onto the card
 * before anyone asked to watch it. Those chains open when Play is pressed.
 */
const GPU_CODE = /\b(vk_backend|vsmlrt|vs_mlrt|torch|cuda|trt|vk_migx_model|vk_diffusion|ncnn)\b/i;

export function canOpenAhead(filters: ReadonlyArray<{ enabled: boolean; filterType: string; code?: string }>): boolean {
  return filters.every(filter => !filter.enabled
    || (filter.filterType !== 'aiModel' && !GPU_CODE.test(filter.code ?? '')));
}
