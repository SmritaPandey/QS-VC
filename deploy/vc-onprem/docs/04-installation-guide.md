# Install QS-VC on an existing Linux guest

1. Ask customer IT to provide a Rocky Linux 9, RHEL 9 or Ubuntu 24.04 x86-64 host/guest. Check the [host prerequisites](02-prerequisites.md).
2. Obtain the versioned Linux `.run`, checksum and both signatures. Obtain the trusted verifier and public keys independently. Verify the files before executing the installer, as shown below.
3. Run `sudo bash ./qsvc-server-setup-VERSION.run` inside Linux and select private LAN/VPN or the organisation-managed internet edge. Supply the server IP, HTTPS port, administrator and TLS settings. For private access, leave the workspace hostname empty to use the IP directly. The signed payload contains the QS-VC services and Node.js 22. Customer IT supplies native Caddy, PostgreSQL and Redis through approved repositories, prior installation or matching offline packages.
4. Run `sudo qsvc-native doctor` and open the printed HTTPS address from a branch client on the LAN and again on VPN. Check certificate trust, sign-in and a two-person meeting with media. Verify configured SIP/H.323 separately using the [Polycom over MPLS guide](19-polycom-mpls-setup.md).

On a shared host, keep the existing service on its current port and choose a free QS-VC HTTPS port, such as 8443, along with the documented media ports. For IP-only HTTPS, the TLS certificate must include that exact IP in its subject alternative names. Distribute the trusted CA to each managed desktop or mobile device.

## Automated setup from Windows, macOS or Linux

Use [the operator launchers](../operator/) from a trusted QS-VC checkout or the verified offline bundle. Keep the sibling installer directory alongside operator. For guided installation supply the signed .run separately. Use
Python 3.8+, OpenSSH client tools and curl on the operator computer. On Windows
double-click `setup.bat` (or run it from Command Prompt). On macOS or Linux run
`./setup.sh`. If flags are omitted in an interactive terminal, the launcher
auto-discovers local release assets and guides you step by step with defaults.
Keep the launcher, Python script and sibling `installer/` directory in their
repository layout. Server installation runs on the customer-provided Rocky
Linux 9, RHEL 9 or Ubuntu 24.04 x86-64 host/guest. The operator computer can have a different OS.

Before running, customer IT assigns the approved IPv4 to the guest and makes
SSH reachable. For reuse of an old service address, release the old assignment
before assigning it to the guest. Enroll the SSH host key in the operator's
known-hosts file through the approved trust process. The launcher checks OS,
RAM, disk, IPv4 assignment, and executable temporary space (`/tmp` or
`/var/tmp` when `/tmp` is `noexec`) before transferring the release. Obtain the
versioned installer and its three same-name sidecars, and independently obtain
both release keys and the trusted Linux x86-64 OpenSSL verifier.

Windows Command Prompt unattended/explicit example:

```bat
setup.bat --ssh operator@10.10.1.20 --server-ip 10.10.1.20 --url https://10.10.1.20 --installer "C:\QSVC\qsvc-server-setup-1.0.0.run" --keys "C:\QSVC\trusted-keys" --verifier-openssl "C:\QSVC\trusted-openssl" --ca "C:\QSVC\site-ca.pem"
```

On macOS or Linux use the same arguments with `./setup.sh` and local POSIX
paths. Use a matching site certificate and add the HTTPS port to `--url`
if it differs from 443. Omit `--ca` when curl already trusts the site's
issuer or when using the installer's internal CA: if `/health` fails issuer
verification in stage 4, the launcher automatically fetches
`/opt/qsvc-native/downloads/QS-VC-Root-CA.crt` over your already-trusted SSH channel,
verifies HTTPS, and prints copy-paste CA trust commands for Windows, macOS and
Linux.

If setup stalls or stops on a remote host, inspect the systemd status and health checks
with:

```sh
./setup.sh --ssh operator@10.10.1.20 --diagnose
```

For unattended setup, add `--answers /root/qsvc-answers.env` after customer
IT prepares the protected [answers file](../native-linux/answers.example.env)
and first-admin password file on the guest, approves the licence and sets the
site address and certificate options. The server installer configures native services and runs `sudo qsvc-native doctor` at completion.
A successful HTTPS probe is followed by trusting the CA on branch PCs, opening
`https://<address>/downloads/` for the desktop ZIP when bundled, signing in, and running a
Polycom test call in Conference Control.

## From a Mac

Use a trusted copy of `installer/verify-update.sh` and OpenSSL with Ed25519 and ML-DSA-65 support on the Mac. Replace the version and host in this example. Verify the SSH host key with customer IT before accepting it.

