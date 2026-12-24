import { expect, it, vi } from 'vitest';
import { attachVideoSource } from './video-playback';

it('attaches a late-ready video stream and retries playback when frames become available', () => {
    const video = new EventTarget() as HTMLVideoElement & { srcObject: MediaProvider | null; play: () => Promise<void> };
    video.srcObject = null;
    video.play = vi.fn().mockResolvedValue(undefined);
    const stream = {} as MediaStream;
    const detach = attachVideoSource(video, stream);
    expect(video.srcObject).toBe(stream);
    expect(video.play).toHaveBeenCalledOnce();
    video.dispatchEvent(new Event('canplay'));
    expect(video.play).toHaveBeenCalledTimes(2);
    detach();
    expect(video.srcObject).toBeNull();
});
