# Offline native delivery

Follow the [native release checklist](../../../docs/onprem/RELEASE_CHECKLIST.md). Copy the approved OS package closure to QSVC_NATIVE_PACKAGES_DIR before signing. When supplied, setup installs local RPMs with all repositories disabled or local DEBs with downloads disabled. With preinstalled prerequisites set QSVC_INSTALL_PACKAGES=no. Never enable repository installation on an isolated server with an incomplete dependency set.

Supply the signed archive, trusted verification tools and public keys through the approved channels. Run the [archive installation](../docs/04-installation-guide.md#offline-archive) on the existing Linux host. No virtual disk or container images are needed.
