import { describe, expect, it } from 'vitest';
import { shouldShowFrameUnderPlayhead } from './stageFrame';

const idle = { isProcessing: false, completedVideoPath: null, timelineActive: false, stagePath: null, hasVideo: true };

describe('the frame under the playhead', () => {
  it('is shown again when a render ends without a video to show (failed, stopped or a benchmark)', () => {
    // During the render its own preview frames are shown.
    expect(shouldShowFrameUnderPlayhead({ ...idle, isProcessing: true })).toBe(false);
    // It failed: back to the source frame, not "Drop a video file to start".
    expect(shouldShowFrameUnderPlayhead(idle)).toBe(true);
  });

  it('gives way to the finished render\'s video', () => {
    expect(shouldShowFrameUnderPlayhead({ ...idle, completedVideoPath: 'C:\\out\\done.mkv' })).toBe(false);
  });

  it('needs a video, or on a timeline the video under the playhead', () => {
    expect(shouldShowFrameUnderPlayhead({ ...idle, hasVideo: false })).toBe(false);
    expect(shouldShowFrameUnderPlayhead({ ...idle, timelineActive: true })).toBe(false);
    expect(shouldShowFrameUnderPlayhead({ ...idle, timelineActive: true, stagePath: '/v/a.mkv' })).toBe(true);
  });
});
