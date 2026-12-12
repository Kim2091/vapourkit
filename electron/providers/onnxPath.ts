// electron/providers/onnxPath.ts
//
// Shared by the backends that load ONNX directly (DirectML, NCNN, MIGraphX):
// a filter saved while TensorRT was selected stores an .engine path, and these
// backends need the ONNX it was built from.

import * as fs from 'fs-extra';
import * as path from 'path';
import { logger } from '../logger';
import { onnxStemCandidates } from '../engineCatalog';

/**
 * Maps a model path to the ONNX file to load.
 *
 * An engine's build record names its source. Engines without one pair by
 * name (engineCatalog.ts onnxStemCandidates): the same base name as the ONNX
 * (model_fp16.engine), the build precision added (model_fp16.engine from
 * model.onnx), or the precision and size added (model_fp16_1080p.engine).
 * The first candidate that exists on disk wins.
 */
export function resolveOnnxPath(modelPath: string): string {
  if (!/\.engine$/i.test(modelPath)) {
    return modelPath;
  }

  try {
    const manifest = fs.readJsonSync(modelPath + '.json');
    if (manifest.schema === 1 && typeof manifest.sourceRelative === 'string') {
      const source = path.resolve(path.dirname(modelPath), manifest.sourceRelative);
      if (fs.existsSync(source)) return source;
    }
  } catch { /* Legacy engines use filename pairing. */ }
  // String slicing, not path.join: a Windows path stays one on any host.
  const dir = modelPath.slice(0, Math.max(modelPath.lastIndexOf('/'), modelPath.lastIndexOf('\\')) + 1);
  const candidates = onnxStemCandidates(modelPath.slice(dir.length).replace(/\.engine$/i, ''))
    .map(stem => `${dir}${stem}.onnx`);

  for (const candidate of candidates) {
    if (candidate !== modelPath && fs.existsSync(candidate)) {
      return candidate;
    }
  }

  logger.warn(`No ONNX counterpart found on disk for ${modelPath}; using ${candidates[0]}`);
  return candidates[0];
}
