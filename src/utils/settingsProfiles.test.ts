import { describe, expect, it } from 'vitest';
import type { Filter, ModelFile, QueueItem, SettingsProfile } from '../electron.d';
import { DEFAULT_ENCODING, resolveEncodingArgs } from '../../electron/encodingSettings';
import {
  applyProfile,
  applyProfileToQueueWorkflow,
  describeProfile,
  matchingProfile,
  portableProfile,
  profileFingerprint,
  profileSettingsOf,
} from './settingsProfiles';
import { DEFAULT_SETTINGS, type WorkflowSettings } from './workflowSettings';

const model = (id: string, modelPath: string): Filter =>
  ({ id, enabled: true, filterType: 'aiModel', preset: 'AI Model', code: '', order: 0, modelPath, backend: 'auto' });
const loadVideo: Filter = { id: 'src', enabled: true, filterType: 'videoSource', preset: 'Load Video', code: '', order: 1, sourcePath: '/v/ref.mkv' };
const fromStep: Filter = { id: 'fix', enabled: true, filterType: 'custom', preset: 'Wavelet Color Fix', code: 'clip', order: 2, chain: 'src', parameters: { reference: 'src', strength: 3 } };

const project: WorkflowSettings = {
  ...DEFAULT_SETTINGS,
  filters: [model('m1', '/models/2x-AnimeSharp_fp16.engine'), loadVideo, fromStep],
  encoding: {
    ...DEFAULT_ENCODING,
    simple: { codec: 'h265', encoder: 'software', preset: 'slow', quality: 18, audioCodec: 'aac' },
    audioTracks: [0, 2],
    subtitleTracks: [],
  },
  outputFormat: 'mkv',
  processingFormat: 'vs.YUV420P10',
  defaultBackend: 'tensorrt',
  numStreams: 3,
  segment: { enabled: true, startFrame: 10, endFrame: 99 },
};

const models: ModelFile[] = [
  { id: 'e', name: '2x-AnimeSharp', path: '/other/2x-AnimeSharp_fp32.engine', precision: 'FP32', backend: 'tensorrt' },
  { id: 'o', name: '2x-AnimeSharp', path: '/other/2x-AnimeSharp.onnx', precision: 'FP16', backend: 'onnx' },
];

const saved = (name: string, settings = profileSettingsOf(project)): SettingsProfile =>
  ({ id: `id-${name}`, name, createdAt: '', updatedAt: '', settings });

let counter = 0;
const ids = () => `new-${counter++}`;

describe('profileSettingsOf', () => {
  it('takes the chain, codec, container, format, backend and streams, not the trim or tracks', () => {
    const settings = profileSettingsOf(project);
    expect(settings).toEqual({
      filters: project.filters,
      encoding: { mode: 'simple', simple: project.encoding.simple, customArgs: '' },
      outputFormat: 'mkv',
      processingFormat: 'vs.YUV420P10',
      defaultBackend: 'tensorrt',
      numStreams: 3,
    });
    expect(settings.filters).not.toBe(project.filters);
  });
});

