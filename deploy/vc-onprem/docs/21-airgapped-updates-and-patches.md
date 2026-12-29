# Air-Gapped Intranet Architecture, Updates & Security Patching

This guide describes how QS-VC installs into a fully air-gapped Intranet using the **new native Linux installer** (`deploy/vc-onprem/native-linux/`) and how engineering releases **incremental security patches**, **full server updates**, and **Intranet desktop client updates** with zero internet connectivity on the customer network.

## System Architecture

```mermaid
flowchart LR
    subgraph Rel["Connected Release Build Station"]
        SRC["QS-VC Source / Fixes"] --> BUILD["native-linux/build.sh"]
        BUILD --> PATCH["release/build-patch.py<br/>(Delta + CVE Metadata)"]
        SRC --> DBUILD["electron-builder<br/>(Win / macOS / Linux)"]
        DBUILD --> DBUN["release/build-desktop-bundle.py"]
        KEYS["Offline Release Keys<br/>(Ed25519 + ML-DSA-65)"] -.-> PATCH
        KEYS -.-> DBUN
        KEYS -.-> FULL["offline/bundle.sh<br/>(Full .run / .tar.gz)"]
    end

    subgraph Gap["Air-Gap Transfer Boundary"]
        USB["USB / Optical Media / Data Diode<br/>+ Out-of-Band Key Fingerprint Check"]
    end

    PATCH --> USB
    DBUN --> USB
    FULL --> USB

    subgraph LAN["Customer Air-Gapped Intranet"]
        CLI["sudo qsvc-native<br/>(verify-update / apply-update /<br/>publish-desktop / rollback)"]
        PIN["Pinned Read-Only Keys<br/>/etc/qsvc/native/release-keys/"]
        RELDIRS["Immutable Releases<br/>/opt/qsvc-native/releases/*"]
        CUR["Atomic Symlink<br/>/opt/qsvc-native/current"]
        AUDIT["Append-Only Audit Log<br/>/var/lib/qsvc-native/audit/updates.jsonl"]
        CADDY["Dedicated Caddy Gateway<br/>(HTTPS / Internal CA)"]
        FEED["LAN Desktop Feed<br/>/updates/desktop/"]
        STATUS["Sanitized Status API<br/>/api/onprem/updates/status"]
        ADMIN["Admin Dashboard<br/>Updates & air-gap Tab"]
        DESK["Intranet Desktop Clients<br/>(Win / macOS / Linux)"]
    end

    USB --> CLI
    PIN --> CLI
    CLI --> RELDIRS
    RELDIRS --> CUR
    CLI --> AUDIT
    CLI --> FEED
    CLI --> STATUS
    CUR --> CADDY
    FEED --> CADDY
    STATUS --> CADDY
    CADDY --> ADMIN
    CADDY --> DESK
```

## Security Guarantees

1. **Dual Post-Quantum Release Verification**: Every full release, incremental security patch, and desktop update bundle must pass both **Ed25519** and **ML-DSA-65** signature verification using the bundled static OpenSSL 3.5 verifier and root-owned pinned public keys under `/etc/qsvc/native/release-keys/`.
2. **Privilege Separation**: The `qsvc-native` service account cannot write to `/etc/qsvc/native/release-keys/`, `/opt/qsvc-native/releases/`, `/opt/qsvc-native/updates/`, or `/opt/qsvc-native/current`. Patches are applied only over root SSH/console, never via web upload.
3. **Air-Gap Enforcement (`QSVC_AIRGAP_MODE=yes`)**:
   - Requires `QSVC_EXPOSURE=private`.
   - Refuses online `dnf` / `apt-get` downloads (requires bundled offline packages or preinstalled prerequisites).
   - Writes `QSVC_AIRGAP_MODE=true`, `QSVC_OUTBOUND_DISABLED=true`, `QSVC_ONPREM_SMTP_ENABLED=false`, `QSVC_TELEMETRY_ENABLED=false`, `UPDATE_FEED_MODE=local-only`, and clears default `STUN_SERVERS`.
4. **Anti-Tamper & Anti-Downgrade Controls**:
   - Rejects symlinks, hardlinks, `..` traversal, absolute paths, duplicate tar members, VM/OS images, `.env`, and private keys.
   - Blocks downgrades, already-applied `patchId` values, cross-OS target mismatches (`el9-x86_64` vs `ubuntu24.04-x86_64`), and patches trying to overwrite secrets or TLS keys.
5. **Atomic Cutover & Health-Gated Auto-Rollback**:
   - Patches copy the active release into a new immutable directory (`/opt/qsvc-native/releases/<version>-<patchId>`), apply file overlays and deletions, verify `postApplySha256`, atomically swap `/opt/qsvc-native/current`, restart **only affected systemd services**, and execute `qsvc-native doctor`.
   - If any check fails, the symlink swaps back immediately, services restart on the prior release, and a `ROLLED_BACK` record is written to `/var/lib/qsvc-native/audit/updates.jsonl`.
