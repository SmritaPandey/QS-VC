import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import AdminSpatialStage from '../components/AdminSpatialStage';
import { PlanDistributionCard, PlatformTelemetryCard, QuarterlyFinanceChart, StatusDonutChart } from '../components/AdminInteractiveCharts';
import { csv } from '../lib/activity-reports';

it('renders the interactive 3D quarterly stage and synchronized scrubber controls cleanly', () => {
    const html = renderToStaticMarkup(
        <AdminSpatialStage
            quarters={[
                { quarter: '2026 Q1', meetingsCreated: 120, accessTermsUpdated: 4, installerDownloads: 22, desktopAppActivations: 15 },
                { quarter: '2026 Q2', meetingsCreated: 240, accessTermsUpdated: 9, installerDownloads: 38, desktopAppActivations: 28 },
            ]}
            metric="meetingsCreated"
            onMetricChange={() => {}}
        />,
    );
    expect(html).toContain('Activity by quarter');
    expect(html).toContain('3D Stage');
    expect(html).toContain('2D Bars');
    expect(html).toContain('2026 Q1');
    expect(html).toContain('2026 Q2');
});

it('renders interactive donut, plan distribution, platform telemetry, and financial charts without crashing', () => {
    const html = renderToStaticMarkup(
        <MemoryRouter>
            <StatusDonutChart
                statuses={[
                    { status: 'ended', count: 80 },
                    { status: 'scheduled', count: 20 },
                ]}
                scheduledMeetings={20}
                recurringMeetingRecords={5}
                webinars={2}
            />
            <PlanDistributionCard
                plans={[{ plan: 'Enterprise', organisations: 4, activeOrganisations: 4 }]}
                activeSeats={12}
                totalSeats={15}
                hosted={true}
            />
            <PlatformTelemetryCard
                downloads={{ windows: 10, 'macos-arm64': 8 }}
                activations={[{ platform: 'win32', architecture: 'x64', count: 7 }]}
            />
            <QuarterlyFinanceChart
                quarters={[{ quarter: '2026 Q1', financials: [{ currency: 'INR', revenue: '1000', expenses: '300', net: '700' }] }]}
                currency="INR"
                formatMoney={(v, c) => `${c} ${v}`}
            />
        </MemoryRouter>,
    );
    expect(html).toContain('Meeting record status');
    expect(html).toContain('Assigned plans by organisation');
    expect(html).toContain('Desktop &amp; installer telemetry');
    expect(html).toContain('Quarterly Revenue vs. Expenses (INR)');
});

it('escapes formula prefixes when building spreadsheet CSV exports', () => {
    const text = csv([
        ['Name', 'Email'],
        ['=cmd|calc', 'user@example.com'],
    ]);
    expect(text).toContain(`"'=cmd|calc","user@example.com"`);
});
