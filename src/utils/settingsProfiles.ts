// src/utils/settingsProfiles.ts - Taking a profile from the current settings, and putting one into them.
//
// What a profile holds and how it is checked is electron/settingsProfiles.ts.
// This side turns the window's settings (or a queue item's) into one, lays
// one over them, and tells which saved profile the settings match.

import type { Filter, ModelFile, ProfileSettings, QueueItem, SettingsProfile } from '../electron.d';
import { profileEncodingOf, withProfileEncoding } from '../../electron/settingsProfiles';
import { resolveEncodingArgs } from '../../electron/encodingSettings';
import { normalizeBackendForCurrentPlatform } from './backends';
import { getPortableModelName, resolvePortableModelName, samePath } from './modelUtils';
import { remapStepReferences } from './stepReferences';
import { fromQueueWorkflow, type WorkflowSettings } from './workflowSettings';

/** The fields of the settings a profile sets. */
export type ProfilePatch = Pick<WorkflowSettings, 'filters' | 'encoding' | 'outputFormat' | 'processingFormat' | 'defaultBackend' | 'numStreams'>;

/** The profile settings for settings: a copy, without what belongs to one video. */
export function profileSettingsOf(settings: WorkflowSettings): ProfileSettings {
  return {
    filters: structuredClone(settings.filters),
    encoding: structuredClone(profileEncodingOf(settings.encoding)),
    outputFormat: settings.outputFormat,
    processingFormat: settings.processingFormat,
    defaultBackend: settings.defaultBackend,
    numStreams: settings.numStreams,
  };
}

let stepCounter = 0;
const freshStepId = () => `filter-${Date.now()}-${stepCounter++}`;

/**
 * The model file a profile's step names, on this machine: the same path when
 * it is still there, else a model with the same name in any precision or
 * format (a profile from another machine, or a model rebuilt since).
 */
function resolveModel(modelPath: string, models: readonly ModelFile[]): string | null {
  if (models.some(model => model.path === modelPath)) return modelPath;
  return resolvePortableModelName(getPortableModelName(modelPath), [...models]);
}

export interface AppliedProfile {
  patch: ProfilePatch;
  /** Models the profile names that this machine does not have; their steps keep the name and need a model picked. */
  missingModels: string[];
}

/**
 * What applying profile to settings changes. The chain gets fresh step ids
 * (with references between steps carried over), so applying the same profile
 * twice never gives two steps one id; the encoding keeps the tracks settings
 * picked from its own source.
 */
export function applyProfile(
  settings: Pick<WorkflowSettings, 'encoding'>,
  profile: ProfileSettings,
  models: readonly ModelFile[],
  makeId: () => string = freshStepId,
): AppliedProfile {
  const missingModels: string[] = [];
  const movedIds = new Map<string, string>();
  const filters = structuredClone(profile.filters).map((step): Filter => {
    const id = makeId();
    movedIds.set(step.id, id);
    if (step.filterType !== 'aiModel' || !step.modelPath) return { ...step, id };
    const resolved = resolveModel(step.modelPath, models);
    if (!resolved) missingModels.push(getPortableModelName(step.modelPath));
    return { ...step, id, modelPath: resolved ?? step.modelPath };
  });
  return {
    patch: {
      filters: remapStepReferences(filters, movedIds),
      encoding: withProfileEncoding(settings.encoding, structuredClone(profile.encoding)),
      outputFormat: profile.outputFormat,
      processingFormat: profile.processingFormat,
      defaultBackend: normalizeBackendForCurrentPlatform(profile.defaultBackend),
      numStreams: profile.numStreams,
    },
    missingModels,
  };
}

/**
 * What applying profile to a queue item changes in its stored workflow.
 * fallback stands in for settings an old item does not carry.
 */
export function applyProfileToQueueWorkflow(
  workflow: QueueItem['workflow'],
  profile: ProfileSettings,
  models: readonly ModelFile[],
  fallback: WorkflowSettings,
): { workflow: Partial<QueueItem['workflow']>; missingModels: string[] } {
  const current = fromQueueWorkflow(workflow, fallback);
  const { patch, missingModels } = applyProfile(current, profile, models);
  return {
    workflow: { ...patch, ffmpegArgs: resolveEncodingArgs(patch.encoding) },
    missingModels,
  };
}

