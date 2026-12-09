import { describe, expect, it } from 'vitest';
import { timelineTrackRows, trackAreaHeightFor } from './timelineTracks';
import { DEFAULT_ENCODING } from '../../electron/encodingSettings';
import type { EncodingSettings, VideoInfo } from '../electron.d';

describe('the height of the timeline\'s track rows', () => {
  const limits = { min: 84, max: 380 };

  it('fits a few rows exactly', () => {
    expect(trackAreaHeightFor({ custom: null, content: 140, windowHeight: 900, ...limits })).toBe(140);
  });

  it('stops at a share of the window, so many tracks scroll instead of pushing the preview out', () => {
    expect(trackAreaHeightFor({ custom: null, content: 420, windowHeight: 720, ...limits })).toBe(216);
    expect(trackAreaHeightFor({ custom: null, content: 420, windowHeight: 620, ...limits })).toBe(186);
    expect(trackAreaHeightFor({ custom: null, content: 900, windowHeight: 2000, ...limits })).toBe(380);
    expect(trackAreaHeightFor({ custom: null, content: 420, windowHeight: 200, ...limits })).toBe(84);
  });

  it('keeps a dragged height, within half the window', () => {
    expect(trackAreaHeightFor({ custom: 300, content: 140, windowHeight: 900, ...limits })).toBe(300);
    expect(trackAreaHeightFor({ custom: 380, content: 140, windowHeight: 620, ...limits })).toBe(310);
    expect(trackAreaHeightFor({ custom: 50, content: 140, windowHeight: 900, ...limits })).toBe(84);
  });
});

describe('the timeline rows of an added file', () => {
  it('draws each audio row from its own stream of the file', () => {
    const video = { path: '/m/show.mkv', tracks: [] } as unknown as VideoInfo;
    const encoding: EncodingSettings = {
      ...DEFAULT_ENCODING,
      externalTracks: [
        { id: 'a0', type: 'audio', path: '/m/show.mka', streamIndex: 0, enabled: true, language: 'eng', title: 'English Enhanced' },
        { id: 'a2', type: 'audio', path: '/m/show.mka', streamIndex: 2, enabled: true, language: 'eng', title: 'Commentary' },
        { id: 'old', type: 'audio', path: '/m/old.flac', enabled: true },
      ],
    };
    const rows = timelineTrackRows(video, encoding);
    expect(rows.audio.map(row => [row.externalPath, row.externalStream])).toEqual([
      ['/m/show.mka', 0],
      ['/m/show.mka', 2],
      ['/m/old.flac', 0],
    ]);
  });
});