6. **Desktop Clients Never Touch the Internet**:
   - Electron clients query **only** `<workspace.origin>/updates/desktop/desktop-manifest.json` (+ `.ed25519.sig` and `.ml-dsa-65.sig`), verify Ed25519 (and ML-DSA-65 when OpenSSL 3.5 verifier is provisioned), stream-verify downloaded bytes by exact size and SHA-256, and prompt the user before opening the installer.

## 1. Fresh Air-Gapped Server Installation

Set in `/root/qsvc-answers.env` (mode `600`, root-owned):

```dotenv
QSVC_EXPOSURE=private
QSVC_AIRGAP_MODE=yes
QSVC_UPDATE_CHANNEL=security
QSVC_INSTALL_PACKAGES=yes   # Requires bundled packages/ inside the signed release
```

Run the signed installer (`qsvc-server-setup-<version>.run` or offline `.tar.gz`). On completion:
- Release public keys are pinned to `/etc/qsvc/native/release-keys/{Ed25519.pub,ML-DSA-65.pub}`.
- Offline policy is stored at `/etc/qsvc/native/airgap.json` and `/etc/qsvc/native/update-policy.json`.
- If the release included `clients/desktop-manifest.json` + both signatures, `/updates/desktop/` is seeded immediately.
- Verify status: `sudo qsvc-native airgap-status`.

## 2. Releasing an Incremental Server Security Patch

On the **connected release build station** (never on the customer server):

```bash
python3 deploy/vc-onprem/release/build-patch.py \
  --old-release /builds/qsvc-0.1.1-pilot \
  --new-release /builds/qsvc-0.1.2-sec \
  --patch-id QSVC-SA-2026-001 \
  --severity critical \
  --advisory-id QSVC-SA-2026-001 \
  --cves CVE-2026-12345 \
  --notes "Fixes auth token validation and refreshes frontend bundle." \
  --ed25519-key /keys/Ed25519.key \
  --ml-dsa-65-key /keys/ML-DSA-65.key \
  --out-dir /out/patches
```

On the **air-gapped Intranet server** (after approved transfer):

```bash
sudo qsvc-native verify-update /mnt/transfer/qsvc-patch-0.1.2-sec-QSVC-SA-2026-001.tar.gz
sudo qsvc-native apply-update  /mnt/transfer/qsvc-patch-0.1.2-sec-QSVC-SA-2026-001.tar.gz
```

If `requiresDbMigration` is `true`, back up PostgreSQL first and run:

```bash
sudo qsvc-native apply-update /mnt/transfer/qsvc-patch-*.tar.gz \
  --apply-migrations --db-backup-confirmed
```

Selective restarts minimize downtime:
- `frontend/web/dist/*` only → **0 backend services restarted**.
- `services/auth/*` only → restarts `qsvc-native-auth` only.
- `shared/*` or `node_modules/*` → restarts all Node services.

## 3. Releasing Intranet Desktop Client Updates

On the **connected release build station**:

```bash
python3 deploy/vc-onprem/release/build-desktop-bundle.py \
  --clients-dir /builds/desktop-1.2.0 \
  --version 1.2.0 \
  --min-server-version 0.1.1-pilot \
  --severity high \
  --advisory-id QSVC-DESKTOP-2026-002 \
  --cves CVE-2026-23456 \
  --notes "Security patch for Intranet desktop clients." \
  --ed25519-key /keys/Ed25519.key \
  --ml-dsa-65-key /keys/ML-DSA-65.key \
  --out-dir /out/desktop
```

On the **air-gapped Intranet server**:

```bash
sudo qsvc-native publish-desktop /mnt/transfer/qsvc-desktop-1.2.0.tar.gz
```

Both `/updates/desktop/` (LAN auto-update feed) and `/downloads/` (web download mirror) update atomically, and the Admin Dashboard **Updates & air-gap** tab refreshes immediately.

Managed Windows/macOS/Linux clients can pin release keys via `workspace.json` (`releaseEd25519PubPath`, optional `releaseMlDsa65PubPath` and `verifierOpensslPath`) or bundle `assets/release-keys/Ed25519.pub` inside the desktop build.

## 4. Rollback & Compliance Audit Receipts

```bash
sudo qsvc-native rollback                       # Revert to previousRelease
sudo qsvc-native rollback 0.1.1-pilot           # Revert to a named release dir
sudo qsvc-native export-update-receipt > receipt.json
```

Each receipt embeds the SHA-256 of the canonicalized status snapshot (air-gap posture, pinned key fingerprints, installed patch level, desktop feed version, and recent update audit history).
