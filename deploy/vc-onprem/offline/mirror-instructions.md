# Offline delivery

Use an approved connected Linux x86-64 release builder and a private build
environment. Verify upstream images and operating-system package sources.
Run `offline/bundle.sh BUILD_ENV NEW_OUTPUT ED25519_KEY ML_DSA_65_KEY` to
build, scan and sign the OCI image payload. Preserve scan logs and attestations.
The retained tar archive is the input for the signed .run builder.

Use the [release checklist](../../../docs/onprem/RELEASE_CHECKLIST.md) to
build and verify the versioned .run and both checksum signatures. Transfer
the complete set through approved media. Deliver trusted public keys and
fingerprints through an independent channel.

On the customer-provisioned Rocky Linux 9 or RHEL 9 x86-64 host, use preinstalled
Podman or include approved offline RPM dependencies matched to the target OS.
Run the verified .run without registry access and qualify HTTPS and media
from the private network. Record release and loaded-image digests and verify
the site's egress policy. Optional AI and room gateways require separate site
provisioning.
