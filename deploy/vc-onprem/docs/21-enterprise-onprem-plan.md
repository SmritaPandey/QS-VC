# Enterprise on-prem plan: one IP on the customer's private network

**Status: proposal, December 2026.** Builds on the existing signed `.run` installer, [network zone rules](03-network-mpls-requirements.md), [sizing](10-sizing-guide.md) and [security findings](20-vapt-code-review-2026-12.md).

## What the customer gets

A video-conferencing server they install on their own hardware or VM, give **one static IP address** on their private network, and run with no internet connection. Staff open `https://<that IP>` (or a DNS name pointing to it) in a browser or the desktop app. Room systems (Poly and other SIP/H.323 devices) dial the same address. Nothing leaves the customer network.

This is the same shape as an enterprise MCU appliance such as InstaVC Pro: a self-contained box on the LAN, managed by local IT. (I could not load the InstaVC Pro product page from this environment, so the comparison below is against the standard capabilities of that product class, not a feature-by-feature reading of their datasheet. Check the table against their current datasheet before quoting it to a customer.)

## 1. The bundle

### What exists today

`qsvc-server-setup-<version>.run`, a self-extracting, dual-signed (Ed25519 + ML-DSA-65) installer for Rocky Linux 9 / RHEL 9 that:

- verifies the signatures and asks the operator to confirm key fingerprints,
- installs Podman from bundled RPMs if needed (fully offline),
- asks for the server IP, DNS name or IP-only access, HTTPS port, administrator, and certificate (organisation PKI or a QS-VC internal CA),
- loads pre-built container images, runs database migrations with restricted service accounts, creates the first administrator, opens firewall ports, enables start at boot,
- installs the `qsvc` management tool (`status`, `doctor`, `logs`, `support-bundle`, `check-update`).

This is a good base. Keep it as the primary delivery format.

### What to add

| Deliverable | Why | Notes |
|---|---|---|
| **Virtual appliance image** (OVA for VMware/Hyper-V, qcow2 for KVM/Proxmox/Nutanix) | Most customers want "import VM, set IP, done", like an MCU appliance | Rocky 9 minimal, CIS-hardened, Podman and images preloaded, LUKS-encrypted data disk. First boot opens a console wizard (`qsvc-firstboot`, built on `setup.sh`) that asks for IP/mask/gateway/DNS/NTP and the admin account. No SSH needed for setup. |
| **Licence file** | Today's 14-day clock is a resettable file (V-13) | Signed JSON: customer, expiry, max concurrent participants, max rooms, enabled features (SIP gateway, recording, AI), host fingerprint. `qsvc license install <file>`. |
| **SIP/H.323 gateway profile** | Room-system interop is the main reason customers buy an MCU | Package `deploy/poly-bridge` + FreeSWITCH into the bundle as an optional Compose profile, enabled by licence. |
| **Signed desktop clients** | Unsigned EXEs are blocked by SmartScreen/AppLocker (V-18) | Authenticode (EV) for Windows, notarised for macOS; served from `https://<server>/downloads/`. MSI with `SERVER_URL=` property for Group Policy/Intune silent deployment. |
| **Root CA distribution kit** | IP-only installs use the internal CA | `/downloads/` already serves the root; add a GPO/Intune how-to and a `.mobileconfig` for macOS. |

Hardware appliance (the same image on a vendor-certified 1U server) is a later, commercial decision; the OVA proves the image first.

## 2. Running on one assigned IP

### How the address is used

The server's IP is used in three places, and all three must be an address the clients can reach **without NAT in between**:

1. **HTTPS (TCP 443):** web app, REST APIs, WebSocket signaling, through Caddy.
2. **Media (UDP):** the SFU advertises `SFU_ANNOUNCED_IP` in ICE candidates; browsers send audio/video straight to it.
3. **TURN (3478):** fallback relay for clients that cannot send UDP to the SFU (for example remote VPN users).

The installer already writes the same IP into all three (`SFU_ANNOUNCED_IP`, `TURN_SERVERS`, `TURN_ALLOWED_SFU_IP`).

