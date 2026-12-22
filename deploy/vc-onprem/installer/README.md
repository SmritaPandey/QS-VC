# QS-VC server setup

Use the [native installer](../native-linux/README.md) for new sites. Both formats install directly on an existing Linux host. Follow the [operator guide](../docs/04-installation-guide.md) and [build instructions](../../../docs/onprem/RELEASE_CHECKLIST.md).

The older installer/setup.sh, installer/qsvc and explicitly named container builders are retained for existing container deployments. Never run those scripts for a fresh native installation. Preserve the previous release and configuration for rollback. An existing appliance or container site requires a separate native staging host, coordinated database and recording backups, licence transfer and a tested cutover. No automatic data conversion or in-place native upgrade is provided.

## Meeting address and shared servers

Choose a DNS name when your organisation can publish a DNS record. For a private installation without DNS, use the reachable server IPv4 as the meeting address. The certificate must contain that IPv4 in an IP Subject Alternative Name. Distribute the issuing root CA to branch devices through your approved trust process. Public edge deployments still require a hostname and publicly trusted certificate.

Set `QSVC_HTTPS_PORT=8443` (or another free port) if an existing site already uses 443. The gateway opens the selected port and does not require 80 when the port is custom. Users open the full origin, for example `https://10.10.1.20:8443`, including in the desktop workspace address. Allow the selected HTTPS port from the approved networks. TURN and media still have their own port requirements.

For a host-side reachability check, put the approved router's IPv4 address on a single line in the root-managed `/etc/qsvc/native/router-ip` file and run `sudo qsvc ping-router`. An ICMP reply confirms router reachability from the server. A missing reply can also mean the router blocks ICMP.

In Conference Control, import SIP inventory from a spreadsheet with columns for extension, name, optional model and optional device IP. Use extensions already provisioned at the gateway. In an active interoperability meeting, use **Check media flow** to view sampled RTP in each direction between the meeting and the gateway.

### Local administration when meetings are public

On a public-exposure appliance, set `QSVC_ADMIN_NETWORKS` in the installer answers file to the space-separated private LAN or VPN CIDRs that can access the workspace and administration APIs. The interactive installer asks for the same list. An empty list prevents public setup. A private-only installation continues to use its private network boundary.

The gateway evaluates the address of its direct TCP peer. Exclude container bridges, proxies and NAT ranges that also carry internet traffic. When public internet requests and private staff requests reach the gateway from indistinguishable peers, defer public deployment until private administration has a distinct network path. Prove both paths before enabling public access: a LAN/VPN operator can reach `/admin`, and an internet client receives HTTP 403 from `/admin` and `/api/auth/admin/access` while ordinary meeting routes still respond.