describe('applyProfile', () => {
  const fast = profileSettingsOf({
    ...DEFAULT_SETTINGS,
    filters: [model('m1', '/models/2x-AnimeSharp_fp16.engine'), loadVideo, fromStep],
    encoding: { ...DEFAULT_ENCODING, simple: { codec: 'h264', encoder: 'software', preset: 'veryfast', quality: 26 } },
    outputFormat: 'mp4',
    processingFormat: 'vs.YUV420P8',
    defaultBackend: 'directml',
    numStreams: 1,
  });

  it('sets every profile field and keeps the source\'s track picks', () => {
    const { patch } = applyProfile(project, fast, models, ids);
    expect(patch.encoding.simple).toMatchObject({ codec: 'h264', preset: 'veryfast', quality: 26 });
    expect(patch.encoding.audioTracks).toEqual([0, 2]);
    expect(patch.encoding.subtitleTracks).toEqual([]);
    expect(patch).toMatchObject({ outputFormat: 'mp4', processingFormat: 'vs.YUV420P8', defaultBackend: 'directml', numStreams: 1 });
    expect(Object.keys(patch)).not.toContain('segment');
  });

  it('gives the steps fresh ids and moves references between them along', () => {
    const { patch } = applyProfile(project, fast, models, ids);
    const [m, src, fix] = patch.filters;
    expect(new Set([m.id, src.id, fix.id]).size).toBe(3);
    expect([m.id, src.id, fix.id]).not.toContain('src');
    expect(fix.chain).toBe(src.id);
    expect(fix.parameters).toEqual({ reference: src.id, strength: 3 });
  });

  it('finds a model by name when its file is not where the profile says, preferring the engine', () => {
    const { patch, missingModels } = applyProfile(project, fast, models, ids);
    expect(patch.filters[0].modelPath).toBe('/other/2x-AnimeSharp_fp32.engine');
    expect(missingModels).toEqual([]);
  });

  it('keeps a model path that exists as it is', () => {
    const here: ModelFile[] = [...models, { id: 'x', name: 'x', path: '/models/2x-AnimeSharp_fp16.engine', precision: 'FP16', backend: 'tensorrt' }];
    expect(applyProfile(project, fast, here, ids).patch.filters[0].modelPath).toBe('/models/2x-AnimeSharp_fp16.engine');
  });

  it('finds a BF16 or size-tagged engine for a profile that saved an older engine name', () => {
    const bf16: ModelFile[] = [
      { id: 'b', name: '2x-AnimeSharp_bf16_1080p', path: '/other/2x-AnimeSharp_bf16_1080p.engine', precision: 'BF16', backend: 'tensorrt' },
      { id: 'o', name: '2x-AnimeSharp', path: '/other/2x-AnimeSharp.onnx', precision: 'FP16', backend: 'onnx' },
    ];
    const old = { ...fast, filters: [model('m1', '2x-AnimeSharp_bf16')] };
    expect(applyProfile(project, old, bf16, ids).patch.filters[0].modelPath).toBe('/other/2x-AnimeSharp_bf16_1080p.engine');
    const path = { ...fast, filters: [model('m1', '/gone/2x-AnimeSharp_fp16.engine')] };
    expect(applyProfile(project, path, bf16, ids)).toMatchObject({ missingModels: [] });
  });

  it('lists the models it cannot find and leaves their steps in place', () => {
    const { patch, missingModels } = applyProfile(project, fast, [], ids);
    expect(missingModels).toEqual(['2x-AnimeSharp']);
    expect(patch.filters[0].modelPath).toBe('/models/2x-AnimeSharp_fp16.engine');
  });

  it('does not share objects with the profile', () => {
    const { patch } = applyProfile(project, fast, models, ids);
    patch.filters[2].parameters!.strength = 9;
    expect(fast.filters[2].parameters!.strength).toBe(3);
  });
});

describe('matchingProfile', () => {
  it('matches settings a profile was just applied to, though every id and the model file changed', () => {
    const fast = saved('Fast');
    const { patch } = applyProfile(DEFAULT_SETTINGS, fast.settings, models, ids);
    expect(matchingProfile({ ...DEFAULT_SETTINGS, ...patch }, [saved('Other', { ...fast.settings, numStreams: 9 }), fast])?.name).toBe('Fast');
  });

  it('ignores the trim, the track picks and simple mode\'s generated arguments', () => {
    const fast = saved('Fast');
    const changed: WorkflowSettings = {
      ...project,
      segment: { enabled: false, startFrame: 0, endFrame: -1 },
      encoding: { ...project.encoding, audioTracks: [1], customArgs: '-c:v libx265' },
    };
    expect(matchingProfile(changed, [fast])?.name).toBe('Fast');
  });

  it('no longer matches once a step is switched to another installed engine of its model', () => {
    const fast = saved('Fast');
    const here: ModelFile[] = [
      { id: 'a', name: '2x-AnimeSharp', path: '/models/2x-AnimeSharp_fp16.engine', precision: 'FP16', backend: 'tensorrt' },
      { id: 'b', name: '2x-AnimeSharp', path: '/models/2x-AnimeSharp_fp16_4k.engine', precision: 'FP16', backend: 'tensorrt' },
    ];
    expect(matchingProfile(project, [fast], here)?.name).toBe('Fast');
    const switched = { ...project, filters: [model('m1', '/models/2x-AnimeSharp_fp16_4k.engine'), loadVideo, fromStep] };
    expect(matchingProfile(switched, [fast], here)).toBeNull();
    // Without the saved engine here, the nearest one still counts as the profile.
    expect(matchingProfile(switched, [fast], here.slice(1))?.name).toBe('Fast');
  });

    it('does not match once a filter setting, the codec or the backend changes', () => {
    const fast = saved('Fast');
    const filters = structuredClone(project.filters);
    filters[2].parameters!.strength = 4;
    expect(matchingProfile({ ...project, filters }, [fast])).toBeNull();
    expect(matchingProfile({ ...project, encoding: { ...project.encoding, simple: { ...project.encoding.simple, quality: 19 } } }, [fast])).toBeNull();
    expect(matchingProfile({ ...project, defaultBackend: 'ncnn' }, [fast])).toBeNull();
  });

  it('counts the custom arguments in advanced mode', () => {
    const advanced: WorkflowSettings = { ...project, encoding: { ...project.encoding, mode: 'advanced', customArgs: '-c:v libx264 -crf 18' } };
    const profile = saved('Adv', profileSettingsOf(advanced));
    expect(matchingProfile(advanced, [profile])).toBe(profile);
    expect(matchingProfile({ ...advanced, encoding: { ...advanced.encoding, customArgs: '-c:v libx264 -crf 20' } }, [profile])).toBeNull();
  });

  it('is the same for equal settings whatever order their keys are in', () => {
    const settings = profileSettingsOf(project);
    const reordered = { ...settings, filters: settings.filters.map(step => Object.fromEntries(Object.entries(step).reverse()) as Filter) };
    expect(profileFingerprint(reordered)).toBe(profileFingerprint(settings));
  });
});

