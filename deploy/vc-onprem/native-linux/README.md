# Native QS-VC on Linux

New installations use systemd services directly on customer-provisioned x86-64 Linux. Both the guided .run and offline .tar.gz run the same configuration, first-administrator, database and service setup. No VM, Docker, Podman or Compose is provisioned.

- [Build both packages](../../../docs/onprem/RELEASE_CHECKLIST.md)
- [Install, verify and activate](../docs/04-installation-guide.md)
- [Unattended answers](answers.example.env)
- [Network and meeting acceptance](../docs/20-meeting-acceptance.md)

Build separately on EL9 and Ubuntu 24.04. The target marker prevents cross-family installation. Node.js 22 is bundled with the signed release, so it is not installed on the customer host. The default local mode creates qsvc_native and separate restricted application roles. For managed PostgreSQL and Redis, use an answers file with distinct service credentials, verified database TLS and QSVC_ADMIN_EMAILS. Migrations require explicit approval and an owner URL. Never store owner credentials in the application environment.

For a failed service start after unit installation, inspect `sudo qsvc-native logs`, correct the cause and run `sudo qsvc-native resume`. An earlier failure after database creation needs inspection before retry. Preserve the database, /etc/qsvc, /var/lib/qsvc, /var/lib/qsvc-native and /opt/qsvc-native. Do not delete existing state or use a fresh install as an upgrade.

### Experimental two-person LAN test

For a fresh minimal Linux guest on a small laptop, assign 2 vCPUs, 3072 MiB RAM and enough disk to leave 30 GiB free. Leave Windows enough free memory for the client and VM overhead. Use a LAN address reachable from both devices. Choose yes at the low-memory test prompt or set QSVC_TEST_MODE=yes and QSVC_EXPOSURE=private in the answers file. This requires a package built with this option. The published 0.1.1-pilot predates it.

The guest must report at least 2560 MiB usable RAM. This mode runs one SFU worker. Avoid recording and monitor memory during a two-person call. These are test guidelines, not enforced participant or recording limits. Keep the guest behind the LAN firewall. Use standard sizing for production or public access.
