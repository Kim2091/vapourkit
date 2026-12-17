import { filterFailureHint } from './filterDiagnostics';
// electron/errorMessageHandler.ts
import { logger } from './logger';
import { api3PluginCanBeTheCause, describeApi3PluginError } from './vapoursynthCore';
import { cleanConsoleText, knownFailureCause, reportEngineLoadFailure, stripPluginLoadWarnings } from './vapourSynthErrorFormatter';
import { describeNvencDriverError, parseNvencDriverError } from './nvencCheck';

const STDERR_LOG_TAIL = 16 * 1024;

const FFMPEG_BANNER_LINE = /^\s*(ffmpeg version |built with |configuration: |lib(avutil|avcodec|avformat|avdevice|avfilter|swscale|swresample|postproc)\s+\d)/;

/**
 * Utility class for handling and formatting error messages from subprocess output
 */
export class ErrorMessageHandler {
  /**
   * Extracts the most relevant error message from stderr output
   * Clips long messages while preserving important error details
   */
  static extractErrorMessage(stderr: string, maxLength: number = 300): string {
    if (!stderr || stderr.trim().length === 0) {
      return 'Unknown error (no error details available)';
    }

    // ONNX Runtime writes UTF-16 on Windows, which arrives with a NUL after
    // every character and would defeat every pattern below.
    stderr = cleanConsoleText(stderr);

    // The end of the output holds the error; the whole buffer can be a
    // megabyte of runtime chatter.
    logger.error('End of stderr output:', stderr.slice(-STDERR_LOG_TAIL));

    // GPU memory, an engine that won't load, DirectML refusing the model,
    // MIGraphX unable to start.
    reportEngineLoadFailure(stderr);
    const cause = knownFailureCause(stderr);
    if (cause) return cause;

    // A refused API 3 plugin surfaces as "No attribute with the name ort
    // exists", which names the wrong cause. Its notices alone are not the
    // error: the core skips the plugin and carries on.
    if (api3PluginCanBeTheCause(stderr)) {
      return describeApi3PluginError(stderr);
    }

    // ffmpeg's NVENC refusing an old driver ends in "Output file is empty",
    // which names no cause at all; see nvencCheck.ts.
    const nvenc = parseNvencDriverError(stderr);
    if (nvenc) {
      return describeNvencDriverError(nvenc);
    }

    // The API3 autoload notices are never the error, and with nothing else
    // printed they were all the "last lines" fallback below had to show.
    stderr = stripPluginLoadWarnings(stderr);
    if (!stderr) {
      return 'VapourSynth stopped without printing an error. The log has its full output.';
    }

    const filterHint = filterFailureHint(stderr);
    if (filterHint) return filterHint;

    // FFmpeg prints its version banner first, so a run that stopped before
    // encoding anything has nothing else to show.
    stderr = stderr.split('\n').filter(line => !FFMPEG_BANNER_LINE.test(line)).join('\n');
    if (!stderr.trim()) {
      return 'FFmpeg stopped before encoding anything. The log has its full output.';
    }

    // Common error patterns to look for (in order of priority)
    const errorPatterns = [
      /Python exception:\s*(.+?)(?:\n|$)/i,
      /RuntimeError:\s*(.+?)(?:\n|$)/i,
      /Error:\s*(.+?)(?:\n|$)/i,
      /Failed to retrieve frame \d+ with error:\s*(.+?)(?:\n|$)/i,
      /Exception:\s*(.+?)(?:\n|$)/i,
      /error \d+:\s*(.+?)(?:\n|$)/i,
      /\[error\]\s*(.+?)(?:\n|$)/i,
      /traceback.*?:\s*(.+?)(?:\n|$)/is
    ];

    // Try to find a specific error message
    for (const pattern of errorPatterns) {
      const match = stderr.match(pattern);
      if (match && match[1]) {
        let errorMsg = match[1].trim();
        
        // If the error message is too long, clip it intelligently
        if (errorMsg.length > maxLength) {
          errorMsg = errorMsg.substring(0, maxLength) + '...';
        }
        
        return errorMsg;
      }
    }

    // If no specific pattern matched, take the last few non-empty lines
    const lines = stderr.split('\n').filter(line => line.trim().length > 0);
    if (lines.length > 0) {
      // Take up to the last 3 lines
      const relevantLines = lines.slice(-3).join(' | ');
      
      if (relevantLines.length > maxLength) {
        return relevantLines.substring(0, maxLength) + '...';
      }
      
      return relevantLines;
    }

    return 'Unknown error (see logs for details)';
  }

  /**
   * Formats an error message for user display with guidance to send logs
   */
  static formatUserErrorMessage(errorType: string, errorDetail: string): string {
    return `${errorType}: ${errorDetail}\n\nIf this issue persists, please send the log file to the developer.\nLog location: ${logger.getLogPath()}`;
  }
}

/** A run failure whose message has already been logged and shown to the user. */
export class ReportedRunError extends Error {}
