import { filterFailureHint } from './filterDiagnostics';
import { api3PluginCanBeTheCause, describeApi3PluginError } from './vapoursynthCore';
import { stripEngineSuffix } from './engineCatalog';

// VapourSynth emits one of these non-fatal notices for every legacy API3
// plugin it autoloads. They are kept in the full vspipe log, but must not
// obscure a script traceback in a user-facing validation error.
const API3_PLUGIN_DEPRECATION_WARNING =
  /^Warning:\s+Plugin\s+.+?\s+is using API3 which is deprecated and will be removed shortly\.\s*$/i;

// R80 and later refuse API3 plugins outright, one line per plugin. The lines
// are replaced by a single explanation, since the traceback they lead to
// ("No attribute with the name ort exists") names the wrong cause.
const API3_PLUGIN_UNSUPPORTED_LINE =
  /^(Warning|Critical):\s+Plugin\s+.+?\s+uses API 3, which is no longer supported\.\s*$/i;

/**
 * Console output as text: ONNX Runtime writes UTF-16 on Windows, which
 * arrives with a NUL after every character (and reads "[ 0 ; 9 3 m 2 0 2 6"
 * in a log), and colours its warnings with ANSI escapes. Both go.
 */
export function cleanConsoleText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\0/g, '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

const GPU_OUT_OF_MEMORY = new RegExp([
  '8007000E', 'E_OUTOFMEMORY', 'out of memory', 'CUDA_ERROR_OUT_OF_MEMORY',
  'cudaErrorMemoryAllocation', 'hipErrorOutOfMemory', 'std::bad_alloc',
  'failed to allocate',
].join('|'), 'i');

// The sentence include/vk_model_runtime.py load_model raises when vs-mlrt
// could not deserialize an engine; it names the engine file.
const ENGINE_LOAD_MARKER = /TensorRT could not load the engine (.+?\.engine)\./i;

// What TensorRT and vs-mlrt print for an engine they can't load: one built
// by another TensorRT version or for another GPU, or a damaged file.
const ENGINE_LOAD_FAILED = new RegExp([
  'engine deserialization failed',
  'deserializeCudaEngine',
  'engine plan file is not compatible with this version of TensorRT',
  'engine plan file is generated on an incompatible device',
  'Version tag does not match',
  'kSERIALIZATION_VERSION',
  'Serialization assertion .* failed',
].join('|'), 'i');

/**
 * A TensorRT engine that would not load, with its file when the output names
 * it (vk_model_runtime.py's sentence), or null when nothing failed to load.
 */
export function engineLoadFailure(output: string): { enginePath: string | null } | null {
  const text = cleanConsoleText(output);
  const marked = ENGINE_LOAD_MARKER.exec(text);
  if (marked) return { enginePath: marked[1].trim() };
  return ENGINE_LOAD_FAILED.test(text) ? { enginePath: null } : null;
}

/** The model an engine file is for: `C:/m/4x-Foo_fp16_1080p.engine` is `4x-Foo`. */
function engineModelName(enginePath: string): string {
  const file = enginePath.slice(Math.max(enginePath.lastIndexOf('/'), enginePath.lastIndexOf('\\')) + 1);
  return stripEngineSuffix(file.replace(/\.engine$/i, ''));
}

/** The plain sentence for an engine that would not load. */
export function describeEngineLoadFailure(enginePath: string | null): string {
  const what = enginePath ? `The TensorRT engine for ${engineModelName(enginePath)}` : 'A TensorRT engine of this workflow';
  return `${what} could not be loaded. It was most likely built for another TensorRT version, graphics card or driver. `
    + (enginePath ? 'Rebuild it with Rebuild engine at the top of the window.' : 'Rebuild the engines this workflow uses in the model picker.');
}

type EngineLoadFailureListener = (enginePath: string) => void;
let engineLoadFailureListener: EngineLoadFailureListener | null = null;

/** Who hears of an engine that would not load (modelHandlers.ts marks it for a rebuild). */
export function setEngineLoadFailureListener(listener: EngineLoadFailureListener | null): void {
  engineLoadFailureListener = listener;
}

/** Tells the listener about an engine the output says would not load. */
export function reportEngineLoadFailure(output: string): void {
  const failure = engineLoadFailure(output);
  if (!failure?.enginePath || !engineLoadFailureListener) return;
  try { engineLoadFailureListener(failure.enginePath); } catch { /* Only the rebuild offer depends on it. */ }
}

