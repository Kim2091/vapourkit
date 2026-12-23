import * as fs from 'fs-extra';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => any>() }));

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (...args: any[]) => any) => handlers.set(channel, fn) },
}));
vi.mock('./logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { registerWorkflowHandlers } from './workflowHandlers';
import { authorizePath } from './pathSecurity';

const file = path.join(os.tmpdir(), `vk-workflow-test-${process.pid}.vkworkflow`);
const invoke = (channel: string, ...args: any[]) => handlers.get(channel)!({}, ...args);

const encodingSettings = {
  ffmpegArgs: '-c:v libx264 -crf 18',
  processingFormat: 'vs.YUV420P10',
  outputFormat: 'mkv',
  videoCompareArgs: '-W',
  numStreams: 2,
  segment: { enabled: false, startFrame: 0, endFrame: -1 },
};

describe('workflow encoding settings', () => {
  beforeAll(() => {
    registerWorkflowHandlers();
    authorizePath('workflow-write', file);
    authorizePath('workflow-read', file);
  });
  afterEach(async () => { await fs.remove(file); });

  it('carries the default backend through export and import', async () => {
    const workflow = { name: 'w', version: '1.0', filters: [], encodingSettings: { ...encodingSettings, defaultBackend: 'directml' } };
    expect(await invoke('export-workflow', workflow, file)).toEqual({ success: true });
    const imported = await invoke('import-workflow', file);
    expect(imported.workflow.encodingSettings.defaultBackend).toBe('directml');
  });

  it('imports a workflow saved with a UTF-8 byte order mark', async () => {
    const workflow = { name: 'w', version: '1.0', filters: [], encodingSettings };
    await invoke('export-workflow', workflow, file);
    await fs.writeFile(file, '\uFEFF' + await fs.readFile(file, 'utf8'), 'utf8');
    const imported = await invoke('import-workflow', file);
    expect(imported.success).toBe(true);
    expect(imported.workflow.name).toBe('w');
  });

  it('carries a model step\'s strength, 0 included, and leaves out one that is not valid', async () => {
    const step = (strength: unknown) => ({ name: 'AI Model', code: '', enabled: true, order: 0, filterType: 'aiModel', modelPath: 'm', strength });
    const workflow = { name: 'w', version: '1.0', filters: [0.6, 0, undefined, 7].map(step), encodingSettings };
    expect(await invoke('export-workflow', workflow, file)).toEqual({ success: true });
    const imported = await invoke('import-workflow', file);
    expect(imported.workflow.filters.map((f: { strength?: number }) => f.strength)).toEqual([0.6, 0, undefined, undefined]);
  });

  it('imports a workflow written without one', async () => {
    const workflow = { name: 'w', version: '1.0', filters: [], encodingSettings };
    await invoke('export-workflow', workflow, file);
    const imported = await invoke('import-workflow', file);
    expect(imported.workflow.encodingSettings.defaultBackend).toBeUndefined();
  });

  it('writes the mode, both halves, and the arguments older versions read', async () => {
    const encoding = {
      mode: 'advanced',
      simple: { codec: 'h265', encoder: 'nvidia', preset: 'p5', quality: 24 },
      customArgs: '-c:v libx264 -crf 18 -metadata "title=A B"',
    };
    const workflow = {
      name: 'w', version: '1.0', filters: [],
      encodingSettings: { ...encodingSettings, encoding, ffmpegArgs: encoding.customArgs },
    };
    await invoke('export-workflow', workflow, file);
    const written = require('@iarna/toml').parse(await fs.readFile(file, 'utf8')).encoding_settings;
    expect(written).toMatchObject({
      ffmpeg_args: encoding.customArgs,
      encoding_mode: 'advanced',
      custom_args: encoding.customArgs,
      simple_encoding: encoding.simple,
    });
    const imported = await invoke('import-workflow', file);
    expect(imported.workflow.encodingSettings.encoding).toEqual(encoding);
    expect(imported.workflow.encodingSettings.ffmpegArgs).toBe(encoding.customArgs);
  });

  it('migrates a file with only ffmpeg_args', async () => {
    const oldFile = (args: string) => [
      'filters = []', '[workflow]', 'name = "old"', 'version = "1.0"', '',
      '[encoding_settings]', `ffmpeg_args = "${args}"`, '',
    ].join('\n');
    await fs.writeFile(file, oldFile('-c:v libx264 -preset medium -crf 18 -vf setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709 -map_metadata 1 -movflags +faststart'));
    const imported = await invoke('import-workflow', file);
    expect(imported.workflow.encodingSettings.encoding).toMatchObject({ mode: 'simple', simple: { codec: 'h264', quality: 18 } });

    await fs.writeFile(file, oldFile('-c:v libx265 -x265-params aq-mode=3'));
    const custom = await invoke('import-workflow', file);
    expect(custom.workflow.encodingSettings.encoding)
      .toMatchObject({ mode: 'advanced', simple: { codec: 'h265' }, customArgs: '-c:v libx265 -x265-params aq-mode=3' });
  });

  it('round-trips Core Track Studio rules, external tracks, and track ordering in TOML', async () => {
    const encoding = {
      mode: 'simple' as const,
      simple: { codec: 'h264' as const, encoder: 'software' as const, preset: 'medium' as const, quality: 18 },
      customArgs: '-c:v libx264 -preset medium -crf 18 -vf setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709 -map_metadata 1',
      audioTracks: [1],
      subtitleTracks: [0],
      audioTrackRules: [
        { ordinal: 0, enabled: false, action: 'inherit' as const },
        { ordinal: 1, enabled: true, action: 'encode' as const, codec: 'opus' as const, bitrateKbps: 160, gainDb: 2.5, loudnessNorm: true, delayMs: 120, language: 'jpn', title: 'Main Audio', isDefault: true },
      ],
      subtitleTrackRules: [
        { ordinal: 0, enabled: true, forced: true, delayMs: -80, language: 'eng', title: 'Forced' },
      ],
      externalTracks: [
        { id: 'ext_1', type: 'audio' as const, path: 'C:/comm.mka', enabled: true, action: 'copy' as const, language: 'eng' },
      ],
      audioTrackOrder: ['ext:ext_1', 'src:1', 'src:0'],
      subtitleTrackOrder: ['src:0'],
    };

    const workflow = {
      name: 'tracks-test',
      version: '1.0',
      filters: [],
      encodingSettings: { ...encodingSettings, encoding, ffmpegArgs: encoding.customArgs },
    };

    expect(await invoke('export-workflow', workflow, file)).toEqual({ success: true });
    const imported = await invoke('import-workflow', file);
    expect(imported.workflow.encodingSettings.encoding).toEqual(encoding);
  });

  it('drops added tracks that are not local files when a workflow loads', async () => {
    const real = path.join(os.tmpdir(), `vk-workflow-track-${process.pid}.mka`);
    await fs.writeFile(real, 'x');
    try {
      const track = (id: string, trackPath: string, extra = {}) => ({ id, type: 'audio', path: trackPath, enabled: true, ...extra });
      const encoding = {
        mode: 'simple',
        simple: { codec: 'h264', encoder: 'cpu', preset: 'medium', quality: 18 },
        customArgs: '',
        externalTracks: [
          track('ok', real, { streamIndex: 1 }), track('gone', '/gone/dub.mka'), track('url', 'https://example.com/a.mka'),
          track('proto', 'concat:/a.mka|/b.mka'), track('dir', os.tmpdir()),
        ],
      };
      await invoke('export-workflow', { name: 'w', version: '1.0', filters: [], encodingSettings: { ...encodingSettings, encoding } }, file);
      // Saving already normalizes; write the hostile tracks into the file as a crafted workflow would.
      const TOML = require('@iarna/toml');
      const data = TOML.parse(await fs.readFile(file, 'utf8'));
      data.encoding_settings.external_tracks = encoding.externalTracks;
      await fs.writeFile(file, TOML.stringify(data));
      const imported = await invoke('import-workflow', file);
      expect(imported.workflow.encodingSettings.encoding.externalTracks.map((t: { id: string; streamIndex?: number }) => [t.id, t.streamIndex]))
        .toEqual([['ok', 1], ['gone', undefined]]);
      // Each one left out is named, with why, for the person loading it.
      const dropped: string[] = imported.workflow.droppedTracks;
      expect(dropped).toHaveLength(3);
      expect(dropped[0]).toContain('"https://example.com/a.mka" was left out: only files on this computer can be added');
      expect(dropped[1]).toContain('"concat:/a.mka|/b.mka"');
      expect(dropped[2]).toContain(`"${os.tmpdir()}" was left out: it is a folder or device`);
      expect(dropped.join(' ')).not.toContain('/gone/dub.mka');
    } finally {
      await fs.remove(real);
    }
  });
});