### IP-only versus a DNS name

Both work today. Recommend to the customer:

- **Give it a DNS name too** (for example `meet.corp.local` → `10.20.0.15`, split-horizon). Certificates, bookmarks, desktop-client settings and calendar invites then survive an IP change, and the organisation's own PKI can issue the certificate.
- **IP-only** is supported: Caddy's internal CA issues a certificate with an IP SAN, and every PC must trust the QS-VC root (distributed via Group Policy). Changing the IP later means re-issuing the certificate and updating every client bookmark and installed app.

### Changing the IP later

Add `qsvc set-address <new-ip> [--dns-name <name>]`, which updates `qsvc.env`, regenerates `compose.site.yml` and the Caddyfile, re-issues the internal certificate when IP-only, updates firewall rules, restarts services and runs `qsvc doctor`. Today this requires re-running setup.

### High availability later: the IP becomes a floating address

For Phase 3 (below), the customer's assigned IP becomes a **VRRP virtual IP** (keepalived) shared by two appliances. Clients keep using the same address; on failure it moves to the standby node. Plan the IP allocation now: one VIP plus one fixed IP per node.

## 3. Network design on the private network

```
 Staff VLANs ──┐                         ┌─────────────── Server VLAN ───────────────┐
 (browsers,    │   TCP 443               │  QS-VC appliance  10.20.0.15 (VIP later)   │
  desktop app) ├──────────────────────►  │   Caddy :443 ─► web / auth / meeting /     │
               │   UDP 40000-40100       │                 signaling / recording      │
               ├──────────────────────►  │   SFU media  (UDP; TCP fallback)           │
 VPN pool ─────┤   UDP/TCP 3478 (+relay) │   TURN :3478                               │
               └──────────────────────►  │   PostgreSQL, Redis: internal only         │
 Room-system   ── TCP 5061 / 1720 + RTP ► │   SIP/H.323 gateway (optional)             │
 VLAN                                    └──────────────┬─────────────────────────────┘
 Management    ── TCP 22, admin UI ────────────────────►│   outbound only to customer services:
 VLAN                                                    ├─► DNS 53, NTP 123
                                                         ├─► AD/LDAP 636 (LDAPS)
                                                         ├─► SMTP relay 25/587 (invitations)
                                                         └─► SIEM 6514 (TLS syslog)
                                       No internet egress required.
```

### Firewall rules (request these from customer IT)

| From | To appliance | Port/protocol | Purpose | Required |
|---|---|---|---|---|
| Staff and VPN subnets | appliance IP | TCP 443 | Web, API, WebSocket | Yes |
| Staff and VPN subnets | appliance IP | UDP 40000–40100 | Meeting media (direct) | Yes |
| Staff and VPN subnets | appliance IP | UDP+TCP 3478, UDP 49152–49200 | TURN relay | When some clients cannot reach media ports |
| Staff subnets | appliance IP | TCP 80 | Redirect to HTTPS only | Optional (can stay closed) |
| Room-system VLAN | appliance IP | TCP 5061 (SIP-TLS), TCP 1720 (H.323), UDP RTP range | Room systems | Only with the gateway |
| Management VLAN | appliance IP | TCP 22 | SSH | Yes, management only |
| Appliance | customer DNS, NTP, AD, SMTP, SIEM | as listed above | Customer services | As used |
| Anything else | appliance | any | | **Deny** |

Change in the installer: today `setup.sh` opens these ports to **all** sources with `firewall-cmd --add-port`. Ask for the staff, room-system and management CIDRs and write firewalld rich rules restricted to those sources, so the host firewall matches the network firewall even if the latter is misconfigured.

### Fewer media ports (important for firewalls and capacity)

The SFU currently opens one UDP port per WebRTC transport, two per participant, from a 101-port range. That caps a server at roughly **50 simultaneous participants** regardless of CPU, and asks the customer to open a port range. Switch the SFU to mediasoup's `WebRtcServer`: one UDP and one TCP port per worker (for example UDP/TCP 40000–40003 for four workers). Benefits: no participant ceiling from ports, a four-port firewall rule, and a TCP media fallback without TURN. This is the single most important engineering change for capacity.