/**
 * A plain sentence for a failure whose cause the output shows for certain
 * (GPU memory, a TensorRT engine that won't load, DirectML refusing the
 * model, MIGraphX unable to start), or
 * null. Every path that shows a script's failure uses it: the render, the
 * Measure run, Validate and the vs-view preview.
 */
export function knownFailureCause(output: string): string | null {
  const text = cleanConsoleText(output);
  // The hex code is never localised, unlike the text around it.
  if (GPU_OUT_OF_MEMORY.test(text)) {
    return 'The GPU ran out of video memory running this model. Try a lower number of streams, '
      + 'an FP16 model, a smaller input resolution, or the Tile step before the model, '
      + 'and close other programs that use the GPU.';
  }

  // An engine built for another TensorRT, GPU or driver, or a damaged one.
  const engine = engineLoadFailure(text);
  if (engine) return describeEngineLoadFailure(engine.enginePath);

  // DirectML refusing an operation of the model as the session starts
  // (its custom operator registry answers E_INVALIDARG). A tensor with
  // more than 8 dimensions is one model that does this.
  if (/AbiCustomRegistry\.cpp\(\d+\)/.test(text) && /80070057|parameter is incorrect/i.test(text)) {
    return 'DirectML could not start this model: it refused one of the model\'s operations ("The parameter is incorrect"). '
      + 'The model uses something DirectML can\'t run, for example a tensor with more than 8 dimensions. '
      + 'Another backend, or a model exported differently, may work.';
  }

  // A model that works on blocks of pixels (FDAT's 8x8 windows on a
  // half-size map, so multiples of 16) given a size it can't divide: the
  // reshape that cuts the blocks fails. TensorRT then only says it could not
  // size its buffers; ONNX Runtime (DirectML, CPU) names the reshape.
  if (/failed to get internal activation buffer size/i.test(text)
    || /reshaping failed|reshape would change volume/i.test(text)
    || /cannot be reshaped to the requested shape/i.test(text)) {
    return 'The model could not run at this frame size. It works on blocks of pixels, so the width and height must be '
      + 'multiples of a fixed number (often 8, 16 or 64), and this size is not. Add a Resize or Crop step before the model '
      + 'to a size that is, for example 1920x1072 or 1920x1088 instead of 1920x1080.';
  }

  // vsmigx loads the HIP runtime lazily, on the first MIGraphX call. When
  // the GPU or driver can't run it, the load failure kills vspipe outright
  // (no Python exception), leaving only this line to go on.
  if (/vsmigx: failed to preload .*amdhip64/i.test(text)) {
    return 'MIGraphX could not start the AMD HIP runtime. This GPU or driver is not supported by MIGraphX ' +
      '(it needs an RX 6800 / RDNA3 or newer GPU and a current AMD driver). Switch the inference backend to DirectML or NCNN.';
  }
  return null;
}

/**
 * Removes the per-plugin API3 notices VapourSynth prints at autoload, leaving
 * every other line. Every path that turns vspipe output into a message uses
 * it: on an install with a dozen API3 plugins they are all a failed run
 * prints, and they pushed the real error out of view.
 */
export function stripPluginLoadWarnings(output: string): string {
  return output
    .split(/\r?\n/)
    .filter(line => !API3_PLUGIN_DEPRECATION_WARNING.test(line) && !API3_PLUGIN_UNSUPPORTED_LINE.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Removes known non-fatal VapourSynth plugin startup warnings from an error
 * presented to the user. All other warnings, output, and tracebacks remain.
 * A missing namespace with refused API 3 plugins gets their explanation first.
 */
export function formatVapourSynthValidationError(output: string): string {
  output = cleanConsoleText(output);
  reportEngineLoadFailure(output);
  const filtered = stripPluginLoadWarnings(output);

  const cause = knownFailureCause(output);
  if (cause) return filtered ? `${cause}\n\n${filtered}` : cause;
  if (api3PluginCanBeTheCause(output)) {
    const explanation = describeApi3PluginError(output);
    return filtered ? `${explanation}\n\n${filtered}` : explanation;
  }
  const hint = filterFailureHint(filtered);
  if (hint) return `${hint}\n\n${filtered}`;
  return filtered || 'VapourSynth failed before producing output. Check the log for details.';
}
