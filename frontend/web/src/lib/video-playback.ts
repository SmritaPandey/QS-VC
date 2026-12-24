export function attachVideoSource(video: HTMLVideoElement, source: MediaStream | null): () => void {
    video.srcObject = source;
    const play = () => {
        if (source && video.srcObject === source) void video.play().catch(() => {});
    };
    video.addEventListener('loadedmetadata', play);
    video.addEventListener('canplay', play);
    play();
    return () => {
        video.removeEventListener('loadedmetadata', play);
        video.removeEventListener('canplay', play);
        if (video.srcObject === source) video.srcObject = null;
    };
}
