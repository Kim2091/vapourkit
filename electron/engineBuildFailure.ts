// electron/engineBuildFailure.ts — a failed engine build, in a sentence.
//
// A failed build used to reach the import dialog as the builder's whole
// output in one red paragraph. The dialog now leads with one plain sentence
// about the cause where the output shows one it knows, and keeps the output
// itself behind "Details". Only causes the output names outright are put in
// words; anything else says the build failed and leaves the reading to the
// details.

export interface EngineBuildFailure {
  /** One or two plain sentences for the dialog. */
  summary: string;
  /** The builder's output, for "Details" and bug reports. */
  details: string;
}

/** A failed build, carrying the builder's output apart from its summary. */
export class EngineBuildError extends Error {
  readonly details: string;
  constructor(failure: EngineBuildFailure) {
    super(failure.summary);
    this.name = 'EngineBuildError';
    this.details = failure.details;
  }
}

/** What the builder prints when no engine was there before, or when one was and it was kept. */
const KEPT_ENGINE = 'the engine that was already there was kept';

const causes: { test: RegExp; summary: (match: RegExpMatchArray) => string }[] = [
  {
    // TensorRT's tensors have at most 8 dimensions (Dims::MAX_DIMS).
    test: /must have num dims <= Dims::MAX_DIMS\. Num dims: (\d+)/,
    summary: match => `This model uses a tensor with ${match[1]} dimensions, and TensorRT can only run tensors with up to 8, `
      + 'so it can\'t build an engine for it. The model would have to be exported with every tensor at 8 dimensions or fewer.',
  },
  {
    test: /Failed to import initializer: (\S+)/,
    summary: match => `TensorRT could not read this ONNX file: it failed to load the weights "${match[1]}", so no engine was built.`,
  },
  {
    test: /ONNX parse error|Failed to parse (?:the )?ONNX|could not parse the generated mixed-precision ONNX/i,
    summary: () => 'TensorRT could not read this ONNX file, so no engine was built. Details shows the part of the model it stopped at.',
  },
];

/**
 * The plain sentence for a failed build's output. `hint` (the BF16 advice)
 * goes first when there is one. Whether an earlier engine was kept is said
 * only when the builder says it was.
 */
export function describeEngineBuildFailure(output: string, hint: string | null = null): EngineBuildFailure {
  const details = output.trim();
  let summary = 'The TensorRT engine build failed.';
  for (const cause of causes) {
    const match = details.match(cause.test);
    if (match) {
      summary = cause.summary(match);
      break;
    }
  }
  if (hint) summary = `${hint} ${summary === 'The TensorRT engine build failed.' ? '' : summary}`.trim();
  if (details.includes(KEPT_ENGINE)) summary += ' The engine you already had was kept.';
  return { summary, details };
}