```sh
run=qsvc-server-setup-1.0.0.run
bash verify-update.sh "$run" /path/to/trusted-public-keys /path/to/openssl
scp "$run" "$run.sha256" "$run.sha256.ed25519.sig" "$run.sha256.ml-dsa-65.sig" operator@vc.example.gov.in:~/
ssh -t operator@vc.example.gov.in 'sudo bash ~/qsvc-server-setup-1.0.0.run'
ssh -t operator@vc.example.gov.in 'sudo qsvc-native doctor'
curl --fail --cacert /path/to/trusted-ca.pem https://vc.example.gov.in/health
```

Use the organisation's trusted root or the installer-generated public root CA, obtained through the IT trust channel. Omit `--cacert` when the issuer is already trusted. A verified health response should be followed by browser sign-in and a media test. See the [guided installer and upgrade instructions](../installer/README.md).

The local trial starts during installation and its state lives under `/var/lib/qsvc/onprem-trial`. Preserve it across upgrades. An isolated server can receive a signed license through an approved offline transfer.

## Offline archive

Use the signed archive matching your existing x86-64 EL9 or Ubuntu 24.04 host. Obtain the matching trusted installer tools directory, both public keys and Linux verifier independently. Run from that tools directory. Choose a new, root-controlled staging directory for each extraction. The installer verifies the exact inventory and both signatures before executing any packaged code.

```sh
sudo env QSVC_OPENSSL=/root/trusted/openssl bash scripts/install-archive.sh \
  /root/QS-VC-On-prem-Installer.tar.gz /root/qsvc-stage - \
  /root/trusted/Ed25519.pub /root/trusted/ML-DSA-65.pub
sudo qsvc-native doctor
```

Replace the dash with `/root/qsvc-answers.env` for unattended installation. To check only, append `--verify-only` and use a different empty staging path for the real installation. For the verified .run use `bash ./qsvc-server-setup-VERSION.run -- --verify-only`. Both formats share the same prompts and service setup. The installer creates the local database, restricted logins, first administrator, certificates and enabled systemd units. For isolated servers use bundled packages or preinstall prerequisites. On connected servers choose package installation only with approved repositories.

If service startup failed after unit creation, check `sudo qsvc-native logs` and run `sudo qsvc-native resume` after correcting the issue. For earlier failures preserve data and inspect the [recovery procedure](07-operations-runbook.md). Existing installations are protected from automatic overwrites.

## Resume after approval

The expired workspace displays its installation ID. The customer sends that ID
and their portal account email through Contact us. In the hosted Admin Console,
find the account, save the agreed access term, then enter the installation ID
and download the signed license. Give that JSON file to the customer.

With the updated operator kit, use `setup.bat --ssh operator@10.10.1.20 --activate qsvc-onprem-license.json` from Windows. On macOS or Linux substitute `./setup.sh`. The launcher stages only the license over trusted SSH. It does not reinstall the server. This requires the updated server management command.

Alternatively, on the installed Linux server, run

    sudo qsvc-native activate qsvc-onprem-license.json
    sudo qsvc-native doctor

The gateway checks the signature and installation ID on each request. Signaling
and media use a bounded restart policy so an expired entitlement cannot cause
continuous restarts. Activation checks the signature, installation ID and expiry before replacing the file. It preserves the previous license and starts signaling and media. Allow startup time before running the doctor check. Re-enable the systemd
service if automatic startup was temporarily disabled during recovery.

Configure a dedicated Ed25519 signing key on the hosted auth service using
QSVC_ONPREM_LICENSE_KEY_FILE. The AWS Compose mounts deploy/aws/license-private read-only at /run/qsvc-license. Store signing.pem there with read access only for the auth service identity and the host administrator. The builder requires
the matching public key path in QSVC_ONPREM_LICENSE_PUBLIC_KEY. During a signing-key
rotation, build with QSVC_ONPREM_LICENSE_PREVIOUS_PUBLIC_KEY set to the former
issuer public key. The native package then accepts licenses from both keys. Keep
the current issuer key unchanged until updated packages have reached the sites
that must accept newly signed licenses; old releases do not know a new public key.
The signed package contains public keys only. This offline approval takes effect
after the customer applies the file. It expires on the approved date and cannot
be revoked remotely while the server remains offline.

For room endpoints, follow the [Polycom over MPLS guide](19-polycom-mpls-setup.md).

Complete the [LAN and internet acceptance checks](20-meeting-acceptance.md) before handover.
