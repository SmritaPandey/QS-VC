# On-prem release checklist

1. Build from a clean, identified release revision. Confirm image platforms
   and digests. Keep CycloneDX, SPDX and Grype reports with the release.
2. Resolve High and Critical findings under the current gate before signing.
   A future VEX exception must be specific to an artifact and reviewed by a person.
3. On the real build host, set QSVC_RELEASE_KEY_DIR to a new private absolute
   path outside Git. Run bash deploy/vc-onprem/release/generate-release-keys.sh.
   Record the two public fingerprints through an independent channel. Verify
   the hosted activation signer's public key separately.
4. Set QSVC_ONPREM_LICENSE_PUBLIC_KEY and run deploy/vc-onprem/offline/bundle.sh
   with the private build environment, a new output directory and the two
   signing key paths. Retain the signed archive in the build inventory as the payload embedded in the installer.
5. Qualify the exact signed .run on clean Rocky Linux 9 and RHEL 9 guests per [TEST_PLAN.md](TEST_PLAN.md).

## Base images and exceptions

- Before building, set digest-pinned bases (the package script refuses anything else):
  `QSVC_ALPINE_IMAGE` (coturn build and runtime), `QSVC_SFU_BUILD_BASE` (node:22-bookworm-slim) and
  `QSVC_SFU_RUNTIME_BASE` (cgr.dev/chainguard/node:latest). The builder's glibc must not be newer
  than the runtime's. Resolve a digest with `docker buildx imagetools inspect <image>`.
- Every `FROM` in `deploy/vc-onprem/stack/*/Dockerfile` must be digest-pinned or come from one of these variables.
- The gate stays `--fail-on high` for all findings, including wont-fix. A finding that cannot be remediated
  needs a person-reviewed OpenVEX file for that exact image in `deploy/vc-onprem/release/vex/`
  (rules in its README, enforced by `check-vex.py`). Never widen the gate itself.

## Installers (after the signed server package)

1. **Branch apps**: GitHub → Actions → *On-prem installers* (repository must be private), `build_desktop`.
   Download the Windows (EXE + MSI), macOS (DMG + PKG) and Linux (DEB + RPM + AppImage) artifacts into
   `~/qsvc-build/clients/`. Without code-signing certificates Windows shows "Unknown publisher" and macOS
   needs right-click → Open; add `CSC_LINK`/`CSC_KEY_PASSWORD` and Apple notarisation secrets when available.
2. **Server package with branch apps inside**: re-run `bundle.sh` with `QSVC_CLIENTS_DIR=~/qsvc-build/clients`
   so the hub serves them at `https://<server>/downloads`.
3. **Verifier**: `bash deploy/vc-onprem/installer/build-verifier.sh ~/qsvc-build/qsvc-openssl` (static OpenSSL 3.5.9).
4. **Linux server setup (.run)**: replace `deploy/vc-onprem/installer/EULA.txt` with the approved licence text, then
   `QSVC_VERIFIER_OPENSSL=~/qsvc-build/qsvc-openssl QSVC_RELEASE_KEY_DIR=~/qsvc-release-keys-2026-11 bash deploy/vc-onprem/installer/build-run.sh <signed .tar.gz> ~/qsvc-release-keys-2026-11 ~/qsvc-build/installers`.
5. **Verify and stage**: use `verify-update.sh` with the two independently trusted public keys and OpenSSL 3.5+.
   Stage the versioned .run, its checksum and both checksum signatures together in the private installer mount
   `deploy/aws/installers/`. Set `QSVC_ONPREM_LINUX_INSTALLER_FILENAME=qsvc-server-setup-<version>.run`
   in the hosted deployment environment. Keep the original names so the signed checksum still identifies
   the installer. Stage the signed manual archive as `QS-VC-On-prem-Installer.tar.gz` with the trusted `stage-server-package.sh` helper. The portal reports the archive independently of the guided installer.
6. **Smoke check**: fetch the anonymous status and all four files, verify both signatures and the checksum,
   then rehearse offline installation, HTTPS access and upgrade/recovery on customer-equivalent guests.
   Keep previous signed releases for recovery under your retention policy.
