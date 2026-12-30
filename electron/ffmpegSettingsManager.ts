// electron/ffmpegSettingsManager.ts
import { logger } from './logger';
import { ffmpegArgsFor } from './ffmpegConfig';
import { HOST } from './platform/host';
import type { ConfigManager } from './configManager';
import { DEFAULT_FFMPEG_ARGS } from './configManager';
import { splitArgs, type EncodingMode, type SimpleEncoding } from './encodingSettings';
import type { AudioTrackRule, ExternalTrack, SubtitleTrackRule } from './mediaTracks';

export interface FFmpegConfig {
  /** Video encoding arguments (e.g., codec, preset, quality) */
  videoArgs?: string[];
  /** Whether to preserve display aspect ratio from input */
  preserveAspectRatio?: boolean;
  /** Whether to copy metadata from input */
  copyMetadata?: boolean;
  /** Additional output flags (e.g., faststart for MP4) */
  movflags?: string[];
  audioTracks?: number[];
  subtitleTracks?: number[];
  fastStart?: boolean;
  encodingMode?: EncodingMode;
  simpleAudioDefaults?: Pick<SimpleEncoding, 'audioCodec' | 'audioBitrateKbps' | 'audioChannels'>;
  audioTrackRules?: AudioTrackRule[];
  subtitleTrackRules?: SubtitleTrackRule[];
  externalTracks?: ExternalTrack[];
  audioTrackOrder?: string[];
  subtitleTrackOrder?: string[];
}

/**
 * Reads the FFmpeg encoding settings from the user's configuration
 */
export class FFmpegSettingsManager {
  /**
   * Parses a string of ffmpeg arguments into an array. Quoted values stay one argument.
   */
  private static parseArgsString(argsString: string): string[] {
    return splitArgs(ffmpegArgsFor(argsString, HOST));
  }

  private static readonly DEFAULT_CONFIG: FFmpegConfig = {
    videoArgs: FFmpegSettingsManager.parseArgsString(DEFAULT_FFMPEG_ARGS),
    preserveAspectRatio: false,
    copyMetadata: false,
    movflags: []
  };

  /** The encoding arguments from the user's settings, or the defaults if they cannot be read. */
  static async loadFFmpegConfig(configManager: ConfigManager): Promise<FFmpegConfig> {
    try {
      const encoding = configManager.getEncodingSettings();
      // Only videoArgs: the user controls everything else on the command line.
      return {
        videoArgs: FFmpegSettingsManager.parseArgsString(configManager.getFfmpegArgs()),
        audioTracks: encoding.audioTracks,
        subtitleTracks: encoding.subtitleTracks,
        fastStart: encoding.mode === 'simple' ? encoding.simple.fastStart : true,
        encodingMode: encoding.mode,
        ...(encoding.mode === 'simple'
          ? {
              simpleAudioDefaults: {
                audioCodec: encoding.simple.audioCodec,
                audioBitrateKbps: encoding.simple.audioBitrateKbps,
                audioChannels: encoding.simple.audioChannels,
              },
            }
          : {}),
        ...(encoding.audioTrackRules ? { audioTrackRules: encoding.audioTrackRules } : {}),
        ...(encoding.subtitleTrackRules ? { subtitleTrackRules: encoding.subtitleTrackRules } : {}),
        ...(encoding.externalTracks ? { externalTracks: encoding.externalTracks } : {}),
        ...(encoding.audioTrackOrder ? { audioTrackOrder: encoding.audioTrackOrder } : {}),
        ...(encoding.subtitleTrackOrder ? { subtitleTrackOrder: encoding.subtitleTrackOrder } : {}),
        preserveAspectRatio: false,
        copyMetadata: false,
        movflags: []
      };
    } catch (error) {
      logger.warn('Failed to load FFmpeg settings from ConfigManager, using defaults:', error);
      return FFmpegSettingsManager.DEFAULT_CONFIG;
    }
  }
}
