# Installer staging

Stage approved artifacts in this read-only auth mount. Keep binaries, signatures
and checksums out of Git.

For the server, stage the versioned `qsvc-server-setup-VERSION.run`, its
`.sha256` file, and the `.sha256.ed25519.sig` and `.sha256.ml-dsa-65.sig`
sidecars. Verify the complete set with independently trusted public keys
before publication and set `QSVC_ONPREM_LINUX_INSTALLER_FILENAME` to the exact
basename. The portal lists the .run when all four files are present. Preserve
the original filenames and retain earlier releases according to policy.
See the [release checklist](../../../docs/onprem/RELEASE_CHECKLIST.md).

Stage the signed native manual archive with `deploy/vc-onprem/scripts/stage-server-package.sh` and independently trusted public keys. Give it a versioned basename such as `QS-VC-On-prem-Installer-1.2.3.tar.gz`, then set `QSVC_ONPREM_NATIVE_ARCHIVE_FILENAME` to that exact name. The staging command also writes the matching SHA-256 sidecar. Only a versioned archive with that sidecar is shown as the native offline package.

The older `QS-VC-On-prem-Installer.tar.gz` remains on the legacy `/trial-package` route for existing consumers. It is not advertised as the native offline installer. Keep the old package and its data intact until a native release has passed clean-host qualification and the customer has a verified backup and cutover plan.

Stage desktop ZIPs separately:

- `QS-VC-Windows-x64.zip`
- `QS-VC-macOS-arm64.zip`
- `QS-VC-macOS-x64.zip`
- `QS-VC-Linux-x64.zip`

The desktop download workflow supplies these four targets and their checksums.
Guests can download configured desktop ZIPs through the download API.
Private workspace access and activation still follow their account checks.
