// src/hooks/usePreviewAudio.ts — the sound that plays with the preview.
//
// The picture is the clock: the preview's pacer shows frames at the step's
// rate, and the sound follows it (electron/audioPreview.ts makes the file).
// A small drift is taken up by playing the sound a few percent faster or
// slower, which nobody hears; a large one (a seek, a loop) moves it. When the
// chain renders slower than the step plays, the picture slips and the sound
// cannot follow it without stuttering, so it goes quiet until it catches up.

import { useCallback, useEffect, useRef, useState } from 'react';

const MUTED_KEY = 'vapourkit.previewAudio.muted';
const VOLUME_KEY = 'vapourkit.previewAudio.volume';
/** Set to '1' in the console's localStorage to log the drift once a second. */
const DEBUG_KEY = 'vapourkit.previewAudio.debug';

/**
 * Drift, in seconds, past which the sound is moved rather than nudged. Moving
 * it costs a short stall while the element restarts, during which the picture
 * runs on, so it is kept for real gaps (a seek, a loop, a slow start).
 */
export const JUMP_S = 0.3;
/** Drift under which the sound plays at its own speed: about a frame, too small to see. */
export const SETTLED_S = 0.03;
/**
 * How much faster or slower the sound plays while it catches up; with pitch
 * kept, nobody hears it. A few fixed steps rather than a smooth value: each
 * change of speed restarts the browser's time-stretching, and setting a new
 * value every tick kept it from ever taking effect (seen on Windows).
 */
export const NUDGE_SMALL = 0.03;
export const NUDGE_LARGE = 0.08;
/** Drift past which the larger step is used. */
export const LARGE_S = 0.12;
/** How many sync ticks the drift is averaged over: the picture moves in whole frames. */
export const DRIFT_SAMPLES = 5;
/**
 * Picture speed, measured over each second, under which the sound goes quiet:
 * it cannot follow a picture this slow without stretching audibly or skipping.
 * The pacer's own "behind" averages only a few frames and flickers on a chain
 * that runs at 80 to 95% of the step's rate.
 */
export const QUIET_BELOW = 0.9;
/** Picture speed at which the sound comes back. */
export const SOUND_AGAIN_AT = 0.95;

/** After a move or a start, how long the drift is left alone while the element gets going, in ms. */
export const RESTART_MS = 400;

/** What to do with the sound for a given drift (sound time less picture time). */
export function audioCorrection(drift: number): { seek: boolean; rate: number } {
  if (Math.abs(drift) > JUMP_S) return { seek: true, rate: 1 };
  if (Math.abs(drift) <= SETTLED_S) return { seek: false, rate: 1 };
  const lean = Math.abs(drift) > LARGE_S ? NUDGE_LARGE : NUDGE_SMALL;
  return { seek: false, rate: drift > 0 ? 1 - lean : 1 + lean };
}

export interface PreviewAudioOptions {
  /** The video whose sound plays; null for none (an edited timeline, for now). */
  videoPath: string | null;
  /** The source's frame rate: positions are in source frames. */
  fps: number;
  isPlaying: boolean;
  /** The chain is slower than the step plays. */
  behind: boolean;
  /** Where the picture on screen is, in source frames. */
  position: () => number;
}

export interface PreviewAudio {
  /** The video has sound the preview can play. */
  available: boolean;
  muted: boolean;
  setMuted: (muted: boolean) => void;
  volume: number;
  setVolume: (volume: number) => void;
}

