import { beforeEach, describe, expect, it, vi } from 'vitest';
import { capabilitiesFor } from '../../electron/platform/capabilities';

class MemoryStorage {
  private values = new Map<string, string>();
  getItem(key: string) { return this.values.has(key) ? this.values.get(key)! : null; }
  setItem(key: string, value: string) { this.values.set(key, String(value)); }
  removeItem(key: string) { this.values.delete(key); }
  clear() { this.values.clear(); }
}

const storage = new MemoryStorage();
(globalThis as unknown as { localStorage: MemoryStorage }).localStorage = storage;

/** The renderer modules as a Windows build loads them (backends.ts reads the capabilities once). */
async function windowsRenderer() {
  vi.resetModules();
  (globalThis as unknown as { window: unknown }).window = { electronAPI: { capabilities: capabilitiesFor('win32') } };
  const backends = await import('./backends');
  const stores = await import('./workflowStores');
  return { ...backends, ...stores };
}

describe('MIGraphX withdrawn on Windows (#20)', () => {
  beforeEach(() => storage.clear());

  it('is not offered, and the picker can say why', async () => {
    const { BACKENDS, WITHDRAWN_BACKENDS } = await windowsRenderer();
    expect(BACKENDS.map(backend => backend.id)).not.toContain('migraphx');
    expect(WITHDRAWN_BACKENDS).toEqual([expect.objectContaining({ id: 'migraphx', fallback: 'directml' })]);
  });

  it('moves a saved MIGraphX default to DirectML and explains it once', async () => {
    storage.setItem('defaultBackend', 'migraphx');
    const { readStoredBackend, takeWithdrawnBackendNotice, normalizeBackendForCurrentPlatform } = await windowsRenderer();

    expect(readStoredBackend()).toBe('directml');
    expect(storage.getItem('defaultBackend')).toBe('directml');
    expect(normalizeBackendForCurrentPlatform('migraphx')).toBe('directml');

    const notice = takeWithdrawnBackendNotice();
    expect(notice?.title).toBe('MIGraphX Switched to DirectML');
    expect(notice?.message).toContain('Your default backend was MIGraphX and is now DirectML.');
    expect(notice?.message).toContain('not available on Windows');
    expect(takeWithdrawnBackendNotice()).toBeNull();
  });

  it('says nothing for a saved backend that is still offered', async () => {
    storage.setItem('defaultBackend', 'directml');
    const { readStoredBackend, takeWithdrawnBackendNotice } = await windowsRenderer();
    expect(readStoredBackend()).toBe('directml');
    expect(takeWithdrawnBackendNotice()).toBeNull();
  });
});
