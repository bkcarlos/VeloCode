import type { ModelOption } from './types.js';

/** The maximum is an opt-in client budget, not a server capability override. */
export function contextWindowOptions(model?: ModelOption) {
  const standard = model?.contextWindow;
  const maximum = model?.maxContextWindow;
  if (!standard || !Number.isSafeInteger(standard) || standard <= 0 ||
      !maximum || !Number.isSafeInteger(maximum) || maximum <= standard) return undefined;
  return { standard, maximum, mode: model.contextWindowMode === 'maximum' ? 'maximum' : 'standard' } as const;
}