export function usePreviewAudio({ videoPath, fps, isPlaying, behind, position }: PreviewAudioOptions): PreviewAudio {
  const [track, setTrack] = useState<{ url: string; offset: number } | null>(null);
  const [muted, setMutedState] = useState(() => localStorage.getItem(MUTED_KEY) === '1');
  const [volume, setVolumeState] = useState(() => {
    const saved = Number(localStorage.getItem(VOLUME_KEY));
    return Number.isFinite(saved) && saved > 0 && saved <= 1 ? saved : 0.8;
  });
  const element = useRef<HTMLAudioElement | null>(null);

  // The file, made once per video in the background.
  useEffect(() => {
    setTrack(null);
    if (!videoPath) return;
    let current = true;
    void window.electronAPI.previewAudio(videoPath)
      .then(result => { if (current) setTrack(result); })
      .catch(() => {});
    return () => { current = false; };
  }, [videoPath]);

  useEffect(() => {
    if (!track) return;
    const audio = new Audio(track.url);
    audio.preload = 'auto';
    element.current = audio;
    return () => {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      if (element.current === audio) element.current = null;
    };
  }, [track]);

  // Quiet when the picture is too slow to follow: the pacer says so, or the
  // sync loop measured it (slow, set from there).
  const quiet = useRef({ muted, behind, slow: false });
  quiet.current.muted = muted;
  quiet.current.behind = behind;
  const applyQuiet = useCallback(() => {
    const audio = element.current;
    if (!audio) return;
    const q = quiet.current;
    audio.muted = q.muted || q.behind || q.slow;
  }, []);
  useEffect(() => {
    const audio = element.current;
    if (!audio) return;
    audio.volume = volume;
    applyQuiet();
  }, [track, muted, volume, behind, applyQuiet]);

  const setMuted = useCallback((next: boolean) => {
    setMutedState(next);
    localStorage.setItem(MUTED_KEY, next ? '1' : '0');
  }, []);
  const setVolume = useCallback((next: number) => {
    const clamped = Math.min(1, Math.max(0.01, next));
    setVolumeState(clamped);
    localStorage.setItem(VOLUME_KEY, String(clamped));
  }, []);

  // Follow the picture while it plays. The sound starts once the picture
  // moves, not when Play is pressed: the first frame can take a moment, and
  // starting early would put the sound ahead of everything after it.
  useEffect(() => {
    const audio = element.current;
    if (!audio || !track || !isPlaying || !fps) {
      audio?.pause();
      return;
    }
    const startedAt = position();
    let started = false;
    let settleUntil = 0;
    let log = { at: 0, picture: 0, sound: 0 };
    let drifts: number[] = [];
    let pace = { at: 0, target: 0 };
    const debug = localStorage.getItem(DEBUG_KEY) === '1';
    const moveTo = (target: number) => {
      audio.currentTime = target;
      audio.playbackRate = 1;
      settleUntil = Number.POSITIVE_INFINITY;
      drifts = [];
      const settle = () => { settleUntil = performance.now() + RESTART_MS; };
      audio.addEventListener('playing', settle, { once: true });
      audio.addEventListener('seeked', settle, { once: true });
      if (audio.paused) void audio.play().catch(() => {});
    };
    const sync = () => {
      const now = position();
      if (!started && now === startedAt) return;
      const target = now / fps - track.offset;
      if (target < 0 || (Number.isFinite(audio.duration) && target >= audio.duration)) {
        audio.pause();
        started = false;
        return;
      }
      if (!started || audio.paused) {
        started = true;
        moveTo(target);
        return;
      }
      const nowMs = performance.now();
      if (!pace.at || nowMs < settleUntil) pace = { at: nowMs, target };
      else if (nowMs - pace.at >= 1000) {
        const speed = (target - pace.target) / ((nowMs - pace.at) / 1000);
        const slow = speed < QUIET_BELOW || (quiet.current.slow && speed < SOUND_AGAIN_AT);
        if (slow !== quiet.current.slow) { quiet.current.slow = slow; applyQuiet(); }
        pace = { at: nowMs, target };
      }
      if (nowMs < settleUntil) return;
      drifts = [...drifts.slice(1 - DRIFT_SAMPLES), audio.currentTime - target];
      const drift = drifts.reduce((sum, d) => sum + d, 0) / drifts.length;
      // A real gap shows in one sample; a nudge waits for a full average.
      const { seek, rate } = audioCorrection(drifts.length < DRIFT_SAMPLES && Math.abs(drift) <= JUMP_S ? 0 : drift);
      if (debug) {
        const t = performance.now();
        if (t - log.at >= 1000) {
          if (log.at) {
            const s = (t - log.at) / 1000;
            console.debug(`[preview audio] drift ${(drift * 1000).toFixed(0)} ms, rate ${rate.toFixed(3)}${seek ? ', moved' : ''}; picture ${((target - log.picture) / s).toFixed(3)}x, sound ${((audio.currentTime - log.sound) / s).toFixed(3)}x${audio.muted ? ', quiet' : ''}`);
          }
          log = { at: t, picture: target, sound: audio.currentTime };
        }
      }
      if (seek) moveTo(target);
      else if (audio.playbackRate !== rate) audio.playbackRate = rate;
    };
    const timer = setInterval(sync, 100);
    return () => {
      clearInterval(timer);
      audio.pause();
      audio.playbackRate = 1;
      quiet.current.slow = false;
      applyQuiet();
    };
  }, [track, isPlaying, fps, position, applyQuiet]);

  return { available: track !== null, muted, setMuted, volume, setVolume };
}
