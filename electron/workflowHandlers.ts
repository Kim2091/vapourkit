import * as fs from 'fs-extra';
import { logger } from './logger';
import { encodingFrom, resolveEncodingArgs, type EncodingSettings } from './encodingSettings';
import { handleContract } from './ipc/handle';
import { isAuthorizedPath } from './pathSecurity';
import { stripBom } from './textFile';
import { isLocalTrackPath } from './mediaTracks';

/**
 * Drops added tracks a workflow names that FFmpeg must not open: normalizing
 * already left out URLs, protocols and relative paths, and this drops paths
 * that exist but are not regular files (folders, devices, pipes). A missing
 * file is kept, so the render can name it. Logs what was dropped, and
 * returns one plain sentence per dropped track for the person loading it.
 */
async function dropUnusableTrackFiles(encoding: EncodingSettings, rawTracks: unknown): Promise<string[]> {
  const tracks = encoding.externalTracks ?? [];
  const notices: string[] = [];
  const kind = (type: unknown) => (type === 'subtitle' ? 'subtitle' : 'audio');
  // What normalizing left out: a web address or other non-file, named as written.
  if (Array.isArray(rawTracks)) {
    for (const raw of rawTracks) {
      const entry = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      const file = typeof entry.path === 'string' ? entry.path.trim() : '';
      if (!file || isLocalTrackPath(file.replace(/\0/g, ''))) continue;
      notices.push(`The added ${kind(entry.type)} track "${file}" was left out: only files on this computer can be added, and this is a web address or another kind of link. Save the file to this computer and add it in Audio & Subtitles.`);
    }
  }
  const kept = [];
  for (const track of tracks) {
    const stat = await fs.stat(track.path).catch(() => null);
    if (stat && !stat.isFile()) {
      logger.warn(`Workflow: dropped added ${track.type} track ${track.path}: not a regular file`);
      notices.push(`The added ${track.type} track "${track.path}" was left out: it is a folder or device, not a file.`);
    } else kept.push(track);
  }
  const rawCount = Array.isArray(rawTracks) ? rawTracks.length : 0;
  if (rawCount > tracks.length) logger.warn(`Workflow: dropped ${rawCount - tracks.length} added track(s) that are not local files (a URL, protocol or relative path) or repeat an id`);
  if (kept.length !== tracks.length) {
    if (kept.length) encoding.externalTracks = kept;
    else delete encoding.externalTracks;
  }
  return notices;
}

/** A model step's strength as a workflow file keeps it: 0 to below 1, and nothing for full strength or anything else. */
function modelStrength(value: unknown): number | undefined {
  return typeof value === 'number' && value >= 0 && value < 1 ? value : undefined;
}

const MAX_WORKFLOW_BYTES = 4 * 1024 * 1024; // 4 MiB cap on imported .vkworkflow TOML

/**
 * Registers all workflow-related IPC handlers
 */
