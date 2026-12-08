# VAPT by source-code review: December 2026

**Confidential: contains exploitable detail. Share only with people who operate or fix QS-VC.**

| | |
|---|---|
| Date | 8 December 2026 |
| Scope | Whole repository at `167a035`: auth, meeting, signaling, SFU, recording, MCU scaffold, poly-bridge (SIP/H.323), shared libraries, database migrations, web client, Electron client, Compose stacks, the on-prem `.run` installer and `qsvc` CLI, Caddy/nginx configuration and CI workflows |
| Method | White-box review of trust boundaries, authentication, authorisation, input handling, secrets, crypto use, deployment configuration and supply chain. `npm audit` on every production lock file. Full unit suite run after fixes |
| Not done | Dynamic testing against a running stack, network scanning, fuzzing mediasoup or the SIP stack, load testing. A dynamic pentest of a staged appliance is still required before customer acceptance (see "Next test round") |
| Previous review | [`PROJECT_AUDIT.md`](../../../PROJECT_AUDIT.md), 1 November 2026. Its must-fix items on caller-chosen host roles, unauthenticated recording and meeting APIs are **fixed** in the current code |

## Summary

The codebase is in far better shape than the November audit describes. Session tokens, the WebSocket ticket flow, organisation SSO, recording access, database row-level security and the signed offline installer are designed with care. Dependencies have no known high or critical vulnerabilities.

The problems that matter for an on-prem customer were in how the stack behaves **behind its own reverse proxy and on a private network**: anyone could self-register into the staff workspace, and ten bad passwords from one person locked the whole organisation out of sign-in. Those and four other findings are fixed in this branch. Fifteen findings remain open (one high), mostly hardening, enterprise identity and operations work, tracked in [the enterprise plan](21-enterprise-onprem-plan.md).

| Severity | Found | Fixed in this branch | Open |
|---|---|---|---|
| High | 3 | 2 | 1 |
| Medium | 10 | 4 | 6 |
| Low | 6 | 0 | 6 |
| Informational | 2 | 0 | 2 |

Severity is rated for the **on-prem deployment** (private network, optional internet exposure through the organisation edge). Where the hosted service differs, the finding says so.

## Fixed in this branch

### V-01 High: open self-registration on on-prem servers

- **Where:** `services/auth/src/index.ts` `POST /api/auth/register`; on-prem config never set `QSVC_ENTERPRISE_TERMS_REQUIRED=yes`.
- **Problem:** The web UI hides sign-up on-prem, but the API accepted it. Anyone who could reach the server (every LAN user, or the internet with the `public` exposure profile) could create an account in the same tenant as staff, then list every colleague's name and email through `/api/users/search`, schedule and host meetings, and join meetings shared by code.
- **Fix:** `selfSignupAllowed()` in `services/auth/src/registration.ts` refuses public registration when `QSVC_DEPLOYMENT=onprem` unless a lab sets `QSVC_ONPREM_SELF_SIGNUP=yes`. Accounts are provisioned by the administrator or SSO. Tests: `services/auth/src/registration.test.ts`.

### V-02 High: one person can lock the whole organisation out of sign-in

- **Where:** `services/auth/src/index.ts` and `services/recording/src/app.ts` did not set Express `trust proxy`.
- **Problem:** Behind Caddy, every request arrives from Caddy's container address, so every user shares one rate-limit key. The login limiter (10 per 15 minutes) and the general auth limiter (100 per 15 minutes) applied to the **entire organisation**. Ten wrong passwords, deliberate or not, blocked every employee's sign-in for 15 minutes; normal page loads by 30–50 users would trip the general limit. Recording uploads and listings had the same shared key.
- **Fix:** Both services trust exactly one proxy hop (`TRUST_PROXY_HOPS`, default `1`, matching meeting and signaling). Caddy overwrites `X-Forwarded-For` from untrusted clients, so the client address cannot be spoofed through the gateway. Helper and tests: `shared/http-edge.cjs`, `shared/http-edge.test.ts`.

### V-03 Medium: session revocation bypass through profile preferences

