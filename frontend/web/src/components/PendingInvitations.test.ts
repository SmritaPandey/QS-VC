import { readFileSync } from 'node:fs';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import PendingInvitations from './PendingInvitations';

vi.mock('react-router-dom', () => ({
    useNavigate: () => vi.fn(),
}));

describe('PendingInvitations', () => {
    it('renders loading state initially during server rendering', () => {
        const markup = renderToStaticMarkup(createElement(PendingInvitations, {}));
        expect(markup).toContain('Loading invitations…');
        expect(markup).toContain('Checking for meetings you’ve been invited to.');
    });

    it('renders inline decline confirmation, error alert, and locks concurrent row actions', () => {
        const src = readFileSync(new URL('./PendingInvitations.tsx', import.meta.url), 'utf8')
            .replace(/^import .*$/gm, '')
            .replace(/const API = .*$/gm, '')
            .replace(/export interface [\s\S]*?\n\}\n/g, '')
            .replace(/interface Props [\s\S]*?\n\}\n/g, '')
            .replace(/export default function PendingInvitations/, 'function PendingInvitations');
        const js = ts.transpileModule(`${src}\nreturn PendingInvitations;`, {
            compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2020 },
        }).outputText;

        const twoInvites = [
            { id: 'inv-1', assignedRole: 'co-host', status: 'pending', createdAt: '2026-01-01', expiresAt: null, meetingCode: 'QS-AA-11', meetingTitle: 'First Sync', scheduledStart: null, scheduledEnd: null, hostName: 'Aditi' },
            { id: 'inv-2', assignedRole: 'participant', status: 'pending', createdAt: '2026-01-01', expiresAt: null, meetingCode: 'QS-BB-22', meetingTitle: 'Second Sync', scheduledStart: null, scheduledEnd: null, hostName: 'Arjun' },
        ];

        const renderWithState = (confirmDeclineId: string | null, actionLoadingId: string | null, actionError: string) => {
            const values = [twoInvites, [], false, '', actionError, confirmDeclineId, actionLoadingId];
            let idx = 0;
            const comp = new Function(
                'React', 'useState', 'useEffect', 'useCallback', 'useNavigate', 'getToken', 'ActionContents', 'API', js,
            )(
                React,
                () => [values[idx++], vi.fn()],
                vi.fn(),
                (fn: unknown) => fn,
                () => vi.fn(),
                () => 'tok',
                ({ children }: { children: React.ReactNode }) => createElement('span', {}, children),
                '',
            );
            return renderToStaticMarkup(comp({}));
        };

        const confirmMarkup = renderWithState('inv-1', null, 'The invitation could not be declined. Try again.');
        expect(confirmMarkup).toContain('role="alert"');
        expect(confirmMarkup).toContain('Confirm decline');
        expect(confirmMarkup).toContain('Keep');

        const busyMarkup = renderWithState(null, 'inv-1', '');
        const secondJoinBtnMatch = busyMarkup.match(/Second Sync[\s\S]*$/);
        expect(secondJoinBtnMatch?.[0]).toContain('disabled=""');
    });
});

