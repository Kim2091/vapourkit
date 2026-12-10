/**
 * Whether the stage should ask for the source frame under the playhead.
 *
 * Loading a video, restoring a timeline and starting a render all clear the
 * picture, and nothing else asks for a frame again. A render that ends
 * without a video to show (it failed, was stopped, or was a benchmark) left
 * the stage reading "Drop a video file to start" with the video still
 * loaded. A finished render's video is shown in the frame's place, so the
 * frame is not asked for then, nor while a render runs (its own preview
 * frames are shown).
 */
export function shouldShowFrameUnderPlayhead(state: {
  isProcessing: boolean;
  completedVideoPath: string | null;
  timelineActive: boolean;
  /** The video the timeline's playhead is over, when the timeline is active */
  stagePath: string | null;
  hasVideo: boolean;
}): boolean {
  if (state.isProcessing || state.completedVideoPath) return false;
  return state.timelineActive ? state.stagePath !== null : state.hasVideo;
}