- **Where:** `PATCH /api/auth/me` in `services/auth/src/index.ts`; sessions are stored in `users.preferences` (`services/auth/src/sessions.ts`).
- **Problem:** The handler protected `_authSessionId` but merged the rest of the client's `preferences` object into the column, including `_authSessionIds`, the list that makes logout and revocation work. A holder of a valid token could write any session list: re-add a session ID after it was logged out, or remove the owner's other sessions. `/me` also returned the session list to the browser.
- **Fix:** `clientPreferences()` strips every `_`-prefixed (server-owned) key on write and on read. Test added to `services/auth/src/profile.test.ts`.
- **Follow-up (open):** move sessions into their own table with `revoked_at`, so revocation is not a JSON field next to user-editable data.

### V-04 Medium: administrator password reset left older sessions alive

- **Where:** `deploy/vc-onprem/installer/create-admin.cjs`.
- **Problem:** Re-running setup to reset a compromised administrator password cleared only the latest session ID, not `_authSessionIds`. Up to 19 earlier sessions stayed valid until their tokens expired.
- **Fix:** both keys are removed, revoking every session of that administrator.

### V-05 Medium: on-prem services trusted public origins with credentials

- **Where:** CORS setup in auth, meeting and signaling `index.ts`.
- **Problem:** `http://localhost:5173`, `https://qs-vc.vercel.app` and `https://dist-puce-one-68.vercel.app` were merged into the allow-list in every deployment, with `credentials: true`. An on-prem server should not trust public preview hosts. The impact is limited because the API uses bearer tokens rather than cookies, so this is defence in depth.
- **Fix:** with `QSVC_DEPLOYMENT=onprem` only `CORS_ORIGINS` is used, and `*` is refused. The hosted service keeps today's behaviour.

### V-06 Medium: SIP gateway control channels fell back to public default secrets

- **Where:** `deploy/poly-bridge/src/config.ts`, `deploy/poly-bridge/docker-compose.yml`.
- **Problem:** The FreeSWITCH event socket password defaulted to `ClueCon` and the drachtio secret to `cymru`, both published defaults. Anyone reaching those ports could originate calls, join or drop conferences.
- **Fix:** outside development the bridge refuses to start unless both are set to private values of 16+ characters; Compose no longer falls back to `change-me`.

## Open findings

### V-07 High: removed administrators keep super-host rights in every meeting

- **Where:** `services/auth/src/platform-admins.ts:22` (`effectiveRole` only promotes), `services/signaling/src/rpc/handler.ts:820`.
- **Problem:** Listing an email in `QSVC_ADMIN_EMAILS` writes `role = 'admin'` to the database, but removing it never demotes. Signaling treats `role === 'admin'` as platform administrator: that user joins **any** meeting as an owner, bypassing the waiting room, meeting password, lock and capacity limit. An administrator who leaves the organisation keeps this until someone edits the database. (The live-room admin API in `admin-controls.ts` correctly uses the environment-based `isPlatformAdmin` flag; signaling does not.)
- **Fix:** use the verified `isPlatformAdmin` flag in signaling joins; reconcile the stored role on every verify (demote when not listed); add an administrator management screen with an audit trail so the environment variable is not the only control.

### V-08 Medium: application containers run as root

- **Where:** `services/auth/Dockerfile`, `services/meeting/Dockerfile`, `services/signaling/Dockerfile` have no `USER`; Compose sets none. The session signing key is written `0644` (`deploy/vc-onprem/installer/setup.sh:394`) so the container can read it.
- **Problem:** A code-execution bug in a Node service gives root inside the container, which makes container escapes and tampering with mounted files easier. Only Caddy, SFU, recording and the gateways drop privileges today.
- **Fix:** `USER node` in the three images; mount the key as a Compose secret owned by that UID with mode `0400`; add `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges` and a tmpfs to every service.

### V-09 Medium: internet-exposure admin guard can be bypassed by an L7 edge

- **Where:** Caddy guard generated by `setup.sh:475` (`not remote_ip <admin CIDRs>`).
- **Problem:** The guard allows administration paths only from private admin networks, judged by the direct TCP peer. That is correct for a NAT/L4 edge. If the organisation publishes QS-VC through a reverse proxy or WAF that sits inside an admin CIDR, every internet request arrives from that proxy's private address and passes the guard.
- **Fix:** at setup, ask whether the edge is L4 or L7. For L7, configure Caddy `trusted_proxies` with only the edge address and match on `client_ip`. Better still, serve administration on a separate listener bound to the management VLAN only.