describe('applyProfileToQueueWorkflow', () => {
  it('changes a queue item\'s settings and its resolved FFmpeg arguments, nothing else', () => {
    const item: QueueItem['workflow'] = {
      selectedModel: null,
      filters: [],
      encoding: { ...DEFAULT_ENCODING, audioTracks: [1] },
      ffmpegArgs: resolveEncodingArgs(DEFAULT_ENCODING),
      processingFormat: 'vs.YUV420P8',
      outputFormat: 'mkv',
      videoCompareArgs: '-W',
      defaultBackend: 'tensorrt',
      numStreams: 2,
      segment: { enabled: true, startFrame: 0, endFrame: 50 },
    };
    const { workflow, missingModels } = applyProfileToQueueWorkflow(item, saved('Fast').settings, models, DEFAULT_SETTINGS);
    expect(missingModels).toEqual([]);
    expect(workflow.encoding?.simple.codec).toBe('h265');
    expect(workflow.encoding?.audioTracks).toEqual([1]);
    expect(workflow.ffmpegArgs).toBe(resolveEncodingArgs(workflow.encoding!));
    expect(workflow.numStreams).toBe(3);
    expect(workflow).not.toHaveProperty('segment');
    expect(workflow).not.toHaveProperty('videoCompareArgs');
  });
});

describe('portableProfile', () => {
  it('cuts model paths down to the model name', () => {
    const portable = portableProfile(saved('Fast'));
    expect(portable.settings.filters[0].modelPath).toBe('2x-AnimeSharp');
    expect(portable.settings.filters[1]).toEqual(project.filters[1]);
    expect(saved('Fast').settings.filters[0].modelPath).toBe('/models/2x-AnimeSharp_fp16.engine');
  });
});

describe('describeProfile', () => {
  it('sums up the enabled chain, codec and container', () => {
    expect(describeProfile(profileSettingsOf(project))).toBe('1 model, 2 filters · H.265 q18 · MKV');
    expect(describeProfile({ ...profileSettingsOf(DEFAULT_SETTINGS), outputFormat: 'mp4' })).toBe('No filters · H.264 q18 · MP4');
    const bitrate = profileSettingsOf({ ...DEFAULT_SETTINGS, encoding: { ...DEFAULT_ENCODING, simple: { ...DEFAULT_ENCODING.simple, rateControl: 'bitrate', bitrateMbps: 12 } } });
    expect(describeProfile(bitrate)).toContain('H.264 12 Mb/s');
    expect(describeProfile({ ...bitrate, encoding: { ...bitrate.encoding, mode: 'advanced' } })).toContain('custom FFmpeg');
  });
});
