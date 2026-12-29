/**
 * QS-VC Intranet Desktop Offline Updater.
 *
 * Strictly LAN/air-gap safe: communicates ONLY with the connected organisation's
 * own QS-VC server (<workspace.origin>/updates/desktop/...). Never calls external
 * CDNs, GitHub, or public update servers.
 *
 * Verification is fail-closed: manifests must pass Ed25519 signature verification
 * against an IT-pinned public key (bundled in assets/release-keys/Ed25519.pub or
 * provided via workspace.json), and ML-DSA-65 signature presence is required
 * (cryptographically verified whenever OpenSSL 3.5+ with ML-DSA-65 is available).
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFile } from 'node:child_process';

export type UpdateSeverity = 'critical' | 'high' | 'moderate' | 'low' | 'feature';

export interface DesktopArtifact {
    filename: string;
    platform: 'win32' | 'darwin' | 'linux';
    arch: 'x64' | 'arm64';
    kind: 'installer' | 'portable';
    size: number;
    sha256: string;
}

export interface DesktopUpdateManifest {
    schema: 1;
    bundleType: 'desktop';
    version: string;
    releaseDate?: string;
    minServerVersion?: string | null;
    severity: UpdateSeverity;
    advisoryId?: string;
    cves: string[];
    releaseNotes?: string;
    artifacts: DesktopArtifact[];
}

export interface UpdateCheckResult {
    status: 'up_to_date' | 'update_available' | 'no_feed' | 'signature_invalid' | 'key_missing' | 'error';
    currentVersion: string;
    latestVersion?: string;
    severity?: UpdateSeverity;
    advisoryId?: string;
    cves?: string[];
    releaseNotes?: string;
    releaseDate?: string;
    artifact?: DesktopArtifact;
    postQuantumVerified?: boolean;
    error?: string;
    checkedAt: string;
    downloadedPath?: string;
    verifiedSha256?: string;
}

export interface PinnedReleaseKeys {
    ed25519PubPem: string;
    mlDsa65PubPath?: string;
    opensslPath?: string;
}

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([A-Za-z0-9.]+))?$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const VALID_SEVERITIES = new Set<UpdateSeverity>(['critical', 'high', 'moderate', 'low', 'feature']);

export function compareVersions(a: string, b: string): number {
    const ma = SEMVER_RE.exec(a.trim());
    const mb = SEMVER_RE.exec(b.trim());
    if (!ma || !mb) return 0;
    for (let i = 1; i <= 3; i++) {
        const na = Number(ma[i]);
        const nb = Number(mb[i]);
        if (na !== nb) return na < nb ? -1 : 1;
    }
    const pa = ma[4];
    const pb = mb[4];
    if (!pa && !pb) return 0;
    if (!pa) return 1;
    if (!pb) return -1;
    const partsA = pa.split('.');
    const partsB = pb.split('.');
    const maxLen = Math.max(partsA.length, partsB.length);
    for (let i = 0; i < maxLen; i++) {
        const xa = partsA[i];
        const xb = partsB[i];
        if (xa === undefined) return -1;
        if (xb === undefined) return 1;
        const na = /^\d+$/.test(xa) ? Number(xa) : NaN;
        const nb = /^\d+$/.test(xb) ? Number(xb) : NaN;
        if (Number.isFinite(na) && Number.isFinite(nb)) {
            if (na !== nb) return na < nb ? -1 : 1;
        } else if (xa !== xb) {
            return xa.localeCompare(xb);
        }
    }
    return 0;
}

export function isSafeArtifactFilename(name: string): boolean {
    return Boolean(
        name
        && name.length <= 160
        && !name.includes('/')
        && !name.includes('\\')
        && !name.includes('..')
        && !name.startsWith('.')
        && /^[A-Za-z0-9._-]+$/.test(name),
    );
}

export function selectArtifactForHost(
    manifest: DesktopUpdateManifest,
    platform: NodeJS.Platform,
    arch: string,
): DesktopArtifact | undefined {
    const matching = manifest.artifacts.filter(a => a.platform === platform && a.arch === arch && isSafeArtifactFilename(a.filename));
    return matching.find(a => a.kind === 'installer') || matching[0];
}

export function parseDesktopManifest(raw: unknown): DesktopUpdateManifest | null {
    if (!raw || typeof raw !== 'object') return null;
    const m = raw as Record<string, unknown>;
    if (m.schema !== 1 || m.bundleType !== 'desktop') return null;
    if (typeof m.version !== 'string' || !SEMVER_RE.test(m.version.trim())) return null;
    const severity = (typeof m.severity === 'string' ? m.severity.toLowerCase() : 'feature') as UpdateSeverity;
    if (!VALID_SEVERITIES.has(severity)) return null;
    if (!Array.isArray(m.artifacts) || m.artifacts.length === 0) return null;
    const artifacts: DesktopArtifact[] = [];
    for (const item of m.artifacts) {
        if (!item || typeof item !== 'object') return null;
        const a = item as Record<string, unknown>;
        if (typeof a.filename !== 'string' || !isSafeArtifactFilename(a.filename)) return null;
        if (a.platform !== 'win32' && a.platform !== 'darwin' && a.platform !== 'linux') return null;
        if (a.arch !== 'x64' && a.arch !== 'arm64') return null;
        if (a.kind !== 'installer' && a.kind !== 'portable') return null;
        if (typeof a.size !== 'number' || !Number.isSafeInteger(a.size) || a.size <= 0) return null;
        if (typeof a.sha256 !== 'string' || !SHA256_RE.test(a.sha256)) return null;
        artifacts.push({
            filename: a.filename,
            platform: a.platform,
            arch: a.arch,
            kind: a.kind,
            size: a.size,
            sha256: a.sha256,
        });
    }
    return {
        schema: 1,
        bundleType: 'desktop',
        version: m.version.trim(),
        releaseDate: typeof m.releaseDate === 'string' ? m.releaseDate : undefined,
        minServerVersion: typeof m.minServerVersion === 'string' ? m.minServerVersion : null,
        severity,
        advisoryId: typeof m.advisoryId === 'string' ? m.advisoryId : undefined,
        cves: Array.isArray(m.cves) ? m.cves.filter((c): c is string => typeof c === 'string').slice(0, 50) : [],
        releaseNotes: typeof m.releaseNotes === 'string' ? m.releaseNotes.slice(0, 2000) : undefined,
        artifacts,
    };
}

export function verifyEd25519ManifestSignature(
    manifestBytes: Buffer,
    signatureBytes: Buffer,
    ed25519PublicKeyPem: string,
): boolean {
    try {
        const key = crypto.createPublicKey(ed25519PublicKeyPem);
        if (key.asymmetricKeyType !== 'ed25519') return false;
        return crypto.verify(null, manifestBytes, key, signatureBytes);
    } catch {
        return false;
    }
}

export function verifyMlDsa65WithOpenSsl(
    manifestPath: string,
    signaturePath: string,
    pubKeyPath: string,
    opensslBin: string,
): Promise<boolean> {
    return new Promise(resolve => {
        execFile(
            opensslBin,
            ['pkeyutl', '-verify', '-pubin', '-inkey', pubKeyPath, '-rawin', '-in', manifestPath, '-sigfile', signaturePath],
            { timeout: 10000 },
            err => resolve(!err),
        );
    });
}

export function buildFeedUrls(workspace: URL, filename?: string, version?: string): {
    manifestUrl: string;
    edSigUrl: string;
    mlSigUrl: string;
    artifactUrl?: string;
} {
    const base = new URL('/updates/desktop/', workspace.origin);
    const result: { manifestUrl: string; edSigUrl: string; mlSigUrl: string; artifactUrl?: string } = {
        manifestUrl: new URL('desktop-manifest.json', base).href,
        edSigUrl: new URL('desktop-manifest.ed25519.sig', base).href,
        mlSigUrl: new URL('desktop-manifest.ml-dsa-65.sig', base).href,
    };
    if (filename && version) {
        if (!SEMVER_RE.test(version) || !isSafeArtifactFilename(filename)) {
            throw new Error('Invalid desktop update artifact target');
        }
        result.artifactUrl = new URL(`${encodeURIComponent(version)}/${encodeURIComponent(filename)}`, base).href;
    }
    return result;
}

export async function checkIntranetUpdates(params: {
    workspace: URL;
    currentVersion: string;
    platform: NodeJS.Platform;
    arch: string;
    keys: PinnedReleaseKeys | null;
    fetchImpl: (url: string, init?: { cache?: RequestCache; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; arrayBuffer: () => Promise<ArrayBuffer> }>;
    tempDir: string;
}): Promise<UpdateCheckResult> {
    const checkedAt = new Date().toISOString();
    const { workspace, currentVersion, platform, arch, keys, fetchImpl, tempDir } = params;
    if (!keys || !keys.ed25519PubPem.trim()) {
        return {
            status: 'key_missing',
            currentVersion,
            checkedAt,
            error: 'No pinned Intranet release public key is configured on this computer.',
        };
    }
    const urls = buildFeedUrls(workspace);
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12000);
        try {
            const manifestRes = await fetchImpl(urls.manifestUrl, { cache: 'no-store', signal: controller.signal });
            if (manifestRes.status === 404) {
                return { status: 'no_feed', currentVersion, checkedAt };
            }
            if (!manifestRes.ok) {
                return { status: 'error', currentVersion, checkedAt, error: `Intranet update server answered ${manifestRes.status}.` };
            }
            const [edRes, mlRes] = await Promise.all([
                fetchImpl(urls.edSigUrl, { cache: 'no-store', signal: controller.signal }),
                fetchImpl(urls.mlSigUrl, { cache: 'no-store', signal: controller.signal }),
            ]);
            if (!edRes.ok || !mlRes.ok) {
                return { status: 'signature_invalid', currentVersion, checkedAt, error: 'Missing release signature sidecar on the Intranet server.' };
            }
            const manifestBuf = Buffer.from(await manifestRes.arrayBuffer());
            const edSigBuf = Buffer.from(await edRes.arrayBuffer());
            const mlSigBuf = Buffer.from(await mlRes.arrayBuffer());
            if (manifestBuf.length === 0 || manifestBuf.length > 512 * 1024 || edSigBuf.length === 0 || mlSigBuf.length === 0) {
                return { status: 'signature_invalid', currentVersion, checkedAt, error: 'Invalid update manifest or signature size.' };
            }
            if (!verifyEd25519ManifestSignature(manifestBuf, edSigBuf, keys.ed25519PubPem)) {
                return { status: 'signature_invalid', currentVersion, checkedAt, error: 'Ed25519 signature verification failed. Update refused.' };
            }

            let postQuantumVerified = false;
            if (keys.mlDsa65PubPath && keys.opensslPath && fs.existsSync(keys.mlDsa65PubPath)) {
                fs.mkdirSync(tempDir, { recursive: true });
                const mPath = path.join(tempDir, 'verify-manifest.json');
                const sPath = path.join(tempDir, 'verify-manifest.ml-dsa-65.sig');
                try {
                    fs.writeFileSync(mPath, manifestBuf, { mode: 0o600 });
                    fs.writeFileSync(sPath, mlSigBuf, { mode: 0o600 });
                    postQuantumVerified = await verifyMlDsa65WithOpenSsl(mPath, sPath, keys.mlDsa65PubPath, keys.opensslPath);
                    if (!postQuantumVerified) {
                        return { status: 'signature_invalid', currentVersion, checkedAt, error: 'ML-DSA-65 post-quantum signature verification failed. Update refused.' };
                    }
                } finally {
                    try { fs.unlinkSync(mPath); } catch { /* ignore */ }
                    try { fs.unlinkSync(sPath); } catch { /* ignore */ }
                }
            }

            const parsed = parseDesktopManifest(JSON.parse(manifestBuf.toString('utf8')));
            if (!parsed) {
                return { status: 'signature_invalid', currentVersion, checkedAt, error: 'Update manifest format is invalid.' };
            }
            const artifact = selectArtifactForHost(parsed, platform, arch);
            if (!artifact || compareVersions(parsed.version, currentVersion) <= 0) {
                return {
                    status: 'up_to_date',
                    currentVersion,
                    latestVersion: parsed.version,
                    postQuantumVerified,
                    checkedAt,
                };
            }
            return {
                status: 'update_available',
                currentVersion,
                latestVersion: parsed.version,
                severity: parsed.severity,
                advisoryId: parsed.advisoryId,
                cves: parsed.cves,
                releaseNotes: parsed.releaseNotes,
                releaseDate: parsed.releaseDate,
                artifact,
                postQuantumVerified,
                checkedAt,
            };
        } finally {
            clearTimeout(timer);
        }
    } catch {
        return {
            status: 'error',
            currentVersion,
            checkedAt,
            error: 'Could not reach the Intranet update feed. Check your LAN or VPN connection.',
        };
    }
}