### V-10 Medium: SIP endpoint VLAN bypasses SIP authentication

- **Where:** `deploy/poly-bridge/freeswitch/sip_profiles/qsvc-poly.xml:14`, `acl.conf.xml.snippet` (`10.20.0.0/16`).
- **Problem:** In FreeSWITCH an inbound ACL on a profile skips digest authentication for matching addresses. Any device on the 10.20.0.0/16 endpoint VLANs, including a laptop plugged into a meeting-room port, can call rooms without credentials. Plain SIP on UDP 5060 is enabled alongside TLS.
- **Fix:** remove `apply-inbound-acl` (or list each registered endpoint as `/32`), require digest auth plus TLS 5061, keep SRTP mandatory, and disable UDP 5060 once every endpoint supports TLS.

### V-11 Medium: session token readable by page scripts

- **Where:** `frontend/web/src/lib/session.ts:30` stores the bearer in `localStorage` and `sessionStorage`; CSP `connect-src 'self' wss: https:` (`frontend/web/security-headers.conf`).
- **Problem:** No XSS sink was found (no `dangerouslySetInnerHTML`, `innerHTML` or `eval`; React escapes chat, names and captions). But if one appears, a script can read the token and send it to any HTTPS host.
- **Fix (on-prem build):** restrict `connect-src` to `'self'` and drop payment-provider origins; longer term issue an `HttpOnly; Secure; SameSite=Strict` session cookie with CSRF protection.

### V-12 Medium: identity controls below enterprise baseline

- **Where:** `services/auth/src/registration.ts` (8-character minimum), login handler, `compose.offline.yml` (`QSVC_SSO_ENABLED: "false"`).
- **Problem:** No per-account lockout or MFA, no password change or administrator reset flow (only the setup tool or SQL), and on-prem SSO is forced off, so there is no Active Directory / LDAP sign-in.
- **Fix:** enable the bundled Keycloak on-prem with LDAP/AD federation, TOTP MFA, password and lockout policy; replace DNS TXT domain verification with administrator-asserted domains for air-gapped sites; add password change and administrator reset endpoints.

### V-13 Medium (business): trial and licence enforcement is easily reset

- **Where:** `deploy/vc-onprem/stack/trial/state.cjs`, `setup.sh` step 7.
- **Problem:** The 14-day clock is a root-owned file. Deleting `installed-at` and `installation-id` and re-running setup starts a new period. The licence is signed (good) but binds only to a random installation ID that can be copied, and carries no seat or concurrency limits.
- **Fix:** signed licence file with customer, expiry, concurrent-participant and feature limits, bound to a host fingerprint; monotonic-clock checks against last-seen time stored in the database; enforce limits in signaling.

### V-14 Low (Medium on the hosted service): user directory exposed across the shared personal tenant

- **Where:** `services/auth/src/index.ts:494` `/api/users/search`; `services/meeting/src/index.ts:867` invitation list `isSameTenant`.
- **Problem:** All hosted self-sign-ups share the `personal-free` tenant, so any signed-up user can search other users' names and emails, and read invitation lists (with external emails) for any meeting code they know. On-prem, where all users are staff, this is expected behaviour.
- **Fix:** for the personal tenant, restrict search to people the caller has met or invited; drop `isSameTenant` for personal-tenant meetings.

### V-15 Low: login reveals which accounts exist

- `SSO_REQUIRED` responses and skipping bcrypt when the email is unknown allow account enumeration. Return the same response and run a dummy bcrypt compare.

### V-16 Low: availability hardening of the Compose stack

- `docker-compose.prod.yml`: no CPU/memory limits; container logs unbounded (a busy signaling log can fill the disk); all services on one flat network, so the gateway can reach PostgreSQL and Redis directly; `minio/minio:latest` unpinned (MinIO is not started on-prem).
- **Fix:** split `edge`, `app` and `data` networks (`data` marked `internal`), set limits, set `log_size_max` in Podman's `containers.conf` from the installer, pin MinIO by digest.

