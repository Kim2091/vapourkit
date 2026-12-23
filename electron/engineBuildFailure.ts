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

/** What is known about the build that failed, for causes that depend on it. */
export interface EngineBuildContext {
  /** The largest frame it was built for, as people say it: "up to 4K", "720p only". */
  sizePhrase?: string;
}

const PRECISION_NAMES: Record<string, string> = { FLOAT16: 'FP16', BFLOAT16: 'BF16' };

/** What a failed validation says about itself: " at 1920x1088" and the precision, as far as it is there. */
function validationReport(json: string): { size: string; precision?: string } {
  try {
    const report = JSON.parse(json) as { inputShape?: number[]; precision?: string };
    const [, , height, width] = report.inputShape ?? [];
    return { size: height && width ? ` at ${width}x${height}` : '', precision: report.precision };
  } catch {
    return { size: '' };
  }
}

const causes: { test: RegExp; summary: (match: RegExpMatchArray, context: EngineBuildContext) => string }[] = [
  {
    // TensorRT wanted more video memory than the GPU has for some step, and
    // with no other way to run that step the build stopped.
    test: /insufficient memory on requested size of (\d+)[\s\S]*(?:Could not find any implementation|failing node)|cudaErrorMemoryAllocation|CUDA_ERROR_OUT_OF_MEMORY/,
    summary: (match, context) => {
      const bytes = Number(match[1]);
      const needed = Number.isFinite(bytes) && bytes > 0 ? ` (TensorRT asked for about ${Math.round(bytes / 1e9)} GB)` : '';
      const building = context.sizePhrase ? ` building for ${context.sizePhrase}` : ' building this engine';
      return `Your GPU ran out of video memory${building}${needed}. Try Up to 1080p, or a smaller custom size.`;
    },
  },
  {
    // build_trt_engine.py: an FP16 or BF16 export builds only at its own precision.
    test: /--(fp16|bf16) was requested, but the ONNX is already typed as ([A-Z0-9, ]+?)\./,
    summary: match => {
      const types = match[2].split(/,\s*/).map(type => PRECISION_NAMES[type] ?? type);
      return `This model was exported at ${types.join(' and ')}, so it can only be built at ${types.join(' or ')}, not ${match[1].toUpperCase()}.`;
    },
  },
  {
    test: /This export already contains low-precision tensors/,
    summary: () => 'This model was exported at FP16 or BF16, so it can\'t be built at FP32. Build it at the precision it was exported at.',
  },
  {
    // TensorRT's tensors have at most 8 dimensions (Dims::MAX_DIMS).
    test: /must have num dims <= Dims::MAX_DIMS\. Num dims: (\d+)/,
    summary: match => `This model uses a tensor with ${match[1]} dimensions, and TensorRT can only run tensors with up to 8, `
      + 'so it can\'t build an engine for it. The model would have to be exported with every tensor at 8 dimensions or fewer.',
  },
  {
    // vk_model_runtime.py: right at the smallest size, wrong at a larger one.
    test: /Engine validation failed \(larger-picture-mismatch\): (\{.*\})/,
    summary: match => {
      const { size, precision } = validationReport(match[1]);
      return `The finished engine gave a wrong picture${size}, although it was right at a small size, so it was not used. `
        + `Build the model's FP32 file at ${precision === 'bf16' ? 'FP32' : 'BF16 or FP32'} instead.`;
    },
  },
  {
    // The engine ran, but its picture had no usable values (NaN or infinite).
    test: /Engine validation failed \(nonfinite-output\): (\{.*\})/,
    summary: match => `The finished engine gave no usable picture in its test run${validationReport(match[1]).size}, so it was not used. Try another precision.`,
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
export function describeEngineBuildFailure(output: string, hint: string | null = null, context: EngineBuildContext = {}): EngineBuildFailure {
  const details = output.trim();
  let summary = 'The TensorRT engine build failed.';
  for (const cause of causes) {
    const match = details.match(cause.test);
    if (match) {
      summary = cause.summary(match, context);
      break;
    }
  }
  if (hint) summary = `${hint} ${summary === 'The TensorRT engine build failed.' ? '' : summary}`.trim();
  if (details.includes(KEPT_ENGINE)) summary += ' The engine you already had was kept.';
  return { summary, details };
}
