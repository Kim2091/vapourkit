import { filterFailureHint } from './filterDiagnostics';
import { api3PluginCanBeTheCause, describeApi3PluginError } from './vapoursynthCore';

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

/**
 * A plain sentence for a failure whose cause the output shows for certain
 * (GPU memory, DirectML refusing the model, MIGraphX unable to start), or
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

  // DirectML refusing an operation of the model as the session starts
  // (its custom operator registry answers E_INVALIDARG). A tensor with
  // more than 8 dimensions is one model that does this.
  if (/AbiCustomRegistry\.cpp\(\d+\)/.test(text) && /80070057|parameter is incorrect/i.test(text)) {
    return 'DirectML could not start this model: it refused one of the model\'s operations ("The parameter is incorrect"). '
      + 'The model uses something DirectML can\'t run, for example a tensor with more than 8 dimensions. '
      + 'Another backend, or a model exported differently, may work.';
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
