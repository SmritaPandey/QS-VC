# QS-VC on-premises server

The standard deliverable is a versioned, dual-signed Linux `.run` for an existing customer-provisioned Rocky Linux 9 or RHEL 9 x86-64 host. It installs the containers offline on prepared hosts. Customer IT supplies the OS, network, storage and certificate trust. Windows branch clients can join over private HTTPS using a browser or install the Windows desktop client.

- [Host prerequisites](docs/02-prerequisites.md)
- [Installation via SSH, HTTPS checks and activation](docs/04-installation-guide.md)
- [Guided installer, updates and existing appliance transition](installer/README.md)
- [Offline release build](offline/mirror-instructions.md)
- [LAN and room-device verification](docs/19-polycom-mpls-setup.md)
- [Security review (VAPT by code review), December 2026](docs/20-vapt-code-review-2026-12.md): confidential
- [Enterprise on-prem plan: single IP, private network, bundle and roadmap](docs/21-enterprise-onprem-plan.md)

The signed archive is available for manual offline staging by IT and is also embedded in the .run. Release acceptance still requires a clean install, recovery rehearsal and live client and gateway tests.