### Internet exposure (optional)

If the customer wants external participants, publish only TCP 443 and the media ports through their edge, with the internet profile the installer already has. Fix V-09 first (admin guard behind an L7 edge) and require the organisation certificate. Prefer a VPN for staff over opening the appliance to the internet.

## 4. Security baseline for the appliance

Already in place: per-site random secrets, root-only configuration, signed releases, restricted database roles with row-level security, TLS on every client connection, end-to-end encrypted media with post-quantum key exchange, TURN restricted to the SFU.

Add:

- **Host:** CIS RHEL 9 Level 1 profile, SELinux enforcing (already supported), FIPS mode option for government customers, LUKS on the data volume, `auditd`, SSH keys only with root login disabled, NTP from customer servers.
- **Containers (V-08, V-16):** every service non-root, read-only root filesystem, all capabilities dropped, CPU/memory limits, log size limits in `containers.conf`, separate `edge` / `app` / `data` networks with `data` internal.
- **Identity (V-07, V-12):** run the bundled Keycloak on-prem with Active Directory/LDAP federation, TOTP MFA for administrators, password and lockout policy; administrator roles managed in the UI with an audit trail; no self-registration (done, V-01).
- **Audit log:** persistent, append-only table and syslog stream for sign-ins, admin actions, meeting create/end, recording access and setting changes; export to the customer SIEM.
- **Data retention:** administrator-set retention for recordings, transcripts and chat, with scheduled deletion.

## 5. Operations

Extend the `qsvc` tool:

| Command | Does |
|---|---|
| `qsvc backup [--to DIR]` | Encrypted backup of database, recordings, `/etc/qsvc` (secrets, signing key, licence) and the Caddy CA; nightly systemd timer with retention (V-19) |
| `qsvc restore <backup>` | Restores onto a fresh install of the same version |
| `qsvc upgrade <file.run>` | Verifies signatures, takes a backup, upgrades, health-checks, **rolls back automatically** on failure |
| `qsvc set-address` | Changes IP / DNS name (section 2) |
| `qsvc cert import|renew` | Installs an organisation certificate or rotates the internal one |
| `qsvc rotate-secrets` | Rotates service secrets and database passwords with a rolling restart |
| `qsvc license install|show` | Licence management |
| `qsvc users import <csv>` | Bulk account provisioning when AD is not used |

Monitoring: expose Prometheus metrics (participants, rooms, CPU per SFU worker, packet loss, join failures) and an SNMPv3 option for customers on traditional NMS; TLS syslog to the SIEM. Updates are delivered as signed `.run` files over the customer's approved transfer path; `qsvc check-update` already verifies them offline.

## 6. Capacity and scaling

Sizing must be confirmed by load tests on the reference hardware; the figures below are planning targets, not measurements.

| Tier | Target | Appliance | Notes |
|---|---|---|---|
| Pilot | 25–50 concurrent participants | 8 vCPU, 16 GB RAM, 200 GB SSD | Works today within the port ceiling |
| Standard | 100–200 | 16 vCPU, 32 GB, 500 GB SSD, 1 Gb/s | Needs `WebRtcServer` (section 3) |
| Large | 300+ or several sites | 2+ media nodes + 1 control node | SFU cascading exists in `cascade-manager.ts`; needs packaging |

Media bandwidth, not CPU, is usually the limit on a LAN: see the formula in the [sizing guide](10-sizing-guide.md).

High availability path: (1) single appliance with tested backup/restore; (2) active/standby pair with PostgreSQL streaming replication, Redis replica and a keepalived VIP; (3) separate media nodes behind one control plane.

## 7. Capability comparison with an enterprise MCU appliance

