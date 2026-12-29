"""Deploy or diagnose a signed QS-VC server release on an existing Linux server over SSH."""
from __future__ import annotations
import argparse
import hashlib
import ipaddress
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
from urllib.parse import urlsplit

SSH_OPTIONS = (
    "-o", "StrictHostKeyChecking=yes",
    "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
)
RUN_NAME_RE = re.compile(r"qsvc-server-setup-([0-9]+\.[0-9]+\.[0-9]+)(?:-([A-Za-z0-9.]+))?\.run")
SSH_TARGET_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_.-]*@[A-Za-z0-9][A-Za-z0-9.-]*")
STAGE_PATH_RE = re.compile(r"/(?:tmp|var/tmp)/qsvc-deploy\.[A-Za-z0-9]{8}")


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def is_linux_x86_64_elf(path: Path) -> bool:
    """Confirm verifier binary is Linux ELF x86-64 (EM_X86_64 = 0x3e) rather than macOS/Windows."""
    try:
        header = path.read_bytes()[:20]
    except OSError:
        return False
    return len(header) >= 20 and header[:4] == b"\x7fELF" and header[18:20] == b"\x3e\x00"


def _version_sort_key(path: Path):
    match = RUN_NAME_RE.fullmatch(path.name)
    if not match:
        return (0, 0, 0, "")
    major, minor, patch = (int(part) for part in match.group(1).split("."))
    return (major, minor, patch, match.group(2) or "~")


def discover_assets(script_dir: Path, cwd: Path | None = None) -> dict[str, Path | None]:
    """Locate sibling QS-VC .run installer, release public keys, and Linux x86-64 OpenSSL verifier."""
    cwd = cwd or Path.cwd()
    roots = [cwd, script_dir, script_dir.parent, script_dir.parent / "installer"]
    search_dirs: list[Path] = []
    for root in roots:
        for candidate in (root, root / "release", root / "installers", root / "trusted-keys", root / "keys", root / "bin"):
            if candidate not in search_dirs:
                search_dirs.append(candidate)

    run_candidates: list[Path] = []
    keys_candidate: Path | None = None
    verifier_candidate: Path | None = None

    for directory in search_dirs:
        if not directory.is_dir():
            continue
        for item in sorted(directory.iterdir()):
            if item.is_file() and RUN_NAME_RE.fullmatch(item.name):
                run_candidates.append(item)
        if keys_candidate is None and (directory / "Ed25519.pub").is_file() and (directory / "ML-DSA-65.pub").is_file():
            keys_candidate = directory
        if verifier_candidate is None:
            for name in ("trusted-openssl", "qsvc-openssl", "openssl"):
                binary = directory / name
                if binary.is_file() and is_linux_x86_64_elf(binary):
                    verifier_candidate = binary
                    break

    installer = max(run_candidates, key=_version_sort_key) if run_candidates else None
    return {"installer": installer, "keys": keys_candidate, "verifier_openssl": verifier_candidate}


def prompt_value(label: str, default: str | None = None, required: bool = False) -> str:
    suffix = f" [{default}]" if default else ""
    while True:
        value = input(f"{label}{suffix}: ").strip() or (default or "")
        if value or not required:
            return value
        print("  Please enter a value.", file=sys.stderr)


