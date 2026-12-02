# QS-VC enterprise tenancy and deployment

**Status:** Proposed architecture. Acceptance covers enterprise onboarding (A1), tenant administration and isolation (A2), meeting analytics (A3), and Cloud, Intranet and Hybrid operation (A4). This design extends the existing meeting engine and preserves personal accounts and existing deployment entry points.

## Using the first implementation

- Platform operators open `/admin` and choose **Enterprises**. Create an Online tenant on Cloud or an Intranet tenant on the appliance. Copy the first-owner invitation and send it privately. Invites expire after 48 hours and can be replaced if the first owner has yet to activate.
- Owners open `/enterprise` to manage members and read analytics for that installation. Deactivation invalidates stored sessions and preserves history. The analytics show recorded occurrences, participant connections and participant minutes from session reports. They cover 7, 30 or 90 UTC days and support CSV export.
- **Hybrid** currently uses manual setup. Create a Hybrid enterprise on both systems using the same organisation ID and the other system’s HTTPS address. Set a seat allocation and activate an owner on each. The dashboard gives members an explicit choice of workspace. Sign-in, accounts, policies and analytics are independent. The appliance link requires the organisation network. Automated installation identity, shared policy and revocation, and opt-in aggregate sync remain future work.
- Signed-in users open **Plan and system access** from the meetings account menu. This page identifies the current server profile and effective plan and shows the controls the server permits.
- Public-exposure on-premises installations keep administration on the configured private LAN/VPN ranges. See the [installer configuration](../deploy/vc-onprem/installer/README.md#local-administration-when-meetings-are-public).

The sections below describe the full target architecture.

## Repository baseline

| Existing QS-VC capability | Design consequence |
| --- | --- |
| Tenant and user tables, tenant-scoped meeting data and RLS ([initial schema](../db/migrations/001_initial_schema.sql), [database roles](../docs/PRODUCTION_DATABASE_ROLES.md)) | Extend the tenant model. Narrow the broader Auth sign-in lookup before shared Cloud enterprise rollout. |
| Verified domains, Keycloak-backed enterprise SSO and active sessions ([SSO](../docs/ENTERPRISE_SSO.md), [sessions](../services/auth/src/sessions.ts)) | Reuse identity and session infrastructure. Add explicit provisioning policy and organization permissions. |
| React admin route and Meeting analytics endpoint ([App](../frontend/web/src/App.tsx), [Meeting](../services/meeting/src/index.ts)) | Preserve current routes. Current analytics count meeting records and link creation by quarter. Actual usage needs lifecycle data. |
| Node services, mediasoup, PostgreSQL and Redis ([stack](../README.md)) | Extend current services and start analytics with PostgreSQL. |
| Signed Linux offline installer and process-level deployment settings ([installer](../deploy/vc-onprem/README.md), [mode detection](../services/auth/src/admin-deployment.ts)) | Extend the appliance. Keep network exposure settings independent of per-enterprise entitlements. |

The earlier [deployment comparison](14_deployment_modes_comparison.md) describes potential media topologies. This design defines the proposed first Hybrid release and its data boundaries.

## A1. Provision an enterprise

Add platform operations for creating enterprises, sending the first-owner invitation, registering installations, and viewing provisioning progress. The tenant record carries its stable ID, mode, plan, seat and concurrency entitlements, feature policy, cloud region where applicable, and license term where applicable. Keep installation records separate so an organization can replace an appliance or add one without changing tenant IDs. Store desired policy and applied revisions for each connected installation.

- **Cloud** provisions a tenant in its assigned region, then sends an expiring, single-use owner invite tied to the tenant and intended email.
- **Intranet** issues a signed entitlement and bootstrap package. The local installer creates the tenant and presents a single-use local owner activation path. Enable local mail if available. The appliance verifies renewals offline using the embedded public verification key.
- **Hybrid** provisions the Cloud tenant and uses a separate expiring, single-use pairing credential scoped to one tenant and installation. The appliance generates its key locally and exchanges the credential for a renewable installation identity. Owner activation and appliance pairing have separate states.

Use a provisioning request ID to make retries safe. Track tenant states (pending, active, suspended) and installation states (pending, connected, stale, revoked) independently. Show failed steps and retry them without creating another tenant or owner. Require explicit migration for mode or region changes after activation. Record changes to entitlements and deployment policy in the operator audit trail.

## A2. Enterprise workspace

Give administrators a separate organization workspace at a proposed `/enterprise` route on Cloud and the appliance. Preserve `/admin` and derive the active organization from the authenticated session. If accounts support multiple organizations in the future, verify membership again when switching and issue a new scoped session.

| Area | Admin tasks |
| --- | --- |
| Overview | See seats, meeting activity, deployment mode and local installation status. Show whether figures cover Cloud, Intranet, or both, with last refresh time. |
| People | Invite, resend, revoke invitations, change authorized roles, deactivate and restore accounts. Show occupied seats, seat limits and a pending-invites filter. |
| Analytics | Filter periods and data sources, inspect usage and quality, export tenant-scoped CSV. |
| Settings and audit | Set guest, recording and retention policies, configure SSO, inspect admin actions. Hybrid exposes permitted sync settings and last successful sync. |

Role permissions live on the server. Owners control administrators, SSO, deployment settings and ownership transfer. Admins manage ordinary members, meetings and permitted reports. Managers gain analytics only for assigned groups when group support ships. Members retain meeting access. Platform operators have separate permissions for provisioning, entitlements and installation status. Audit any separately authorized support access. Preserve at least one active owner.

Proposed APIs under `/api/enterprise` include `/members`, `/invitations`, `/policies`, `/analytics`, `/audit` and `/installations`. Keep platform provisioning under the existing operator authorization boundary. Return 403 for unavailable organization actions, 404 for unknown scoped resources, 409 for conflicts such as seat exhaustion or last-owner removal. Treat mutations as idempotent where retried. Use pagination and bounded time ranges.

- Use tenant-scoped keys and foreign keys, tenant filters on application queries, and forced PostgreSQL RLS with transaction-local tenant context on tenant-facing roles. Keep migration credentials out of services. Narrow pre-tenant identity lookup behind a purpose-specific interface. Verify isolation for recordings, Redis keys, exports, signed URLs, room tokens and background jobs.
- Make invitation acceptance, active-seat allocation and audit recording transactional. Recheck verified identity and policy at acceptance. Route just-in-time SSO through the same seat and admission rules. CSV imports use a preview and per-row outcomes. Add SCIM once source-of-truth ownership and deactivation behavior are defined.
- Deactivate instead of deleting membership history. Revoke every existing session, block new joins and propagate removal to live signaling so affected connections can be closed. Verify that reconnects and cached credentials cannot restore access. In Hybrid, report remote application separately. The architecture cannot promise immediate cross-network revocation during a partition.
- Display pending, empty, stale, forbidden and retry states. Give destructive controls a named account and impact summary, including any pending remote revocation. Use keyboard-accessible tables and provide tabular data alongside charts.

## A3. Measure actual meetings

Start with a PostgreSQL outbox and daily rollups. Write lifecycle events with authoritative state changes where transactional. Ingest participation events with stable IDs, and keep quality samples on a bounded ingest path. Include tenant, environment/installation, meeting, occurrence, event ID, UTC event time and schema version. Workers deduplicate replays and reconcile late data. Quarantine invalid records with redacted diagnostics. Keep raw event retention separate from rollup and export retention.

Count distinct occurrences that actually started, using the UTC start date for daily buckets. Reuse one occurrence ID across reconnects and issue a new one when the same room is used for a later meeting. Existing [session reports](../db/migrations/035_vc_session_reports.sql) distinguish meeting and session IDs. Evaluate their existing participation and quality data before adding producers, and choose one authoritative source per metric to avoid double counting. Count duration only when authoritative start and end times are present, and surface incomplete sessions separately. Compute attendance from distinct participants per started meeting with observed participation. Compute active-organization-member counts by deduplicating authenticated members inside the same data boundary. Derive peak concurrency from timestamped overlapping sessions and report quality only when sampling coverage is available. Show time zone, date range, freshness and coverage. Treat missing measurements as unavailable. Keep historic link counts labeled as link counts.

The first release can show meetings held, duration and attendance where instrumented, seats and existing scheduling totals. Add department adoption, peak usage, jitter, packet loss and bitrate as data becomes available. Keep site-specific distinct counts and peaks separate in Hybrid because adding them would misstate organization-wide figures. Allow CSV first. Add PDF, scheduled reports and dedicated analytics infrastructure after report load and operational needs are measured.

## A4. Run the same product in three modes

| Mode | Meeting placement | Administration and data |
| --- | --- | --- |
| Online / Cloud | Cloud signaling, SFU, TURN and feature services | Hosted organization workspace. Tenant data and recording storage use the selected supported region. |
| Intranet / On-Premises | Local signaling, SFU, storage and identity. LAN or private VPN reachability. | Local organization workspace and analytics. Local mail or bootstrap for invitations. Offline verification and update import. |
| Hybrid / Cloud + Intranet | Choose Cloud or Intranet when scheduling, constrained by entitlement, policy and deployment readiness. Persist the decision before issuing join URLs and credentials. | Cloud workspace manages shared provisioning and policy. Local workspace provides local operations and raw analytics. Optional Cloud view includes approved local aggregate summaries. |

The first Hybrid release places an entire meeting in one environment. Provide distinct online and private scheduler and join origins. The Cloud workspace links to the configured private workspace for private scheduling. The browser must reach that origin over LAN or VPN. The private Meeting service validates availability and creates the meeting, then issues private join credentials. The Cloud Meeting service does the same for online placement. If the private origin cannot be reached, show how to connect and keep Cloud scheduling a separate explicit action. For a private meeting, guests need approved private network access. For an online meeting, apply Cloud recording, retention and guest policies. Internal room or site failure returns an actionable unavailable state. A host may create a new Cloud meeting when policy permits. Mid-call migration and cross-SFU guest cascading are separate designs with their own data-transfer review.

Use outbound HTTPS with mutual TLS for the on-premises agent. Bind installation identity to tenant and permitted operations. Cloud is authoritative for shared entitlement, approved policy and Cloud memberships. The appliance is authoritative for local meeting placement execution, local membership state and raw data. A connected organization can use the same enterprise IdP where reachable, with identities linked using verified issuer and subject rather than email. Use explicitly assigned local memberships for offline operation. Cloud membership commands for linked local identities carry a version and require acknowledgement. Display pending or failed commands and prevent stale reactivation. Local suspension takes effect immediately and wins until explicitly lifted locally. Within the signed entitlement and configured offline window, local meetings can continue with last applied policy during an outage. Define expiry handling before pilot and provide an explicit session/access policy for offline deployments.

Allocate seats and simultaneous meetings per environment and installation from the enterprise entitlement. One person with memberships in both environments consumes capacity in each allocation. Each environment enforces its limits locally and displays scoped counts. During disconnection the appliance cannot raise its allocation. Capacity transfers require acknowledgement that the previous allocation was reduced, or expiry of that allocation, before granting additional capacity elsewhere.

Local analytics sync defaults off. Use an allowlisted aggregate batch keyed by installation, UTC bucket and schema version with monotonic revisions. Retries replace the same bucket revision idempotently. Export only opted-in counts, durations and approved quality summaries, suppress small cohorts, and exclude recordings, transcripts, user identifiers, raw logs and per-meeting records. Cloud still holds provisioning and permitted policy metadata even with analytics sync disabled. Validate destination and region during enrollment, display freshness and gaps, and define retention and deletion for previously synced aggregates. Agent control connectivity does not provide browser or media connectivity. Validate HTTPS, DNS, TLS trust, time sync, firewall rules, SFU/TURN reachability, locally bundled assets, IdP availability and backup restoration per environment.

## Delivery gates

| Phase | Deliverable and verification |
| --- | --- |
| 1. Cloud pilot | Provision two test enterprises, accept first-owner invites, manage a member, exercise invite replay and concurrent last-seat acceptance, and verify access denial across organizations using production-equivalent service credentials. Verify tenant roles cannot gain platform permissions through the legacy admin routes or acquire room privileges through a role collision. Confirm historical data and personal accounts survive migration. |
| 2. Analytics | Compare known meeting fixtures to the dashboard and CSV. Verify timezone boundaries, repeated use of the same room, reconnects, duplicate and late events, partial data, export authorization and matched history across deactivation. Load-test realistic date ranges. |
| 3. Intranet | Upgrade the signed appliance and test clean install, first-owner activation, license renewal, local SSO, a full LAN meeting, analytics, backup and restore with external access blocked. |
| 4. Hybrid | Pair two independent installations and verify tenant binding, both meeting placements, outage behavior, delayed revocation, re-pairing, analytics opt-out and allowed aggregate payloads. Verify approved online meetings require their own placement decision. Under network disconnection, independently fill each environment’s allocation and confirm neither can exceed its assigned seats or concurrency. |

Use additive migrations and backfill only from verified tenant ownership. Preserve legacy route and entitlement behavior during migration, report ambiguous ownership for operator review, and validate authorization before switching traffic. Pilot by tenant with a feature flag. Exercise backup restore before risky transitions. Roll back the UI or feature flag first, keeping revocations and audit records. Stop if older binaries cannot respect new authorization rules. Final sizing, cloud regions, identity provider, data retention and offline grace values require a pilot environment and customer policy.
