# QS-VC on-premises server

The standard deliverables are a versioned, dual-signed Linux `.run` and matching offline `.tar.gz` for an existing customer-provisioned Rocky Linux 9, RHEL 9 or Ubuntu 24.04 x86-64 host. Both install native systemd services and bundle Node.js 22. No Docker, Podman or VM is required. Customer IT supplies the OS, network, storage, Caddy, PostgreSQL, Redis and certificate trust. Windows branch clients can join over private HTTPS using a browser or install the Windows desktop client.

- [Host prerequisites](docs/02-prerequisites.md)
- [Installation via SSH, HTTPS checks and activation](docs/04-installation-guide.md)
- [Guided installer, updates and existing appliance transition](installer/README.md)
- [Offline release build](offline/mirror-instructions.md)
- [LAN and room-device verification](docs/19-polycom-mpls-setup.md)

The signed archive is available for manual offline staging by IT and is also embedded in the .run. Release acceptance still requires a clean install, recovery rehearsal and live client and gateway tests.
