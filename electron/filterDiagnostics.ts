/** Repair guidance derived from real Python/VapourSynth failures, never arbitrary pip commands. */
export function filterFailureHint(output: string): string | null {
  // When VapourSynth reached script evaluation and failed inside Python, inspect
  // only the script failure itself so unrelated plugin autoload warnings emitted
  // at startup (e.g. an optional plugin .so missing) never mask the real cause.
  const evalIndex = output.search(/Script evaluation failed:/i);
  const relevant = evalIndex >= 0 ? output.slice(evalIndex) : output;

  const missing = /No module named ['"]([\w.]+)['"]/i.exec(relevant);
  if (missing && ['vk_model_runtime', 'vk_runtime', 'build_trt_engine'].includes(missing[1])) return `Vapourkit's application runtime module "${missing[1]}" could not be loaded. This is an application-file or Python search-path problem, not a filter plugin dependency. Close Vapourkit and extract a complete current build into a new folder; retain your existing data as a backup. If it persists, report the log and build version. Plugin reinstall will not repair this application module.`;
  if (missing) return `This filter needs the Python module "${missing[1]}". Open Plugins and run Install plugins or Partial reinstall, then validate again. If the module belongs to an external filter, install the author's compatible dependency in Vapourkit's private Python environment; installing it into system Python will not fix this filter.`;
  const plugin = /No (?:attribute|function) with (?:the )?name ['"]?([\w]+)['"]? (?:exists|found)/i.exec(relevant);
  if (plugin) return `VapourSynth cannot find "${plugin[1]}". Open Plugins and try Partial reinstall. For an external native plugin, install the correct Windows/Linux and VapourSynth API build into Settings → VS Plugins, restart Vapourkit, then validate again. A Windows DLL cannot run on Linux.`;
  if (/AviSynth plugin DLL not found/i.test(relevant)) return 'This workflow uses an AviSynth plugin that is not imported on this computer. Open Plugins → AviSynth plugins, import the same 64-bit DLL, then validate again. If you copied the DLL into the folder yourself, click Make templates next to it once.';
  if (/core\.avs\)? is only available on Windows|core\.avs \(avscompat\) is unavailable/i.test(relevant)) return 'This workflow has an AviSynth step, and AviSynth plugins only run on Windows. Disable or remove that step on this system, or render the workflow on Windows.';
  if (/AviSynth \w+ failed in every format tried/i.test(relevant)) return 'The AviSynth plugin refused every pixel format Vapourkit offered it. Check the plugin readme for the formats it takes; some need a specific colour family (YUV only) or mod-4 dimensions. Put a crop or resize step before it, or change Processing format, then validate again.';
  if (/DLL load failed|cannot open shared object|failed to load.*(?:plugin|library)|undefined symbol/i.test(relevant)) return 'A filter dependency could not load. Run Plugins → Partial reinstall. External plugins must match your operating system, architecture and VapourSynth API; check the filter author’s runtime requirements, restart, then validate again.';
  if (/SyntaxError|IndentationError|unexpected keyword argument|has no attribute|NameError/i.test(relevant)) return 'The imported filter code is incompatible or incomplete. Edit the filter and check its variables, indentation and the installed plugin version against the author’s instructions. Validate the workflow again after correcting it; reinstalling unrelated packages will not repair Python code.';
  return null;
}
