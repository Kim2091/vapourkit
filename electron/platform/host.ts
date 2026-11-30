// electron/platform/host.ts
//
// The platform this process runs on: the one place outside a default
// parameter that the app reads process.platform for its own behaviour.
// Functions take a Platform and are called with HOST, so tests can pass the
// other one.

import { capabilitiesFor } from './capabilities';
import { hostPlatform, type Platform } from './types';

export const HOST: Platform = hostPlatform();

/**
 * What this build does differently (capabilities.ts): main asks the same
 * questions the renderer does, so the two cannot disagree.
 */
export const HOST_CAPABILITIES = capabilitiesFor(HOST);