/** value as JSON with its keys sorted and undefined fields left out, so equal settings give equal text. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, field: unknown) => {
    if (!field || typeof field !== 'object' || Array.isArray(field)) return field;
    return Object.fromEntries(Object.entries(field as Record<string, unknown>)
      .filter(([, inner]) => inner !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });
}

/**
 * Text that is the same for two sets of profile settings exactly when they
 * render the same way: step ids (which every apply renews) and the folder or
 * precision a model file has are left out.
 */
export function profileFingerprint(settings: ProfileSettings): string {
  const byPosition = new Map(settings.filters.map((step, index) => [step.id, `step-${index}`]));
  const filters = remapStepReferences(settings.filters, byPosition).map(({ id: _id, ...step }) => ({
    ...step,
    modelPath: step.modelPath ? getPortableModelName(step.modelPath) : undefined,
  }));
  const { mode, simple, customArgs } = settings.encoding;
  return canonical({
    filters,
    // Simple mode regenerates the custom arguments, so only advanced mode's count.
    encoding: { mode, simple, customArgs: mode === 'advanced' ? customArgs : undefined },
    outputFormat: settings.outputFormat,
    processingFormat: settings.processingFormat,
    defaultBackend: settings.defaultBackend,
    numStreams: settings.numStreams,
  });
}

/**
 * Whether the steps load the engines the profile saved. Only engines that
 * are installed here count: a profile whose engine this machine lacks was
 * applied with the nearest one, and still matches; one whose engine is here
 * no longer matches once a step is switched to another engine of the model.
 */
function sameEngines(current: readonly Filter[], saved: readonly Filter[], models: readonly ModelFile[]): boolean {
  return saved.every((step, index) => {
    const path = step.modelPath;
    if (step.filterType !== 'aiModel' || !path || !/\.engine$/i.test(path)) return true;
    if (!models.some(model => samePath(model.path, path))) return true;
    const now = current[index]?.modelPath;
    return !!now && samePath(now, path);
  });
}

/**
 * The saved profile settings matches, or null when they match none. With the
 * installed models, switching a step to another installed engine of its model
 * counts as a change.
 */
export function matchingProfile(settings: WorkflowSettings, profiles: readonly SettingsProfile[], models: readonly ModelFile[] = []): SettingsProfile | null {
  if (profiles.length === 0) return null;
  const current = profileSettingsOf(settings);
  const fingerprint = profileFingerprint(current);
  return profiles.find(profile => profileFingerprint(profile.settings) === fingerprint && sameEngines(current.filters, profile.settings.filters, models)) ?? null;
}

/** profile as it is shared: model paths cut down to the model's name, so another machine can find its own copy. */
export function portableProfile(profile: SettingsProfile): SettingsProfile {
  return {
    ...profile,
    settings: {
      ...profile.settings,
      filters: profile.settings.filters.map(step => (step.modelPath ? { ...step, modelPath: getPortableModelName(step.modelPath) } : step)),
    },
  };
}

/** A one-line summary of a profile for menus and lists: the chain's size, codec and container. */
export function describeProfile(settings: ProfileSettings): string {
  const enabled = settings.filters.filter(step => step.enabled);
  const models = enabled.filter(step => step.filterType === 'aiModel').length;
  const filters = enabled.length - models;
  const chain = enabled.length === 0
    ? 'No filters'
    : [models ? `${models} model${models === 1 ? '' : 's'}` : null, filters ? `${filters} filter${filters === 1 ? '' : 's'}` : null].filter(Boolean).join(', ');
  const { encoding } = settings;
  const codec = encoding.mode === 'advanced'
    ? 'custom FFmpeg'
    : `${CODEC_LABELS[encoding.simple.codec] ?? encoding.simple.codec}${encoding.simple.codec === 'prores' ? '' : encoding.simple.rateControl === 'bitrate' ? ` ${encoding.simple.bitrateMbps ?? 8} Mb/s` : ` q${encoding.simple.quality}`}`;
  return `${chain} · ${codec} · ${settings.outputFormat.toUpperCase()}`;
}

const CODEC_LABELS: Record<string, string> = { h264: 'H.264', h265: 'H.265', av1: 'AV1', prores: 'ProRes' };
