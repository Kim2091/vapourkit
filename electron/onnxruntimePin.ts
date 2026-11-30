// electron/onnxruntimePin.ts
//
// onnxruntime is the CPU reference runtime model validation compares engines
// against on NVIDIA. 1.23.2 is the validated pin, but it ships no CPython 3.14
// wheels, and a Linux venv follows the host interpreter, which is already 3.14
// on rolling distributions. Without a fallback every plugin install there
// fails with "No matching distribution found for onnxruntime==1.23.2".
//
// The environment markers let pip pick the release that exists for the venv's
// Python; 1.24.1 is the first with cp314 wheels. Launch reconciliation
// evaluates the same markers (see launchRequirements.ts), so neither spec is
// reported unmet on an interpreter it does not apply to.

export const ONNXRUNTIME_PIP_SPECS: readonly string[] = [
  'onnxruntime==1.23.2; python_version < "3.14"',
  'onnxruntime==1.24.1; python_version >= "3.14"',
];
