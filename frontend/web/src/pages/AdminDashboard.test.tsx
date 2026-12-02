import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import AdminSpatialStage from '../components/AdminSpatialStage';
import { PlanDistributionCard, PlatformTelemetryCard, QuarterlyFinanceChart, StatusDonutChart } from '../components/AdminInteractiveCharts';
import AdminMeetingControls from '../components/AdminMeetingControls';
import DownloadLeads from '../components/DownloadLeads';
import OrganisationBranding from '../components/OrganisationBranding';
import PeopleLinkImport from '../components/PeopleLinkImport';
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

it('handles empty and zero quarterly spatial data gracefully', () => {
    const emptyHtml = renderToStaticMarkup(
        <AdminSpatialStage quarters={[]} metric="meetingsCreated" onMetricChange={() => {}} />,
    );
    expect(emptyHtml).toContain('No quarter data');
    expect(emptyHtml).toContain('No quarterly data recorded');

    const zeroHtml = renderToStaticMarkup(
        <AdminSpatialStage
            quarters={[
                { quarter: '2026 Q1', meetingsCreated: 0, accessTermsUpdated: 0, installerDownloads: 0, desktopAppActivations: 0 },
            ]}
            metric="meetingsCreated"
            onMetricChange={() => {}}
        />,
    );
    expect(zeroHtml).toContain('2026 Q1');
});

it('renders interactive donut, plan distribution, platform telemetry, and financial charts cleanly', () => {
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

it('renders empty chart states and Admin subpanels safely in SSR/node environments', () => {
    const html = renderToStaticMarkup(
        <MemoryRouter>
            <StatusDonutChart statuses={[]} scheduledMeetings={0} recurringMeetingRecords={0} webinars={0} />
            <PlanDistributionCard plans={[]} activeSeats={0} totalSeats={0} hosted={false} />
            <QuarterlyFinanceChart quarters={[{ quarter: '2026 Q1', financials: [] }]} currency="USD" formatMoney={(v, c) => `${c} ${v}`} />
            <AdminMeetingControls />
            <DownloadLeads />
            <OrganisationBranding />
            <PeopleLinkImport existing={[]} loading={false} onImport={async () => false} />
        </MemoryRouter>,
    );
    expect(html).toContain('No meeting records yet.');
    expect(html).toContain('No plans are assigned.');
    expect(html).toContain('Live conferences');
    expect(html).toContain('Live follow-up queue');
    expect(html).toContain('Organisation branding');
});

it('escapes formula prefixes, leading control chars, nulls, and embedded quotes in CSV exports', () => {
    const text = csv([
        ['Name', 'Formula', 'Padded', 'Tab', 'Quoted', 'Empty'],
        ['Alice', '=cmd|calc', ' +1+1', '\tSUM(A1)', 'He said "hi"', null],
    ]);
    expect(text).toContain(`"Alice","'=cmd|calc","' +1+1","'\tSUM(A1)","He said ""hi""",""`);
});
