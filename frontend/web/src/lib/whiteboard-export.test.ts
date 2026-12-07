import { expect, it, vi, afterEach } from 'vitest';
import { downloadWhiteboardPng, whiteboardSvg } from './whiteboard-export';

afterEach(() => { vi.unstubAllGlobals(); });

it('exports the saved drawing and readable sticky notes in a standalone image', () => {
    const svg = whiteboardSvg(
        [{ id: 's', authorId: 'a', width: 6, color: '#006d77', points: [{ x: 0.5, y: 1 }] }],
        [{ id: 'n', authorId: 'a', authorName: 'A & B', text: '<script>\nHello 🌏', color: 'blue', version: 1 }],
        text => text.length * 10,
    );
    expect(svg).toContain('points="500,650"');
    expect(svg).toContain('A &amp; B');
    expect(svg).toContain('&lt;script&gt;');
    expect(svg).toContain('Hello 🌏');
    expect(svg).not.toContain('<script>');
    expect(svg).toContain('y="662"');
});

it('rasterizes whiteboard SVG into a high-DPI PNG download', async () => {
    const linkClick = vi.fn();
    const fillRect = vi.fn();
    const drawImage = vi.fn();
    const measureText = vi.fn((text: string) => ({ width: text.length * 9 }));
    const ctx = { font: '', fillStyle: '', fillRect, drawImage, measureText };
    const link = { href: '', download: '', click: linkClick, remove: vi.fn() };
    vi.stubGlobal('document', {
        createElement: vi.fn((tag: string) => tag === 'canvas'
            ? { width: 0, height: 0, getContext: () => ctx, toBlob: (cb: (b: Blob) => void) => cb(new Blob(['png'], { type: 'image/png' })) }
            : link),
        body: { append: vi.fn() },
    });
    vi.stubGlobal('Image', class {
        onload: (() => void) | null = null;
        set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    });
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:mock');
    URL.revokeObjectURL = vi.fn();
    try {
        await downloadWhiteboardPng(
            [{ id: 's', authorId: 'a', width: 4, color: '#102a43', points: [{ x: 0.1, y: 0.2 }, { x: 0.8, y: 0.8 }] }],
            [],
        );
        expect(drawImage).toHaveBeenCalledOnce();
        expect(link.download).toBe('QS-VC-whiteboard.png');
        expect(linkClick).toHaveBeenCalledOnce();
    } finally {
        URL.createObjectURL = origCreateObjectURL;
        URL.revokeObjectURL = origRevokeObjectURL;
    }
});
