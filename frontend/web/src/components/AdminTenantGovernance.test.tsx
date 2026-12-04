import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { AdminBusinessDirectory, AdminEnterpriseDirectory } from './AdminTenantGovernance';
import { BusinessWorkspace } from '../pages/BusinessWorkspace';
import { EnterpriseWorkspace } from '../pages/EnterpriseWorkspace';
import { InteractiveDailyChart, PeakHoursHistogram, SeatMeter } from './GovernanceUi';

describe('Distinct Business, Enterprise, and Super Admin Governance UIs', () => {
    it('renders distinct Business Team Studio and Enterprise Control Console views cleanly', () => {
        const businessHtml = renderToStaticMarkup(
            <MemoryRouter>
                <BusinessWorkspace />
            </MemoryRouter>,
        );
        const enterpriseHtml = renderToStaticMarkup(
            <MemoryRouter>
                <EnterpriseWorkspace />
            </MemoryRouter>,
        );

        expect(businessHtml).toContain('Business Team Console');
        expect(businessHtml).not.toContain('Enterprise Control Console');
        expect(enterpriseHtml).toContain('Enterprise Control Console');
        expect(enterpriseHtml).not.toContain('Business Team Console');
    });

    it('renders Super Admin Enterprise Tenants & Business Teams CRUD consoles cleanly', () => {
        const entAdminHtml = renderToStaticMarkup(<AdminEnterpriseDirectory />);
        const bizAdminHtml = renderToStaticMarkup(<AdminBusinessDirectory />);

        expect(entAdminHtml).toContain('Enterprise tenants &amp; deployment modes');
        expect(entAdminHtml).toContain('+ Provision enterprise tenant');
        expect(bizAdminHtml).toContain('Main Business Admins &amp; team seats');
        expect(bizAdminHtml).toContain('+ Add Main Business Admin');
    });

    it('renders interactive seat meters, daily SVG charts, and peak-hour histograms safely', () => {
        const html = renderToStaticMarkup(
            <>
                <SeatMeter used={14} reserved={2} limit={25} />
                <InteractiveDailyChart
                    title="Daily Activity"
                    points={[
                        { day: '2026-12-01', meetings: 5, secondaryValue: 180, secondaryLabel: 'mins' },
                        { day: '2026-12-02', meetings: 9, secondaryValue: 310, secondaryLabel: 'mins' },
                    ]}
                />
                <PeakHoursHistogram
                    buckets={Array.from({ length: 24 }, (_, hour) => ({ hour, meetings: hour === 10 ? 7 : 1 }))}
                />
            </>,
        );

        expect(html).toContain('14 active');
        expect(html).toContain('2 pending invites');
        expect(html).toContain('9 available of 25 seats');
        expect(html).toContain('Daily Activity');
        expect(html).toContain('Peak activity window');
    });

    it('renders PlanWorkspace upgrade/console navigation cards without errors', async () => {
        const { default: PlanWorkspace } = await import('../pages/PlanWorkspace');
        const html = renderToStaticMarkup(
            <MemoryRouter>
                <PlanWorkspace />
            </MemoryRouter>,
        );
        expect(html).toContain('Plan and workspace consoles');
        expect(html).toContain('Dedicated Dashboards');
    });
});