### V-17 Low: WebSocket tickets store the bearer token in Redis

- `services/signaling/src/ws-tickets.ts` stores the full session token for 30 seconds. Store only user ID, session ID and meeting code, and re-validate the session by ID.

### V-18 Low: supply chain

- GitHub Actions are pinned by tag, not commit SHA. Desktop installers are unsigned, so Windows SmartScreen, AppLocker and Defender may block them and users cannot verify origin. Release signing of the server `.run` is done offline with Ed25519 + ML-DSA-65, which is good.

### V-19 Low: backups are not part of the product

- `deploy/vc-onprem/scripts/backup.sh` calls `docker` (new installs use Podman), is not exposed through `qsvc`, is not scheduled, and covers only the database: recordings, `/etc/qsvc` secrets, the session signing key and Caddy's internal CA are not backed up. Losing the CA forces every PC to trust a new root.

### V-20 Informational

- `shared/database.cjs` falls back to the development password `qsvc_dev_2025` when `POSTGRES_PASSWORD` is unset (production Compose requires it, so this is latent).
- `ORIGIN_AUTH_SECRET` is generated by setup but unused on-prem.
- Legacy participant/chat routes in `services/meeting/src/index.ts` are permanently blocked by `disableDemoPersistence`; delete them.

### V-21 Informational: TURN has no TLS on 443

- Networks that allow only TCP 443 outbound (common for VPN and guest Wi-Fi) cannot reach media. Add a `turns:` listener on 443 on a second IP, or TCP media through a WebRtcServer listener (see the plan).

## Controls verified as sound

- Session JWTs signed with Ed25519 (`jose`), issuer, audience and required claims checked, and **every request re-checked against the database session list** so logout and deactivation take effect.
- Single-use, 30-second WebSocket tickets redeemed atomically in Redis; long-lived tokens never appear in URLs; Caddy redacts `ticket`, `token`, `code`, `state`, `invite` and drops `Authorization`/`Cookie` from logs.
- Organisation SSO: PKCE S256, nonce, browser-bound state cookie, one-time exchange code bound to a verifier, strict claim checks (`email_verified`, domain, broker alias), tenant-scoped Keycloak usernames, approved IdP hosts, SAML DTD/entity rejection.
- Signaling: caller-supplied roles ignored, host derived from persisted ownership, waiting room for guests and external users, per-IP and per-socket rate limits, 64 KiB frame cap, origin allow-list.
- Recording: owner-only access by meeting host, hashed storage paths, strict key regex, create-once uploads, magic-byte checks, HMAC-signed 5-minute playback leases.
- Database: `FORCE ROW LEVEL SECURITY` with tenant policies, restricted service roles (`NOBYPASSRLS`), parameterised queries throughout.
- Installer: dual-signed (Ed25519 + ML-DSA-65) offline package, operator fingerprint confirmation, tar path-traversal guard, per-site random secrets, `umask 077`, root-only `/etc/qsvc`, no secrets on command lines.
- TURN relays only to the SFU address; SFU control API requires a constant-time-compared token and is not routed by Caddy.
- Electron: `contextIsolation`, `sandbox`, no `nodeIntegration`, navigation and window-open guards, Electron 45.
- `npm audit --omit=dev`: 0 vulnerabilities in root, auth, meeting, signaling, recording, SFU and desktop; 5 moderate in poly-bridge.

## Next test round (dynamic)

Run on a staged appliance built from the release `.run`, before customer acceptance:

1. Authenticated and unauthenticated API scan (OWASP ZAP or Burp) of `https://<server>/` with tokens for admin, member and guest.
2. Authorisation matrix: every meeting, recording, workspace and admin route with a second tenant's and a second user's token.
3. WebSocket fuzzing of every JSON-RPC method, including oversized and out-of-order messages.
4. Network scan from user, room-system and management VLANs to confirm only the documented ports answer.
5. TURN abuse: attempt relays to internal addresses and to the TURN host itself.
6. SIP: unauthenticated INVITE from inside and outside the endpoint VLAN; ESL and drachtio reachability.
7. Container review on the live host: users, capabilities, mounts, SELinux labels.
8. Load test to the sizing tier being sold, with join-time and media-quality measurements.
