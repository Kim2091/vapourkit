import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { createDecodeLanes, frameDecodeArgs, frameDecodeMime } from './frameDecodeArgs';

describe('frameDecodeArgs', () => {
  it('seeks a draft exactly like the exact frame, before the input', () => {
    const exact = frameDecodeArgs('/v.mkv', 12.3456789);
    const draft = frameDecodeArgs('/v.mkv', 12.3456789, 1280);
    const seekPart = ['-v', 'error', '-ss', '12.345679', '-i', '/v.mkv', '-map', '0:v:0', '-frames:v', '1'];
    expect(exact.slice(0, seekPart.length)).toEqual(seekPart);
    expect(draft.slice(0, seekPart.length)).toEqual(seekPart);
  });

  it('keeps the exact frame lossless at the source size', () => {
    const args = frameDecodeArgs('/v.mkv', 1);
    expect(args).toContain('png');
    expect(args).toContain('rgb24');
    expect(args.join(' ')).not.toContain('scale=');
    expect(frameDecodeMime()).toBe('image/png');
  });

  it('makes a draft a JPEG no wider than asked, never scaled up', () => {
    const args = frameDecodeArgs('/v.mkv', 1, 1281);
    expect(args[args.indexOf('-vf') + 1]).toBe("scale='min(iw,1282)':-2:flags=bilinear");
    expect(args).toContain('mjpeg');
    expect(frameDecodeMime(1280)).toBe('image/jpeg');
  });
});

class FakeProc extends EventEmitter {
  kill = vi.fn(() => { this.emit('close'); return true; });
}

describe('createDecodeLanes', () => {
  it('stops the previous decode on a lane when a newer one starts', () => {
    const lanes = createDecodeLanes();
    const first = lanes.begin('stage');
    const a = new FakeProc();
    first.started(a);
    const second = lanes.begin('stage');
    expect(first.superseded()).toBe(true);
    expect(second.superseded()).toBe(false);
    const b = new FakeProc();
    second.started(b);
    expect(a.kill).toHaveBeenCalledWith('SIGKILL');
    expect(b.kill).not.toHaveBeenCalled();
  });

  it('does not stop a decode that already finished', () => {
    const lanes = createDecodeLanes();
    const a = new FakeProc();
    lanes.begin('stage').started(a);
    a.emit('close');
    lanes.begin('stage').started(new FakeProc());
    expect(a.kill).not.toHaveBeenCalled();
  });

  it('leaves other lanes and lane-less requests alone', () => {
    const lanes = createDecodeLanes();
    const a = new FakeProc();
    const free = lanes.begin();
    free.started(a);
    const other = new FakeProc();
    lanes.begin('other').started(other);
    lanes.begin('stage').started(new FakeProc());
    lanes.begin();
    expect(free.superseded()).toBe(false);
    expect(a.kill).not.toHaveBeenCalled();
    expect(other.kill).not.toHaveBeenCalled();
  });
});
