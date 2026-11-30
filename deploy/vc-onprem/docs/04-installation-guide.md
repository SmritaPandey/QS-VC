# Install QS-VC on an existing Linux guest

1. Ask customer IT to provide a Rocky Linux 9 or RHEL 9 x86-64 guest. Check the [host prerequisites](02-prerequisites.md).
2. Obtain the versioned Linux `.run`, checksum and both signatures. Obtain the trusted verifier and public keys independently. Verify the files before executing the installer, as shown below.
3. Run `sudo bash ./qsvc-server-setup-VERSION.run` inside Linux and select private LAN/VPN or the organisation-managed internet edge. Supply the server IP, HTTPS port, administrator and TLS settings. For private access, leave the workspace hostname empty to use the IP directly. The signed payload, including OCI images, is inside the installer.
4. Run `sudo qsvc doctor` and open the printed HTTPS address from a branch client on the LAN and again on VPN. Check certificate trust, sign-in and a two-person meeting with media. Verify configured SIP/H.323 separately using the [Polycom over MPLS guide](19-polycom-mpls-setup.md).

On a shared host, keep the existing service on its current port and choose a free QS-VC HTTPS port, such as 8443, along with the documented media ports. For IP-only HTTPS, the TLS certificate must include that exact IP in its subject alternative names. Distribute the trusted CA to each managed desktop or mobile device.

## From a Mac

Use a trusted copy of `installer/verify-update.sh` and OpenSSL with Ed25519 and ML-DSA-65 support on the Mac. Replace the version and host in this example. Verify the SSH host key with customer IT before accepting it.

```sh
run=qsvc-server-setup-1.0.0.run
bash verify-update.sh "$run" /path/to/trusted-public-keys /path/to/openssl
scp "$run" "$run.sha256" "$run.sha256.ed25519.sig" "$run.sha256.ml-dsa-65.sig" operator@vc.example.gov.in:~/
ssh -t operator@vc.example.gov.in 'sudo bash ~/qsvc-server-setup-1.0.0.run'
ssh -t operator@vc.example.gov.in 'sudo qsvc doctor'
curl --fail --cacert /path/to/trusted-ca.pem https://vc.example.gov.in/health
```

Use the organisation's trusted root or the installer-generated public root CA, obtained through the IT trust channel. Omit `--cacert` when the issuer is already trusted. A verified health response should be followed by browser sign-in and a media test. See the [guided installer and upgrade instructions](../installer/README.md).

The local trial starts during installation and its state lives under `/var/lib/qsvc/onprem-trial`. Preserve it across upgrades. An isolated server can receive a signed license through an approved offline transfer.

## Manual offline archive for IT administrators

The portal also offers the signed `QS-VC-On-prem-Installer.tar.gz`. Use it on an existing Rocky Linux 9 or RHEL 9 x86-64 host prepared with Docker Engine and Compose. Get the matching trusted installer tools, OpenSSL with both signature algorithms, and both release public keys separately. Prepare the private environment from the signed site's template and protect it with mode 0600.

```sh
sudo bash scripts/install-archive.sh QS-VC-On-prem-Installer.tar.gz /opt/qsvc/manual-release PRIVATE_ENV ED25519_PUB ML_DSA_65_PUB
```

This verifies the signed inventory before loading images and staging PostgreSQL. Create and verify the restricted application database roles using the supplied database scripts. Configure the site's DNS, TLS and firewall, then start the services using both signed Compose files with `--pull never --no-build`. Verify private HTTPS and a two-person call before handing over. Use the .run for guided setup and its documented upgrade procedure.

## Resume after approval

The expired workspace displays its installation ID. The customer sends that ID
and their portal account email through Contact us. In the hosted Admin Console,
find the account, save the agreed access term, then enter the installation ID
and download the signed license. Give that JSON file to the customer.

On the installed Linux server, apply the file with:

    sudo install -m 0644 qsvc-onprem-license.json /var/lib/qsvc/onprem-trial/license.json.new
    sudo mv /var/lib/qsvc/onprem-trial/license.json.new /var/lib/qsvc/onprem-trial/license.json

The gateway checks the signature and installation ID on each request. Signaling
and media restart under Compose's restart policy. If those services were stopped
manually, start them again with the signed Compose files and private environment.

Configure a dedicated Ed25519 signing key on the hosted auth service using
QSVC_ONPREM_LICENSE_KEY_FILE. The AWS Compose mounts deploy/aws/license-private read-only at /run/qsvc-license. Store signing.pem there with read access only for the auth service identity and the host administrator. The builder requires
the matching public key path in QSVC_ONPREM_LICENSE_PUBLIC_KEY. The signed package
contains only the public key. This offline approval takes effect after the
customer applies the file. It expires on the approved date and cannot be revoked
remotely while the server remains offline.

For room endpoints, follow the [Polycom over MPLS guide](19-polycom-mpls-setup.md).