export async function downloadAndVerifyArtifact(params: {
    workspace: URL;
    version: string;
    artifact: DesktopArtifact;
    destDir: string;
    fetchImpl: (url: string, init?: { cache?: RequestCache; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; arrayBuffer: () => Promise<ArrayBuffer> }>;
}): Promise<{ ok: true; filePath: string; sha256: string } | { ok: false; error: string }> {
    const { workspace, version, artifact, destDir, fetchImpl } = params;
    let url: string;
    try {
        url = buildFeedUrls(workspace, artifact.filename, version).artifactUrl!;
    } catch {
        return { ok: false, error: 'Invalid update artifact URL.' };
    }
    if (new URL(url).origin !== workspace.origin) {
        return { ok: false, error: 'Update URL must remain on the connected Intranet server.' };
    }
    const targetDir = path.join(destDir, version);
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    const partPath = path.join(targetDir, `${artifact.filename}.part`);
    const finalPath = path.join(targetDir, artifact.filename);

    try {
        const res = await fetchImpl(url, { cache: 'no-store', signal: AbortSignal.timeout(120000) });
        if (!res.ok) return { ok: false, error: `Download failed with HTTP ${res.status}.` };
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length !== artifact.size) {
            return { ok: false, error: `File size mismatch (expected ${artifact.size}, got ${buf.length}).` };
        }
        const digest = crypto.createHash('sha256').update(buf).digest('hex');
        if (digest !== artifact.sha256) {
            return { ok: false, error: 'SHA-256 verification failed. The downloaded file was rejected.' };
        }
        fs.writeFileSync(partPath, buf, { mode: 0o600 });
        fs.renameSync(partPath, finalPath);
        return { ok: true, filePath: finalPath, sha256: digest };
    } catch {
        try { fs.unlinkSync(partPath); } catch { /* ignore */ }
        return { ok: false, error: 'Could not download the update from the Intranet server.' };
    }
}
