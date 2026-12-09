import { readFileSync } from 'node:fs';
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import ts from 'typescript';

// Execute the actual effect with controlled hooks; no browser/network setup is needed.
const source = ts.createSourceFile('MeetingToast.tsx', readFileSync(new URL('./MeetingToast.tsx', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declaration = source.statements.find(ts.isFunctionDeclaration)!;
const js = ts.transpileModule(declaration.getText(source).replace('export default ', '') + '\nreturn MeetingToast;', { compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2020 } }).outputText;
function mountToast(hovered = false, focused = false) {
    const states = [hovered, focused];
    let cleanup: (() => void) | undefined;
    const component = new Function('React', 'useState', 'useRef', 'useEffect', 'window', js)(React,
        () => [states.shift(), vi.fn()], (initial: unknown) => ({ current: initial }), (effect: () => (() => void) | undefined) => { cleanup = effect(); }, globalThis);
    const dismiss = vi.fn();
    component({ children: 'Camera is off', onDismiss: dismiss, duration: 6000 });
    return { dismiss, unmount: () => cleanup?.() };
}
afterEach(() => vi.useRealTimers());
it('dismisses ordinary feedback after six seconds and cancels its timer on unmount', () => {
    vi.useFakeTimers();
    const toast = mountToast();
    vi.advanceTimersByTime(5999); expect(toast.dismiss).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); expect(toast.dismiss).toHaveBeenCalledOnce();
    const removed = mountToast(); removed.unmount(); vi.advanceTimersByTime(6000);
    expect(removed.dismiss).not.toHaveBeenCalled();
});
it.each([[true, false], [false, true]])('keeps a notification available while hovered=%s focused=%s', (hovered, focused) => {
    vi.useFakeTimers(); const toast = mountToast(hovered, focused);
    vi.advanceTimersByTime(12000); expect(toast.dismiss).not.toHaveBeenCalled();
});

it('keeps a dismissed connection notice hidden for the same episode, including when opening details', () => {
    const declaration = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'ConnectionNotice')!;
    const body = ts.transpileModule(declaration.getText(source).replace('export ', '') + '\nreturn ConnectionNotice;', { compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2020 } }).outputText;
    let dismissed = false;
    const render = new Function('React', 'MeetingToast', 'useState', body)(
        React, 'toast', () => [dismissed, (value: boolean) => { dismissed = value; }],
    );
    const onDismiss = vi.fn();
    const props = { message: 'Video quality is reduced because of a weak connection.', onOpenQuality: vi.fn(), onDismiss };
    const rendered = render(props);
    expect(rendered.props.duration).toBe(4500);
    rendered.props.onDismiss();
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(render(props)).toBeNull();
    dismissed = false; // A new episode mounts under a new key.
    render(props).props.children[1].props.onClick();
    expect(props.onOpenQuality).toHaveBeenCalledOnce();
    expect(render(props)).toBeNull();
});
