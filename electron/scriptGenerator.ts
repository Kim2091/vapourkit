// electron/scriptGenerator.ts
//
// Writes a VapourSynth script for a workflow to a temporary file: keeps the
// shared runtime in data/config current, reads the template, and has
// ScriptRenderer (scriptRenderer.ts) build the text with this install's
// paths, model settings and GPU choice.

import * as path from 'path';
import * as fs from 'fs-extra';
import * as os from 'os';
import { PATHS } from './constants';
import { getSystemRoot } from './trtexecShim';
import { gpuEnvironmentEntries, gpuScriptTarget } from './gpuSelection';
import { app } from 'electron';
import { fixAsarPath } from './utils';
import { configManager } from './configManager';
import { logger } from './logger';
import { timecodesPathFor } from './sourceTiming';
import { timelineEdlPathFor } from './timelinePlan';
import { RUNTIME_FILES, ScriptRenderer, type ScriptConfig } from './scriptRenderer';
import { HOST } from './platform/host';
import { parseModelDescriptor } from './modelContract';

export type { Filter, ModelType, RenderDeps, ScriptConfig, SegmentSelection } from './scriptRenderer';
export { ScriptRenderer } from './scriptRenderer';

export class VapourSynthScriptGenerator {
  /**
   * The target runtime platform. Production callers use the host platform;
   * accepting it here makes the platform policy testable without mutating
   * Node's read-only platform property.
   */
  constructor(private readonly platform: NodeJS.Platform = HOST) {}

  private getTemplatePath(): string {
    const templateName = 'vapoursynth_template.vpy';
    const templatePath = path.join(PATHS.CONFIG, templateName);
    return templatePath;
  }

  /**
   * Makes data/config/vk_runtime.py and the vk_gpus.py it imports match the
   * bundled copies in include/. Checked on every generation so an edit reaches
   * a development run at once; each copy is written beside its target and
   * renamed over it, so a script starting meanwhile never reads half a file.
   */
  private async syncRuntime(): Promise<void> {
    const helper = 'vk_model_runtime.py';
    const helperSource = path.join(fixAsarPath(app.getAppPath()), 'include', helper);
    if (await fs.pathExists(helperSource)) {
      await fs.ensureDir(PATHS.CONFIG);
      const content = await fs.readFile(helperSource);
      const target = path.join(PATHS.CONFIG, helper);
      const current = await fs.readFile(target).catch(() => null);
      if (!current?.equals(content)) {
        const staged = `${target}.${process.pid}-${Math.random().toString(36).slice(2)}.tmp`;
        try {
          await fs.writeFile(staged, content);
          await fs.rename(staged, target);
        } finally { await fs.remove(staged); }
      }
    }
    for (const file of RUNTIME_FILES) {
      const target = path.join(PATHS.CONFIG, file);
      const bundled = path.join(fixAsarPath(app.getAppPath()), 'include', file);
      if (await fs.pathExists(bundled)) {
        const source = await fs.readFile(bundled, 'utf-8');
        const current = await fs.readFile(target, 'utf-8').catch(() => null);
        if (current === source) continue;
        await fs.ensureDir(PATHS.CONFIG);
        const staged = `${target}.${process.pid}-${Math.random().toString(36).substring(2, 9)}.tmp`;
        await fs.writeFile(staged, source, 'utf-8');
        await fs.move(staged, target, { overwrite: true });
        logger.info(`Updated ${file} from bundled source`);
      } else if (!await fs.pathExists(target)) {
        throw new Error(`${file} is missing from ${PATHS.CONFIG}. Reinstall Vapourkit to restore it.`);
      }
    }
  }

  async generateScript(config: ScriptConfig): Promise<string> {
    const startedAt = Date.now();
    await this.syncRuntime();
    const template = await fs.readFile(this.getTemplatePath(), 'utf-8');

    // Use timestamp + random string for unique script path to avoid collisions in batch processing
    const timestamp = Date.now();
    const randomId = Math.random().toString(36).substring(2, 9);
    const tempScriptPath = path.join(os.tmpdir(), `VSR_upscale_${timestamp}_${randomId}.vpy`);

    const renderer = new ScriptRenderer({
      platform: this.platform,
      paths: PATHS,
      model: modelPath => ({
        fp32: configManager.isModelFp32(modelPath),
        type: configManager.getModelType(modelPath),
        temporalFrames: configManager.getTemporalFrames(modelPath),
      }),
      gpuTarget: gpuScriptTarget(),
      gpuEnv: gpuEnvironmentEntries(),
      systemRoot: getSystemRoot(),
      spatialMultiple: onnxFile => {
        try {
          return parseModelDescriptor(fs.readFileSync(`${onnxFile}.contract.json`, 'utf8')).spatialMultiple ?? 1;
        } catch {
          return 1;
        }
      },
    });
    await fs.writeFile(tempScriptPath, renderer.render(template, config, tempScriptPath), 'utf-8');

    logger.info(`Generated script: ${tempScriptPath} (${Date.now() - startedAt} ms)`);
    return tempScriptPath;
  }

  async cleanupScript(scriptPath: string): Promise<void> {
    try {
      await fs.remove(scriptPath);
      await fs.remove(timecodesPathFor(scriptPath));
      await fs.remove(timelineEdlPathFor(scriptPath));
      // A timeline run's cut subtitle tracks (timelineTracks.ts), its filter
      // graph (filterScript.ts) and a burned-in track (subtitleBurnIn.ts),
      // beside the script.
      const dir = path.dirname(scriptPath);
      const prefixes = ['.sub', '.graph', '.burn.'].map(suffix => `${path.basename(scriptPath)}${suffix}`);
      for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
        if (prefixes.some(prefix => name.startsWith(prefix))) await fs.remove(path.join(dir, name));
      }
    } catch (error) {
      logger.error('Error cleaning up script:', error);
    }
  }
}
