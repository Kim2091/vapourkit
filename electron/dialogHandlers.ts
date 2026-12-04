import { dialog, shell } from 'electron';
import { handleContract } from './ipc/handle';
import * as path from 'path';
import * as fs from 'fs-extra';
import { logger } from './logger';
import { authorizePath } from './pathSecurity';
import { PATHS } from './constants';
import { handleDialogResult } from './ipcUtilities';
import { configManager } from './configManager';
import { probeExternalTrackFile } from './videoUtils';

const AUDIO_EXTENSIONS = ['mka', 'flac', 'aac', 'm4a', 'opus', 'ac3', 'eac3', 'wav', 'mp3', 'ogg', 'oga', 'dts', 'thd', 'wma'];
const SUBTITLE_EXTENSIONS = ['srt', 'ass', 'ssa', 'sup', 'vtt', 'sub', 'idx', 'mks'];

/**
 * Registers all dialog-related IPC handlers
 */
export function registerDialogHandlers() {
  // File selection dialogs
  handleContract('selectVideoFile', async () => {
    logger.info('Opening video file selection dialog');
    const result = await dialog.showOpenDialog({
      properties: ['openFile', 'multiSelections'],
      filters: [
        // BestSource (bs.VideoSource) opens anything FFmpeg can demux; this list only
        // decides what the picker shows. MTS/M2TS/TS are camcorder/Blu-ray transport streams (#9).
        { name: 'Videos', extensions: ['mp4', 'avi', 'mkv', 'mov', 'webm', 'flv', 'wmv', 'm4v', 'mts', 'm2ts', 'ts', 'mpg', 'mpeg', 'vob'] },
        { name: 'All Files', extensions: ['*'] }
      ]
    });

    // Return array of file paths for multi-selection support
    if (result.canceled || result.filePaths.length === 0) {
      logger.info('Video file selection canceled');
      return null;
    }
    
    logger.info(`Selected ${result.filePaths.length} video file(s)`);
    return result.filePaths;
  });

  // One file: a step's colour reference, not a batch to queue.
  handleContract('selectReferenceVideo', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Choose the reference video',
      properties: ['openFile'],
      filters: [
        { name: 'Videos', extensions: ['mp4', 'avi', 'mkv', 'mov', 'webm', 'flv', 'wmv', 'm4v', 'mts', 'm2ts', 'ts', 'mpg', 'mpeg', 'vob'] },
        { name: 'All Files', extensions: ['*'] }
      ]
    });

    return handleDialogResult<string>(result, 'Reference video selection');
  });

  handleContract('selectOnnxFile', async () => {
    logger.info('Opening ONNX file selection dialog');
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [
        { name: 'ONNX Models', extensions: ['onnx'] }
      ]
    });

    return handleDialogResult<string>(result, 'ONNX file selection');
  });

  handleContract('selectTemplateFile', async () => {
    logger.info('Opening template file selection dialog');
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [
        { name: 'VapourSynth Templates', extensions: ['vkfilter'] }
      ]
    });

    return handleDialogResult<string>(result, 'Template file selection');
  });

  handleContract('selectExternalTrack', async ([options]) => {
    const kind = options?.kind === 'audio' || options?.kind === 'subtitle' ? options.kind : 'any';
    logger.info(`Opening external ${kind} track selection dialog`);
    const audioFilter = { name: 'Audio Tracks', extensions: AUDIO_EXTENSIONS };
    const subtitleFilter = { name: 'Subtitle Tracks', extensions: SUBTITLE_EXTENSIONS };
    const filters = kind === 'audio'
      ? [audioFilter, subtitleFilter, { name: 'All Files', extensions: ['*'] }]
      : kind === 'subtitle'
        ? [subtitleFilter, audioFilter, { name: 'All Files', extensions: ['*'] }]
        : [
            { name: 'Audio & Subtitles', extensions: [...AUDIO_EXTENSIONS, ...SUBTITLE_EXTENSIONS] },
            audioFilter,
            subtitleFilter,
            { name: 'All Files', extensions: ['*'] },
          ];

    const result = await dialog.showOpenDialog({
      title: kind === 'audio' ? 'Add external audio track' : kind === 'subtitle' ? 'Add external subtitle track' : 'Add external track',
      properties: ['openFile'],
      filters,
    });
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }

    const filePath = result.filePaths[0];
    const ext = path.extname(filePath).slice(1).toLowerCase();
    const probedTrack = await probeExternalTrackFile(filePath);
    const inferredType: 'audio' | 'subtitle' =
      probedTrack?.type === 'audio' || probedTrack?.type === 'subtitle'
        ? probedTrack.type
        : SUBTITLE_EXTENSIONS.includes(ext)
          ? 'subtitle'
          : AUDIO_EXTENSIONS.includes(ext)
            ? 'audio'
            : kind === 'subtitle'
              ? 'subtitle'
              : 'audio';

    const probed = probedTrack
      ? {
          codec: probedTrack.codec,
          ...(probedTrack.channels !== undefined ? { channels: probedTrack.channels } : {}),
          ...(probedTrack.channelLayout ? { channelLayout: probedTrack.channelLayout } : {}),
          ...(probedTrack.sampleRate !== undefined ? { sampleRate: probedTrack.sampleRate } : {}),
          ...(probedTrack.bitrateKbps !== undefined ? { bitrateKbps: probedTrack.bitrateKbps } : {}),
          ...(probedTrack.language ? { language: probedTrack.language } : {}),
          ...(probedTrack.title ? { title: probedTrack.title } : {}),
        }
      : undefined;

    return {
      path: filePath,
      type: inferredType,
      ...(probed ? { probed } : {}),
    };
  });

  handleContract('selectOutputFile', async ([defaultName]) => {
    logger.info(`Opening output file selection dialog with default: ${defaultName}`);
    
    const ext = path.extname(defaultName).slice(1) || 'mp4';
    
    // Get the default output folder from config
    const defaultOutputFolder = configManager.getDefaultOutputFolder();
    
    // If a default folder is set, use it as the directory for the defaultPath
    let defaultPath = defaultName;
    if (defaultOutputFolder) {
      const basename = path.basename(defaultName);
      defaultPath = path.join(defaultOutputFolder, basename);
      logger.info(`Using default output folder: ${defaultOutputFolder}`);
    }
    
    const result = await dialog.showSaveDialog({
      defaultPath,
      filters: [
        { name: 'Video Files', extensions: [ext] },
        { name: 'All Videos', extensions: ['mp4', 'mkv', 'avi', 'mov', 'webm'] }
      ]
    });

    return handleDialogResult<string>(result, 'Output file selection');
  });

  handleContract('selectWorkflowFile', async ([mode]) => {
    logger.info(`Selecting workflow file (mode: ${mode})`);
    try {
      if (mode === 'open') {
        const result = await dialog.showOpenDialog({
          properties: ['openFile'],
          filters: [
            { name: 'Vapourkit Workflow', extensions: ['vkworkflow'] },
            { name: 'All Files', extensions: ['*'] }
          ]
        });
        const chosen = result.canceled ? null : result.filePaths[0];
        if (chosen) authorizePath('workflow-read', chosen);
        return chosen;
      } else {
        const result = await dialog.showSaveDialog({
          filters: [
            { name: 'Vapourkit Workflow', extensions: ['vkworkflow'] },
            { name: 'All Files', extensions: ['*'] }
          ],
          defaultPath: 'My Workflow.vkworkflow'
        });
        const chosen = result.canceled ? null : result.filePath ?? null;
        if (chosen) {
          authorizePath('workflow-write', chosen);
          authorizePath('workflow-read', chosen);
        }
        return chosen;
      }
    } catch (error) {
      logger.error('Error selecting workflow file:', error);
      return null;
    }
  });

  handleContract('selectFolder', async () => {
    logger.info('Opening folder selection dialog');
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory']
    });

    if (result.canceled || result.filePaths.length === 0) {
      logger.info('Folder selection canceled');
      return null;
    }

    logger.info(`Selected folder: ${result.filePaths[0]}`);
    return result.filePaths[0];
  });

  // Folder opening handlers
  handleContract('openOutputFolder', async ([filePath]) => {
    logger.info(`Opening output folder for: ${filePath}`);
    try {
      if (!fs.existsSync(filePath)) {
        throw new Error(`File does not exist: ${filePath}`);
      }
      const folderPath = path.dirname(filePath);
      await shell.openPath(folderPath);
      logger.info(`Opened folder: ${folderPath}`);
    } catch (error) {
      logger.error('Error opening output folder:', error);
      throw error;
    }
  });

  handleContract('openLogsFolder', async () => {
    logger.info('Opening logs folder');
    try {
      const logsDir = logger.getLogsDir();
      await fs.ensureDir(logsDir);
      shell.openPath(logsDir);
      return { success: true };
    } catch (error) {
      logger.error('Error opening logs folder:', error);
      throw error;
    }
  });

  handleContract('openConfigFolder', async () => {
    logger.info('Opening config folder');
    try {
      await fs.ensureDir(PATHS.CONFIG);
      shell.openPath(PATHS.CONFIG);
      return { success: true };
    } catch (error) {
      logger.error('Error opening config folder:', error);
      throw error;
    }
  });

  handleContract('openVSPluginsFolder', async () => {
    logger.info('Opening VapourSynth plugins folder');
    try {
      await fs.ensureDir(PATHS.PLUGINS);
      shell.openPath(PATHS.PLUGINS);
      return { success: true };
    } catch (error) {
      logger.error('Error opening VS plugins folder:', error);
      throw error;
    }
  });

  handleContract('openVSScriptsFolder', async () => {
    logger.info('Opening VapourSynth scripts folder');
    try {
      await fs.ensureDir(PATHS.SCRIPTS);
      shell.openPath(PATHS.SCRIPTS);
      return { success: true };
    } catch (error) {
      logger.error('Error opening VS scripts folder:', error);
      throw error;
    }
  });

  // The contract lets through http(s) addresses only.
  handleContract('openExternal', async ([url]) => {
    logger.info(`Opening external URL: ${url}`);
    await shell.openExternal(url);
    return { success: true };
  });
}
