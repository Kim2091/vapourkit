/**
 * ffmpeg arguments for one source frame on the stage.
 *
 * Both qualities seek the same way (an input -ss to the time frameSeekTimeFor
 * gives, which lands on the exact frame), so a draft is the same frame as the
 * exact picture, only smaller and lossy.
 *
 * - exact: lossless PNG at the source's own size. This is the picture the
 *   stage keeps while the chain preview is closed, and what the visual
 *   editors and the grade sample.
 * - draft: JPEG no wider than `draftWidth`, for the frames shown while the
 *   scrubber is dragged. A 4K PNG is tens of MB of base64 to encode, send and
 *   decode; the draft is a few hundred KB.
 */
export function frameDecodeArgs(videoPath: string, seconds: number, draftWidth?: number): string[] {
  const seek = [
    '-v', 'error',
    '-ss', seconds.toFixed(6),  // Seek before the input: fast, and accurate to the frame
    '-i', videoPath,
    '-map', '0:v:0',
    '-frames:v', '1',
  ];
  if (draftWidth !== undefined) {
    const width = Math.max(16, Math.round(draftWidth / 2) * 2);
    return [
      ...seek,
      // Never larger than the source; the height follows, kept even.
      '-vf', `scale='min(iw,${width})':-2:flags=bilinear`,
      '-f', 'image2pipe',
      '-c:v', 'mjpeg',
      '-q:v', '4',
      '-pix_fmt', 'yuvj420p',
      'pipe:1',
    ];
  }
  return [
    ...seek,
    // Full-resolution chroma, so red edges do not come out blocky.
    '-sws_flags', 'bicubic+accurate_rnd+full_chroma_int',
    '-f', 'image2pipe',
    '-c:v', 'png',
    '-compression_level', '1',
    '-pix_fmt', 'rgb24',
    'pipe:1',
  ];
}

interface Killable {
  kill: (signal?: NodeJS.Signals) => unknown;
  once: (event: 'close', listener: () => void) => unknown;
}

export interface DecodeTicket {
  /** A newer request on the same lane came in: do not start, or stop. */
  superseded: () => boolean;
  /** This request's decode started: stop the lane's previous one. */
  started: (proc: Killable) => void;
}

/**
 * Lanes of frame decodes where only the newest request matters. Without a
 * lane name a ticket is never superseded and stops nothing.
 */
export function createDecodeLanes() {
  const seqs = new Map<string, number>();
  const procs = new Map<string, Killable>();
  return {
    begin(lane?: string): DecodeTicket {
      if (!lane) return { superseded: () => false, started: () => {} };
      const seq = (seqs.get(lane) ?? 0) + 1;
      seqs.set(lane, seq);
      return {
        superseded: () => seqs.get(lane) !== seq,
        started: (proc) => {
          const previous = procs.get(lane);
          // SIGKILL: on SIGTERM ffmpeg finishes the frame it is decoding first,
          // which for 4K HEVC kept it running for half a second more.
          if (previous && previous !== proc) previous.kill('SIGKILL');
          procs.set(lane, proc);
          proc.once('close', () => {
            if (procs.get(lane) === proc) procs.delete(lane);
          });
        },
      };
    },
  };
}

/** The data URL type for what frameDecodeArgs makes. */
export function frameDecodeMime(draftWidth?: number): string {
  return draftWidth !== undefined ? 'image/jpeg' : 'image/png';
}