export function registerWorkflowHandlers() {
  handleContract('exportWorkflow', async ([exported, filePath]) => {
    // The contract checks it is an object with a filter list; the fields are
    // read as the renderer's WorkflowData.
    const workflow: any = exported;
    logger.info(`Exporting workflow to: ${filePath}`);
    try {
      if (!isAuthorizedPath('workflow-write', filePath)) {
        return { success: false, error: 'Refused to export workflow to a path not selected via Save dialog.' };
      }
      const toml = require('@iarna/toml');
      
      // Convert workflow to TOML format
      const tomlData: any = {
        workflow: {
          name: workflow.name,
          version: workflow.version,
          created_at: workflow.createdAt,
          description: workflow.description || '',
        },
        filters: workflow.filters.map((f: any) => ({
          // Carried so step references and side chains still point at the
          // right steps once the import hands out new ids. Never read as an id.
          id: f.id || undefined,
          name: f.name,
          code: f.code,
          description: f.description || '',
          enabled: f.enabled,
          order: f.order,
          filterType: f.filterType || 'custom',
          sourcePath: f.sourcePath || undefined,
          align: f.align || undefined,
          chain: f.chain || undefined,
          modelPath: f.modelPath || undefined,
          modelType: f.modelType || undefined,
          // Per-filter overrides round-trip with the workflow
          backend: f.backend || undefined,
          numStreams: f.numStreams || undefined,
          strength: modelStrength(f.strength),
          parameters: f.parameters || undefined,
          variables: f.variables || undefined,
          editor: f.editor || undefined,
          category: Array.isArray(f.category) && f.category.length === 1
            ? f.category[0]
            : (f.category || undefined),
        })),
      };

      // Add encoding settings if provided
      if (workflow.encodingSettings) {
        const encoding = encodingFrom(workflow.encodingSettings.encoding, workflow.encodingSettings.ffmpegArgs);
        tomlData.encoding_settings = {
          // The resolved arguments, the only encoding field older versions read.
          ffmpeg_args: encoding ? resolveEncodingArgs(encoding) : workflow.encodingSettings.ffmpegArgs,
          processing_format: workflow.encodingSettings.processingFormat,
          output_format: workflow.encodingSettings.outputFormat,
          video_compare_args: workflow.encodingSettings.videoCompareArgs,
          num_streams: workflow.encodingSettings.numStreams,
        };
        if (encoding) {
          tomlData.encoding_settings.encoding_mode = encoding.mode;
          tomlData.encoding_settings.custom_args = encoding.customArgs;
          tomlData.encoding_settings.simple_encoding = { ...encoding.simple };
          if (encoding.audioTracks !== undefined) tomlData.encoding_settings.audio_tracks = encoding.audioTracks;
          if (encoding.subtitleTracks !== undefined) tomlData.encoding_settings.subtitle_tracks = encoding.subtitleTracks;
          if (encoding.audioTrackRules?.length) tomlData.encoding_settings.audio_track_rules = encoding.audioTrackRules;
          if (encoding.subtitleTrackRules?.length) tomlData.encoding_settings.subtitle_track_rules = encoding.subtitleTrackRules;
          if (encoding.externalTracks?.length) tomlData.encoding_settings.external_tracks = encoding.externalTracks;
          if (encoding.audioTrackOrder?.length) tomlData.encoding_settings.audio_track_order = encoding.audioTrackOrder;
          if (encoding.subtitleTrackOrder?.length) tomlData.encoding_settings.subtitle_track_order = encoding.subtitleTrackOrder;
        }
        // Optional: workflows written before it was saved load with the
        // backend the app already has.
        if (workflow.encodingSettings.defaultBackend) {
          tomlData.encoding_settings.default_backend = workflow.encodingSettings.defaultBackend;
        }

        // Add segment if provided
        if (workflow.encodingSettings.segment) {
          tomlData.encoding_settings.segment = {
            enabled: workflow.encodingSettings.segment.enabled,
            start_frame: workflow.encodingSettings.segment.startFrame,
            end_frame: workflow.encodingSettings.segment.endFrame,
          };
        }

        // Add colorimetry if provided
        if (workflow.encodingSettings.colorimetry) {
          tomlData.encoding_settings.colorimetry = workflow.encodingSettings.colorimetry;
        }
      }

      const tomlString = toml.stringify(tomlData);
      await fs.writeFile(filePath, tomlString, 'utf-8');
      
      logger.info('Workflow exported successfully');
      return { success: true };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      logger.error('Error exporting workflow:', errorMsg);
      return { success: false, error: errorMsg };
    }
  });

  handleContract('importWorkflow', async ([filePath]) => {
    logger.info(`Importing workflow from: ${filePath}`);
    try {
      if (!isAuthorizedPath('workflow-read', filePath)) {
        return { success: false, error: 'Refused to import workflow from a path not selected via Open dialog.' };
      }
      const stats = await fs.stat(filePath);
      if (!stats.isFile()) {
        return { success: false, error: 'Selected workflow path is not a file.' };
      }
      if (stats.size > MAX_WORKFLOW_BYTES) {
        return { success: false, error: `Workflow file is too large (${(stats.size / 1024 / 1024).toFixed(1)} MB; max 4 MB).` };
      }
      const toml = require('@iarna/toml');
      
      const content = await fs.readFile(filePath, 'utf-8');
      const data = toml.parse(stripBom(content));
      
      // Validate workflow structure
      if (!data.workflow || !data.filters) {
        throw new Error('Invalid workflow file format');
      }

      const workflow: any = {
        name: data.workflow.name,
        version: data.workflow.version,
        createdAt: data.workflow.created_at,
        description: data.workflow.description,
        filters: Array.isArray(data.filters) ? data.filters.map((f: any) => {
          const normalizedCategory = Array.isArray(f.category) && f.category.length === 1
            ? f.category[0]
            : (f.category || undefined);
          return {
            id: typeof f.id === 'string' ? f.id : undefined,
            name: f.name,
            code: f.code,
            description: f.description || undefined,
            enabled: f.enabled,
            order: f.order,
            filterType: f.filterType || 'custom',
            sourcePath: typeof f.sourcePath === 'string' ? f.sourcePath : undefined,
            align: f.align && typeof f.align === 'object' && Array.isArray(f.align.sections) ? f.align : undefined,
            chain: typeof f.chain === 'string' ? f.chain : undefined,
            modelPath: f.modelPath || undefined,
            modelType: f.modelType || undefined,
            backend: f.backend || undefined,
            numStreams: typeof f.numStreams === 'number' && f.numStreams >= 1 ? f.numStreams : undefined,
            strength: modelStrength(f.strength),
            parameters: f.parameters || undefined,
            variables: f.variables || undefined,
            editor: f.editor || undefined,
            category: normalizedCategory,
          };
        }) : [],
      };

      // Parse encoding settings if present
      if (data.encoding_settings) {
        const stored = data.encoding_settings;
        // Files written before the mode was stored carry only ffmpeg_args.
        const encoding: EncodingSettings | null = encodingFrom(
          typeof stored.encoding_mode === 'string'
            ? {
                mode: stored.encoding_mode,
                simple: stored.simple_encoding,
                customArgs: stored.custom_args,
                audioTracks: stored.audio_tracks,
                subtitleTracks: stored.subtitle_tracks,
                audioTrackRules: stored.audio_track_rules,
                subtitleTrackRules: stored.subtitle_track_rules,
                externalTracks: stored.external_tracks,
                audioTrackOrder: stored.audio_track_order,
                subtitleTrackOrder: stored.subtitle_track_order,
              }
            : undefined,
          stored.ffmpeg_args,
        );
        const droppedTracks = encoding ? await dropUnusableTrackFiles(encoding, stored.external_tracks) : [];
        if (droppedTracks.length > 0) workflow.droppedTracks = droppedTracks;
        workflow.encodingSettings = {
          encoding: encoding ?? undefined,
          ffmpegArgs: encoding ? resolveEncodingArgs(encoding) : data.encoding_settings.ffmpeg_args,
          processingFormat: data.encoding_settings.processing_format,
          outputFormat: data.encoding_settings.output_format,
          videoCompareArgs: data.encoding_settings.video_compare_args,
          numStreams: data.encoding_settings.num_streams,
          // Checked against the known backends where it is applied (useWorkflow).
          defaultBackend: typeof data.encoding_settings.default_backend === 'string'
            ? data.encoding_settings.default_backend
            : undefined,
        };

        // Parse segment if present
        if (data.encoding_settings.segment) {
          workflow.encodingSettings.segment = {
            enabled: data.encoding_settings.segment.enabled,
            startFrame: data.encoding_settings.segment.start_frame,
            endFrame: data.encoding_settings.segment.end_frame,
          };
        }

        // Parse colorimetry if present
        if (data.encoding_settings.colorimetry) {
          workflow.encodingSettings.colorimetry = data.encoding_settings.colorimetry;
        }
      }

      logger.info(`Workflow imported successfully: ${workflow.name}`);
      return { success: true, workflow };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      logger.error('Error importing workflow:', errorMsg);
      return { success: false, error: errorMsg };
    }
  });
}
