import { describe, expect, it } from 'vitest';
import { timelineTrackRows } from './timelineTracks';
import { DEFAULT_ENCODING } from '../../electron/encodingSettings';
import type { EncodingSettings, VideoInfo } from '../electron.d';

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
