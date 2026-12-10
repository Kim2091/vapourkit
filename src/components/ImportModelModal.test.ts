import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { importErrorSummary } from './ImportModelModal';
import { InstallFailureDetails } from './InstallFailureDetails';

describe('a failed import in the Import dialog', () => {
  const message = 'Import failed: This model uses a tensor with 9 dimensions, and TensorRT can only run tensors with up to 8.';
  const log = 'Engine build failed with code 1: [vk-build] begin Building TensorRT engine: celformer\nONNX parse error: ...';

  it('leads with the plain sentence, without repeating "Import failed"', () => {
    expect(importErrorSummary(message)).toBe('This model uses a tensor with 9 dimensions, and TensorRT can only run tensors with up to 8.');
    expect(importErrorSummary('Model build cancelled')).toBe('Model build cancelled');
  });

  it('keeps the build log behind Details, closed until opened', () => {
    const html = renderToStaticMarkup(createElement(InstallFailureDetails, { failure: { summary: message, evidence: log } }));
    expect(html).toMatch(/^<details/);
    expect(html).not.toMatch(/<details[^>]* open/);
    expect(html).toContain('Details');
    expect(html).toContain('ONNX parse error');
    // Nothing to show without a log.
    expect(renderToStaticMarkup(createElement(InstallFailureDetails, { failure: { summary: message } }))).toBe('');
  });
});