def resolve_inputs(args: argparse.Namespace, parser: argparse.ArgumentParser, script_dir: Path) -> argparse.Namespace:
    interactive = sys.stdin.isatty()
    if args.diagnose or getattr(args, "activate", None):
        if not args.ssh and interactive:
            args.ssh = prompt_value("SSH target (USER@HOST)")
        if not args.ssh or not SSH_TARGET_RE.fullmatch(args.ssh):
            parser.error("--ssh must be USER@HOST (DNS or IPv4)")
        return args

    assets = discover_assets(script_dir)
    needs_wizard = any(
        not val for val in (
            args.ssh, args.server_ip, args.url,
            args.installer, args.keys, args.verifier_openssl,
        )
    )
    if interactive and needs_wizard:
        if not args.ssh:
            args.ssh = prompt_value("Target Rocky/RHEL 9 or Ubuntu 24.04 server SSH (USER@HOST)", required=True)
        if not args.server_ip:
            ssh_host = args.ssh.split("@", 1)[1] if "@" in args.ssh else ""
            default_ip = None
            try:
                default_ip = str(ipaddress.IPv4Address(ssh_host))
            except ValueError:
                pass
            raw_ip = prompt_value("Assigned server IPv4 address (for old-IP reuse, assign to this VM first)", default_ip, required=True)
            try:
                args.server_ip = ipaddress.IPv4Address(raw_ip)
            except ValueError:
                parser.error(f"invalid IPv4 address: {raw_ip}")
        if not args.url:
            args.url = prompt_value("Workspace HTTPS URL (use the shared DNS name for internet and LAN)", f"https://{args.server_ip}", required=True)
        if not args.installer:
            default_inst = str(assets["installer"]) if assets["installer"] else None
            args.installer = Path(prompt_value("Path to signed qsvc-server-setup-<version>.run", default_inst, required=True))
        if not args.keys:
            default_keys = str(assets["keys"]) if assets["keys"] else None
            args.keys = Path(prompt_value("Path to release keys folder (Ed25519.pub, ML-DSA-65.pub)", default_keys, required=True))
        if not args.verifier_openssl:
            default_ossl = str(assets["verifier_openssl"]) if assets["verifier_openssl"] else None
            args.verifier_openssl = Path(prompt_value("Path to Linux x86-64 verifier OpenSSL binary", default_ossl, required=True))
        if args.answers is None:
            ans = prompt_value("Optional server-side answers file path (leave empty for guided wizard)")
            args.answers = ans or None
        if args.ca is None:
            ca_val = prompt_value("Optional site CA PEM path (leave empty for internal CA auto-fetch)")
            args.ca = Path(ca_val) if ca_val else None

    missing = [
        flag for flag, val in (
            ("--ssh", args.ssh),
            ("--server-ip", args.server_ip),
            ("--url", args.url),
            ("--installer", args.installer),
            ("--keys", args.keys),
            ("--verifier-openssl", args.verifier_openssl),
        ) if not val
    ]
    if missing:
        parser.error("missing required arguments: " + ", ".join(missing))

    if not SSH_TARGET_RE.fullmatch(args.ssh):
        parser.error("--ssh must be USER@HOST (DNS or IPv4)")
    url = urlsplit(args.url)
    try:
        url.port
    except ValueError:
        parser.error("Invalid HTTPS port")
    if (url.scheme != "https" or not url.hostname or url.username is not None
            or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.-]*", url.hostname)
            or url.path not in ("", "/") or url.query or url.fragment):
        parser.error("--url must be an HTTPS origin")
    if (url.hostname in ("localhost", "localhost.localdomain", "localhost.localdomain6", "ip6-localhost")
            or url.hostname.endswith(".localhost") or args.server_ip.is_loopback or args.server_ip.is_unspecified
            or url.hostname.endswith(".") or ".." in url.hostname or url.port == 0):
        parser.error("Use a reachable workspace DNS name or server IP and a valid HTTPS port")
    args.url = f"https://{url.hostname}" + (f":{url.port}" if url.port and url.port != 443 else "")
    if re.fullmatch(r"[0-9.]+", url.hostname) and url.hostname != str(args.server_ip):
        parser.error("an IP-based workspace URL must use --server-ip")
    if args.answers and not args.answers.startswith("/"):
        parser.error("--answers must be an absolute path on the server")
    if not RUN_NAME_RE.fullmatch(args.installer.name):
        parser.error("select a versioned QS-VC .run installer")
    return args


def collect_remote_diagnostics(ssh_cmd: tuple[str, ...], ssh_target: str) -> None:
    """Use a TTY for sudo without feeding the diagnostic script to a password prompt."""
    script = r"""set +e
echo "--- Native QS-VC service status ---"
systemctl --no-pager --lines=8 status 'qsvc-native-*.service'
if [ -x /usr/local/sbin/qsvc-native ]; then
  timeout 45s /usr/local/sbin/qsvc-native health
fi
if [ -f /var/log/qsvc-setup.log ]; then tail -n 40 /var/log/qsvc-setup.log; fi
"""
    print("\nGathering remote server diagnostics...", flush=True)
    subprocess.run((*ssh_cmd, "-t", ssh_target, "sudo bash -c " + shlex.quote(script)), check=False)


def probe_https_health(url: str, ca_path: Path | None) -> str:
    ca_args = ("--cacert", str(ca_path.resolve())) if ca_path else ()
    devnull = "NUL" if sys.platform == "win32" else "/dev/null"
    proc = subprocess.run(
        ("curl", "--silent", "--show-error", "--noproxy", "*",
         "--connect-timeout", "8", "--max-time", "15", *ca_args,
         "--output", devnull, "--write-out", "%{http_code}",
         url.rstrip("/") + "/health"),
        text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False,
    )
    return proc.stdout.strip() or ("000" if proc.returncode else "")


