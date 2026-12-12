import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ActionBar } from './ActionBar';

const noop = () => {};
const base = {
  upscaleProgress: { type: 'complete', message: 'Processing completed successfully!', percentage: 100, fps: '82.38' },
  showConsole: false, onToggleConsole: noop, isProcessing: false, isStopping: false, isStartDisabled: true,
  isValidating: false, validationStatus: null, validationError: null, validateWorkflow: noop, cancelValidation: noop,
  isLaunchingPreviewer: false, previewerStatus: null, chainPreviewOpen: false, isOpeningChainPreview: false,
  videoInfo: { resolution: '1920x1080' }, selectedModel: null, defaultBackend: 'tensorrt',
  filters: [{ id: 's', enabled: true, filterType: 'aiModel' }], numStreams: 1, segment: { enabled: false, startFrame: 0, endFrame: -1 },
  benchmarkMode: false, showQueue: false, isQueueStarted: false, isQueueStopping: false, queue: [],
  handleForceStop: noop, handleLaunchPreviewer: noop, handleToggleChainPreview: noop, handleUpscale: noop,
  handleCancelUpscale: noop, handleStartQueue: noop, handleStopQueue: noop,
};
const reason = 'The FP16 · 720p only engine of cel can\'t take this 1920x1080 video. Pick an engine that covers it in the model picker, or build one.';

describe('the action bar', () => {
  it('shows why Start is off in place of the last run\'s "completed"', () => {
    const html = renderToStaticMarkup(createElement(ActionBar, { ...base, startDisabledReason: reason, startBlockedNotice: reason } as never));
    expect(html).toContain('can&#x27;t take this 1920x1080 video');
    expect(html).not.toContain('Processing completed successfully!');
    expect(html).not.toContain('82.38');
  });

  it('keeps the last run\'s status when nothing blocks Start', () => {
    const html = renderToStaticMarkup(createElement(ActionBar, { ...base, isStartDisabled: false } as never));
    expect(html).toContain('Processing completed successfully!');
  });
});
