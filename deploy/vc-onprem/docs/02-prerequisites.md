# Customer host prerequisites

| Item | Provide before installation |
| --- | --- |
| Guest | An existing Rocky Linux 9 or RHEL 9 x86-64 guest, provisioned and maintained by customer IT. A physical host running the same OS is also suitable. Ubuntu 24.04 requires its own native build. Setup uses systemd. Hardware virtualization and nested VM capabilities are outside the application setup. |
| Initial sizing | 4 vCPUs, 8 GB RAM and 30 GB free as a starting minimum. For a 50-user pilot, start with 8 vCPUs, 16 GB RAM and 100 GB free. Qualify your own workload, concurrency and recording retention before production. |
| Storage and recovery | Persistent local storage for PostgreSQL, /opt/qsvc-native, /etc/qsvc, /var/lib/qsvc-native, /var/lib/qsvc and recordings. Confirm free space on the runtime data filesystem separately. Use encrypted storage as required, and a separate restricted backup destination. |
| Administration and runtime | SSH and sudo, synchronized time, and the signed release plus independently trusted keys. Prepare Bash, Python 3, system OpenSSL, curl, iproute, util-linux and systemd. Node.js 22 is included in the signed application payload. Supply Caddy, PostgreSQL with contrib and Redis through approved repositories, preinstallation or the bundled offline RPM/DEB set. No Docker or Podman is needed. |
| DNS and TLS | A fixed IPv4 address and private DNS name reachable from the LAN or VPN. Use a hostname-matching certificate and distribute the private CA to Windows and other managed clients where applicable. The public-edge profile requires publicly trusted TLS and organisation-managed DNS, firewall and routing. |
| Network | Allow administrator SSH only from management sources. Apply the release-specific HTTPS, WebSocket, TURN and media rules. Keep database and internal controls private. Configure a separate route to the approved SIP/H.323 gateway where used. |

See the [network matrix](03-network-mpls-requirements.md) and the [installation guide](04-installation-guide.md).
