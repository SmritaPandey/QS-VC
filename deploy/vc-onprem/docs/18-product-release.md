# On-premises release baseline

Publish the signed Rocky Linux 9 / RHEL 9 x86-64 .run with its checksum and both signatures. It runs inside a customer-provisioned host. The signed tar archive is retained as the embedded build payload. Desktop Windows, macOS and Linux clients remain separate release artifacts.

Use the [release checklist](../../../docs/onprem/RELEASE_CHECKLIST.md), [installer guide](../installer/README.md) and [site UAT checklist](09-uat-checklist.md). Keep prior releases under the organisation's retention policy. Acceptance remains conditional on signed host and OS qualification, offline recovery, HTTPS access and authorised SIP/H.323 device tests.

Offline activation binds the installation identity and validity period to signed license data. Preserve this state on upgrades and coordinate license transfer before moving a site to a replacement host.
