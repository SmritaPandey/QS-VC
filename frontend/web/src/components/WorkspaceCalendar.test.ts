import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import RECORDING_STORAGE_GIB from '../../../../shared/recording-storage-gib.json';
import WorkspaceCalendar from './WorkspaceCalendar';
import PlanAccessExplorer, { PLAN_CATEGORIES } from './PlanAccessExplorer';

describe('WorkspaceCalendar and PlanAccessExplorer', () => {
    it('renders organizer week grid, meeting kind badges, and format filters', () => {
        const html = renderToStaticMarkup(createElement(MemoryRouter, {}, createElement(WorkspaceCalendar, {
            meetings: [
                {
                    id: 'm-1',
                    meetingCode: 'TEAM-01',
                    title: 'Architecture Weekly',
                    type: 'scheduled',
                    meetingKind: 'team',
                    e2eeRequired: true,
                    status: 'waiting',
                    scheduledStart: '2026-12-10T10:00:00.000Z',
                    scheduledEnd: '2026-12-10T11:00:00.000Z',
                    createdAt: '2026-12-10T09:00:00.000Z',
                    isHost: true,
                    canCancel: true,
                },
                {
                    id: 'm-2',
                    meetingCode: 'WEB-99',
                    title: 'PQC Town Hall',
                    type: 'scheduled',
                    meetingKind: 'town_hall',
                    e2eeRequired: false,
                    status: 'waiting',
                    scheduledStart: '2026-12-10T14:00:00.000Z',
                    scheduledEnd: '2026-12-10T15:00:00.000Z',
                    createdAt: '2026-12-10T09:00:00.000Z',
                    isHost: true,
                },
            ],
            selected: new Date('2026-12-10T10:00:00.000Z'),
            onSelectDate: vi.fn(),
            loading: false,
            error: '',
            offset: 0,
            hasMore: false,
            onLoadMore: vi.fn(),
            organisationView: false,
            onRefresh: vi.fn(),
            onExpired: vi.fn(),
        })));

        expect(html).toContain('Architecture Weekly');
        expect(html).toContain('PQC Town Hall');
        expect(html).toContain('TEAM-01');
        expect(html).toContain('WEB-99');
        expect(html).toContain('Strict E2EE');
        expect(html).toContain('Service-enabled');
        expect(html).toContain('Calendar layout view');
        expect(html).toContain('/schedule?date=2026-12-10');
        expect(html).not.toContain('class="workspace-week"');
    });

    it('caps dense week day columns with a show-more toggle', () => {
        const denseMeetings = Array.from({ length: 6 }, (_, idx) => ({
            id: `dense-${idx}`,
            meetingCode: `DN-${idx}`,
            title: `Standup ${idx}`,
            type: 'scheduled',
            meetingKind: 'team' as const,
            status: 'waiting',
            scheduledStart: `2026-12-10T0${idx + 1}:00:00.000Z`,
            createdAt: '2026-12-10T00:00:00.000Z',
        }));
        const html = renderToStaticMarkup(createElement(MemoryRouter, {}, createElement(WorkspaceCalendar, {
            meetings: denseMeetings,
            selected: new Date('2026-12-10T10:00:00.000Z'),
            onSelectDate: vi.fn(),
            loading: false,
            error: '',
            offset: 0,
            hasMore: false,
            onLoadMore: vi.fn(),
            organisationView: false,
            onRefresh: vi.fn(),
            onExpired: vi.fn(),
        })));
        const weekGridHtml = html.split('class="workspace-schedule"')[0];
        expect(weekGridHtml).toContain('Standup 0');
        expect(weekGridHtml).toContain('Standup 3');
        expect(weekGridHtml).not.toContain('Standup 4');
        expect(weekGridHtml).toContain('+2 more');
        expect(html).toContain('Standup 5');
    });

    it('aligns PlanAccessExplorer categories with shared storage quotas and plan tiers', () => {
        for (const tier of ['basic', 'starter', 'pro', 'business', 'enterprise'] as const) {
            const found = PLAN_CATEGORIES.find(c => c.key === tier);
            expect(found?.storageLabel).toContain(`${RECORDING_STORAGE_GIB[tier]} GiB`);
        }

        const html = renderToStaticMarkup(createElement(MemoryRouter, {}, createElement(PlanAccessExplorer, {
            rawPlan: 'starter',
            verified: true,
            isAdmin: false,
            canManagePlan: true,
            onLaunchFormat: vi.fn(),
            onScheduleFormat: vi.fn(),
        })));
        expect(html).toContain('Starter');
        expect(html).toContain(`${RECORDING_STORAGE_GIB.starter} GiB cloud recording storage`);
        expect(html).not.toContain('Compare plans');
        expect(html).not.toContain('Manage plan');
    });
});