| Capability | QS-VC today | Gap to close |
|---|---|---|
| Browser and desktop clients, no plug-in | Yes (WebRTC, Electron) | Signed installers, MSI for GPO |
| On-prem, air-gapped install | Yes (signed offline `.run`) | OVA/qcow2 appliance image |
| SIP / H.323 room systems | Gateway exists in `deploy/poly-bridge` (FreeSWITCH) | Package into the bundle, fix V-10, interop test matrix (Poly, Cisco, Yealink) |
| Continuous-presence layouts for room systems (true MCU mixing) | `services/mcu` is a scaffold; SIP rooms get FreeSWITCH conference mixing | Composited layout feed from SFU to gateway |
| Server-side recording | Client-side recording upload, 80 MB cap | Server recorder (SFU → PlainTransport → FFmpeg/GStreamer) with retention |
| Live streaming (RTMP/RTMPS) | Yes | — |
| Encryption | TLS + end-to-end AES-256-GCM media with ML-KEM-1024 / ML-DSA-87 key distribution | Differentiator; SIP rooms need E2EE off (documented) |
| AD / LDAP / SSO | Keycloak broker built, **forced off on-prem** | Enable with LDAP federation (V-12) |
| Admin dashboards, scheduling, invitations, branding, webinars, displays/signage | Yes | Persistent audit log |
| REST API | OpenAPI spec in `docs/openapi.yaml` | API keys for integrations (calendar, room booking) |
| Licensing by concurrent ports | No (14-day clock only) | Signed licence with limits (V-13) |
| Redundancy / HA | No | Section 6 |
| SNMP / syslog / monitoring | Container logs only | Section 5 |
| AI captions, translation, minutes on-prem | Optional self-hosted ASR/MT/LLM gateway | GPU sizing |

## 8. Roadmap

Ordered by what blocks a paying pilot first. Durations depend on team size, so none are given here.

**Phase 0: done in this branch.** V-01 to V-06: no self-registration on-prem, per-client rate limits behind the proxy, session-list tampering, admin reset revokes sessions, on-prem CORS, SIP gateway default secrets.

**Phase 1: pilot-ready (one site, up to ~50 users).**
1. V-07 admin demotion and signaling's use of `isPlatformAdmin`.
2. V-08 / V-16 non-root containers, limits, log rotation, network split.
3. `qsvc backup`/`restore` with a nightly timer; restore rehearsal in the UAT checklist.
4. Firewall rich rules restricted to customer CIDRs.
5. Password change, administrator reset, lockout.
6. Signed Windows/macOS clients.
7. Dynamic pentest of a staged appliance (list in the VAPT report).

**Phase 2: enterprise GA.**
1. `WebRtcServer` media (capacity and four-port firewall rule).
2. On-prem Keycloak with AD/LDAP and MFA; administrator-asserted domains.
3. Signed licence with concurrency limits.
4. SIP/H.323 gateway in the bundle, V-10 fixed, interop matrix.
5. Server-side recording and retention policies.
6. Audit log + SIEM export; Prometheus/SNMP.
7. OVA/qcow2 appliance with first-boot wizard; `qsvc set-address`, `upgrade` with rollback.

**Phase 3: scale and resilience.** Active/standby pair with VIP; multi-node media; composited MCU layouts for room systems.

## 9. Customer IT checklist (send before installation)

1. One static IPv4 for the appliance (two more if HA is planned) and, ideally, a DNS name.
2. VM or server: Rocky Linux 9 / RHEL 9 x86-64 (or accept the OVA), sized from section 6.
3. Certificate: organisation PKI certificate for the DNS name/IP, or acceptance of the QS-VC internal root via Group Policy.
4. Firewall rules from section 3, with the staff, VPN, room-system and management CIDRs.
5. Internal DNS, NTP, SMTP relay (for invitations) and, if used, AD/LDAPS details and a read-only bind account.
6. SIEM / syslog destination if required.
7. Backup target (NFS/SMB share or backup agent path) and retention requirement.
8. Named administrators and the change window.

The longer [client questionnaire](12-client-questionnaire.md) covers policy and compliance questions.
