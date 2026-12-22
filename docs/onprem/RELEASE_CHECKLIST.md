# Native on-prem release checklist

Use a clean **x86-64 Linux** release machine matching the customer OS. Build Rocky/RHEL 9 (EL9) and Ubuntu 24.04 separately. Never relabel a build for another target. Keep release outputs, keys and the package cache outside the checkout. Do not run these steps on AWS production. On a Mac, use `deploy/vc-onprem/native-linux/build-container-el9.sh` with Docker Desktop for EL9. It compiles in Linux container storage to avoid host bind-mount symlink failures; Docker is not required on customer servers.

1. Provide Node.js 22, npm, Python 3, pip, venv, GCC/G++, make, Perl, static libc, Git, GNU tar, file, OpenSSL supporting Ed25519 and ML-DSA-65, and the build dependencies for the locked mediasoup worker. Use a clean checkout and approved dependency sources. The build uses npm ci and compiles the media worker.
2. Build the pinned static Linux verifier using the command below. Set the current license public key and, during rotation, the previously trusted issuer key. Keep the license signing private key separate from both release signing keys. Existing releases must remain trusted until customers have deployed a package with both license public keys. Never use CI test keys for a handover.
3. For a disconnected site, set QSVC_NATIVE_PACKAGES_DIR to a reviewed, target-matched directory of RPMs or DEBs including all transitive prerequisites, or require preinstalled packages. Include Caddy, PostgreSQL client/server and contrib, Redis and required site tools. Node 22 is bundled in the signed application payload. Optional espeak-ng and ffmpeg enable voice synthesis and streaming. The application payload needs no npm download on site. Set QSVC_CLIENTS_DIR to a folder of approved desktop installers for local downloads.
4. Run from the repository root, replacing the example version and paths.

```sh
set -eu
export QSVC_VERIFIER_OPENSSL=/release/tools/qsvc-openssl
export QSVC_RELEASE_KEY_DIR=/release/keys
export QSVC_ONPREM_LICENSE_PUBLIC_KEY=/release/license/new-license-public.pem
export QSVC_ONPREM_LICENSE_PREVIOUS_PUBLIC_KEY=/release/license/previous-license-public.pem
export QSVC_NATIVE_PACKAGES_DIR=/release/el9/packages
export QSVC_CLIENTS_DIR=/release/clients
bash deploy/vc-onprem/installer/build-verifier.sh "$QSVC_VERIFIER_OPENSSL"  # once per verifier version
bash deploy/vc-onprem/offline/bundle.sh 1.2.3 /release/el9/QS-VC-On-prem-Installer \
  "$QSVC_RELEASE_KEY_DIR/Ed25519.key" "$QSVC_RELEASE_KEY_DIR/ML-DSA-65.key"
```

For an Apple Silicon Mac building EL9, pass the release key directory, license key directory, static verifier and pinned makeself checkout to `build-container-el9.sh`. It uses Linux x86-64 emulation and returns the same signed `.run` and `.tar.gz` pair under the requested output path.

5. Check the signed native `QS-VC-On-prem-Installer-1.2.3.tar.gz` and `QS-VC-On-prem-Installer-installers/qsvc-server-setup-1.2.3.run` with their checksum and two signatures. The wrapper embeds the same archive and invokes the native setup path. Verify the checksum signatures with independently obtained public keys. For archive users supply the matching trusted tools directory separately, including scripts, native-linux/validate.sh, release/verify.sh and release/manifest.py. Stage the archive with `scripts/stage-server-package.sh` using its versioned basename; the script verifies signatures and writes a matching SHA-256 sidecar without replacing earlier releases. Set `QSVC_ONPREM_NATIVE_ARCHIVE_FILENAME` and `QSVC_ONPREM_LINUX_INSTALLER_FILENAME` to the exact staged basenames. Never replace a prior published artifact implicitly.
6. Record the signed manifest hash, package sources, native dependency SBOM, vulnerability scan and acceptance results. Qualify both formats on separate clean matching hosts, with outbound access disabled for offline qualification. Check service restart, actual reboot, login, invited guest, LAN/VPN and external media, SELinux enforcing on EL9, and restoration to an isolated host. Do not distribute a build with unresolved blocking findings.
7. The manual On-prem installers workflow uses temporary keys and disposable Ubuntu runners. It neither signs a production release nor deploys a customer system. Existing container sites retain their matching maintenance release. Use offline/bundle-container.sh and installer/build-container-run.sh only for that legacy line. Native setup refuses in-place conversion.
