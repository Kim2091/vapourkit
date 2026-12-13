// electron/stepModels.ts — the model files a run's steps actually load.

interface ModelStep {
  filterType?: string;
  enabled?: boolean;
  modelPath?: string | null;
}

/**
 * The model of every enabled AI model step, in order, each once. The run
 * loads these; the app-wide selected model it is also handed can be an
 * engine the steps no longer use.
 */
export function modelsInSteps(steps: readonly ModelStep[] | undefined): string[] {
  const paths: string[] = [];
  for (const step of steps ?? []) {
    if (step.filterType !== 'aiModel' || step.enabled === false || !step.modelPath) continue;
    if (!paths.includes(step.modelPath)) paths.push(step.modelPath);
  }
  return paths;
}
