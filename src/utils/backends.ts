// src/utils/backends.ts
//
// Renderer-side access to the inference backend registry. The descriptor
// table is shared with the electron main process (single source of truth) —
// see electron/providers/descriptors.ts for how to add a backend.

import {
  BACKENDS as ALL_BACKENDS,
  getBackendDescriptor,
  getBackendsForPlatform,
  isBackendId,
  isBackendSupportedOnPlatform,
  normalizeBackendForPlatform,
  resolveBackendId,
  resolveFilterBackend,
} from '../../electron/providers/descriptors';
import type { Capabilities } from '../../electron/platform/capabilities';

export {
  getBackendDescriptor,
  getBackendsForPlatform,
  isBackendId,
  isBackendSupportedOnPlatform,
  normalizeBackendForPlatform,
  resolveBackendId,
  resolveFilterBackend,
};

// The shared descriptor registry intentionally contains every implementation
// so the main process can generate compatible scripts. The renderer only offers
// the backends this build supports (its capabilities). In browser-only test
// contexts without the Electron bridge, retain the complete list.
const capabilities: Capabilities | undefined = typeof window !== 'undefined' ? window.electronAPI?.capabilities : undefined;
export const BACKENDS = capabilities ? ALL_BACKENDS.filter(backend => capabilities.backends.includes(backend.id)) : ALL_BACKENDS;

/** Backends this build used to offer and no longer does, with the reason (see descriptors.ts withdrawnOn). */
export const WITHDRAWN_BACKENDS = capabilities?.withdrawnBackends ?? [];

/** Normalizes saved/imported state against the backends this build offers. */
export function normalizeBackendForCurrentPlatform(value: unknown) {
  const backend = resolveBackendId(value);
  if (!capabilities) return backend;
  if (capabilities.backends.includes(backend)) return backend;
  const fallback = WITHDRAWN_BACKENDS.find(entry => entry.id === backend)?.fallback;
  return fallback && capabilities.backends.includes(fallback) ? fallback : capabilities.defaultBackend;
}

export type {
  BackendId,
  BackendPlatform,
  BackendDescriptor,
  FilterBackend,
} from '../../electron/providers/descriptors';