def fetch_internal_ca(ssh_cmd: tuple[str, ...], ssh_target: str, dest: Path) -> bool:
    """Fetch server-generated root CA certificate over the already-trusted SSH channel."""
    check = subprocess.run(
        (*ssh_cmd, ssh_target, "test -s /opt/qsvc-native/downloads/QS-VC-Root-CA.crt && cat /opt/qsvc-native/downloads/QS-VC-Root-CA.crt || (test -s /opt/qsvc/downloads/QS-VC-Root-CA.crt && cat /opt/qsvc/downloads/QS-VC-Root-CA.crt)"),
        text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False,
    )
    if check.returncode != 0 or "BEGIN CERTIFICATE" not in check.stdout:
        return False
    if dest.exists():
        if dest.read_text(encoding="utf-8").strip() != check.stdout.strip():
            raise RuntimeError("Existing CA file differs. Verify the server identity and choose a new --save-ca path.")
    else:
        with dest.open('x', encoding='utf-8') as output:
            output.write(check.stdout)
    return True


def print_client_onboarding(url: str, ca_saved: Path | None) -> None:
    print("\nNext steps for branch workstations:")
    step = 1
    if ca_saved:
        print(f"  {step}. Saved server internal CA: {ca_saved}")
        print(f'     - Windows Admin CMD: certutil -addstore -f "Root" "{ca_saved}"')
        print(f'     - macOS Terminal:    sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "{ca_saved}"')
        print(f'     - Rocky/RHEL Linux:  sudo cp "{ca_saved}" /etc/pki/ca-trust/source/anchors/ && sudo update-ca-trust')
        step += 1
    print(f"  {step}. Open {url} in a branch browser or enter that address in the QS-VC desktop client.")
    print(f"  {step + 1}. Sign in at {url} and commission Polycom rooms via Conference Control.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ssh", metavar="USER@HOST")
    parser.add_argument("--server-ip", type=ipaddress.IPv4Address)
    parser.add_argument("--url", help="Final HTTPS origin, including a custom port")
    parser.add_argument("--installer", type=Path)
    parser.add_argument("--keys", type=Path, help="Independently trusted release keys")
    parser.add_argument("--verifier-openssl", type=Path,
                        help="Trusted Linux x86-64 OpenSSL executable supporting ML-DSA-65")
    parser.add_argument("--answers", help="Absolute path to a root-protected answers file on the server")
    parser.add_argument("--ca", type=Path, help="Independently trusted HTTPS CA PEM, if needed")
    parser.add_argument("--save-ca", type=Path, default=Path("QS-VC-Root-CA.crt"),
                        help="Local destination if server internal CA is downloaded in stage 4")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--activate", type=Path, help="Apply a signed license to an existing installation over SSH")
    mode.add_argument("--diagnose", action="store_true",
                        help="Inspect native systemd units, service health and logs over SSH without installing")
    args = resolve_inputs(parser.parse_args(), parser, Path(__file__).resolve().parent)

    required_tools = ("ssh",) if args.diagnose else ("ssh", "scp", "curl")
    for tool in required_tools:
        if not shutil.which(tool):
            parser.error(f"{tool} is required on this operator computer")

    ssh = ("ssh", *SSH_OPTIONS)
    if args.diagnose:
        collect_remote_diagnostics(ssh, args.ssh)
        return

    if args.activate:
        source = args.activate.resolve()
        if not source.is_file() or source.stat().st_size > 16384:
            parser.error("Select the signed license JSON")
        stage = run(*ssh, args.ssh, "mktemp -d /tmp/qsvc-deploy.XXXXXXXX",
                    text=True, stdout=subprocess.PIPE).stdout.strip()
        if not STAGE_PATH_RE.fullmatch(stage):
            raise RuntimeError("Invalid activation staging directory")
        try:
            run("scp", *SSH_OPTIONS, "./" + source.name, f"{args.ssh}:{stage}/license.json", cwd=source.parent)
            run(*ssh, "-t", args.ssh, f"sudo /usr/local/sbin/qsvc-native activate {stage}/license.json")
        finally:
            subprocess.run((*ssh, args.ssh, f"rm -f -- {stage}/license.json && rmdir -- {stage}"), check=False)
        return

    port = urlsplit(args.url).port or 443
    installer = args.installer.resolve()
    name = installer.name
    verifier = Path(__file__).resolve().parent.parent / "installer" / "verify-update.sh"
    files = {
        name + suffix: Path(str(installer) + suffix)
        for suffix in ("", ".sha256", ".sha256.ed25519.sig", ".sha256.ml-dsa-65.sig")
    }
    files.update({key: args.keys / key for key in ("Ed25519.pub", "ML-DSA-65.pub")})
    files.update({"verify-update.sh": verifier, "trusted-openssl": args.verifier_openssl})
    for path in [*files.values(), *([args.ca] if args.ca else [])]:
        if not path.is_file():
            parser.error(f"missing file: {path}")

    print(f"Release keys: Ed25519={sha256_file(files['Ed25519.pub'])[:16]}... "
          f"ML-DSA-65={sha256_file(files['ML-DSA-65.pub'])[:16]}...", flush=True)

    print("[1/4] Checking OS, RAM, disk and assigned IPv4 on the existing server.", flush=True)
    check = r"""set -eu
. /etc/os-release
case "$ID:$VERSION_ID:$(uname -m)" in
  rocky:9:x86_64|rocky:9.*:x86_64|rhel:9:x86_64|rhel:9.*:x86_64|ubuntu:24.04:x86_64) ;;
  *) echo "Requires x86-64 Rocky Linux 9, RHEL 9 or Ubuntu 24.04" >&2; exit 1 ;;
esac
if ! ip -o -4 address show scope global | awk '{ split($4, addr, "/"); print addr[1] }' | grep -Fxq -- "$1"; then
  echo "The requested IPv4 is not assigned here. Complete the approved network cutover first." >&2
  exit 1
fi
mem_kib=$(awk '/MemTotal/ {print $2}' /proc/meminfo)
if [ "$mem_kib" -lt 2621440 ]; then
  echo "Insufficient RAM even for experimental LAN testing." >&2
  exit 1
elif [ "$mem_kib" -lt 8388608 ]; then
  echo "Below production minimum. Native setup requires explicit small LAN test mode." >&2
fi
df -h / /var
stage_root=/tmp
if command -v findmnt >/dev/null 2>&1 && findmnt -T /tmp -no OPTIONS 2>/dev/null | grep -qw noexec; then
  stage_root=/var/tmp
fi
mktemp -d "${stage_root}/qsvc-deploy.XXXXXXXX"
"""
    result = run(*ssh, args.ssh, "bash -s -- " + str(args.server_ip),
                 input=check, text=True, stdout=subprocess.PIPE)
    output = result.stdout.strip().splitlines()
    stage = output[-1] if output else ""
    if not STAGE_PATH_RE.fullmatch(stage):
        raise RuntimeError("SSH did not return a valid executable staging directory")
    print("\n".join(output[:-1]), flush=True)

    print(f"[2/4] Transferring and verifying the signed release in {stage}.", flush=True)
    try:
        for target, source in files.items():
            resolved = source.resolve()
            run("scp", *SSH_OPTIONS, "./" + resolved.name, f"{args.ssh}:{stage}/{target}", cwd=resolved.parent)
        run(*ssh, args.ssh, f"cd {stage} && chmod 700 trusted-openssl && "
            f"bash verify-update.sh {name} . ./trusted-openssl")

        print("[3/4] Running native setup and verifying systemd services.", flush=True)
        sudo_prefix = "sudo env TMPDIR=/var/tmp" if stage.startswith("/var/tmp/") else "sudo"
        command = f"{sudo_prefix} bash {stage}/{name} -- --workspace {args.server_ip} {urlsplit(args.url).hostname} {port}"
        if args.answers:
            command += " --silent --answers " + shlex.quote(args.answers)
        try:
            run(*ssh, "-t", args.ssh, command)
        except subprocess.CalledProcessError:
            collect_remote_diagnostics(ssh, args.ssh)
            raise
    finally:
        subprocess.run((*ssh, args.ssh, f"rm -rf -- {stage}"), check=False)

    print("[4/4] Testing trusted HTTPS from this computer.", flush=True)
    saved_ca: Path | None = None
    ca_to_use = args.ca
    status = probe_https_health(args.url, ca_to_use)
    if status != "200" and ca_to_use is None:
        candidate = args.save_ca.resolve()
        if fetch_internal_ca(ssh, args.ssh, candidate):
            saved_ca = candidate
            ca_to_use = candidate
            status = probe_https_health(args.url, ca_to_use)
    if status != "200":
        raise RuntimeError(f"Workspace health returned HTTP {status} (run with --diagnose to inspect server)")
    print(f"Trusted HTTPS passed on port {port}. Workspace: {args.url}")
    print_client_onboarding(args.url, saved_ca)


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError, subprocess.CalledProcessError) as error:
        print(f"QS-VC setup stopped: {error}", file=sys.stderr)
        sys.exit(1)
