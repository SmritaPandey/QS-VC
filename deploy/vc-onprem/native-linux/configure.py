"""Convert reviewed site answers to a private, shell-quoted native configuration."""
import argparse
import getpass
import hashlib
import ipaddress
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
PKI = Path('/etc/qsvc/native-pki')
ALLOWED = set("""
QSVC_TEST_MODE QSVC_ACCEPT_EULA QSVC_ORG_NAME QSVC_DOMAIN QSVC_SERVER_IP QSVC_HTTPS_PORT
QSVC_ADMIN_EMAIL QSVC_ADMIN_EMAILS QSVC_ADMIN_PASSWORD_FILE QSVC_TLS_MODE QSVC_TLS_CERT QSVC_TLS_KEY
QSVC_TLS_CA QSVC_EXPOSURE QSVC_ADMIN_NETWORKS QSVC_TRUST_FINGERPRINTS
QSVC_AIRGAP_MODE QSVC_UPDATE_CHANNEL
QSVC_DATABASE_MODE QSVC_INSTALL_PACKAGES QSVC_APPLY_MIGRATIONS SFU_ANNOUNCED_IP
AUTH_DATABASE_URL MEETING_DATABASE_URL MIGRATION_DATABASE_URL REDIS_URL REDIS_HOST
REDIS_PORT POSTGRES_SSL POSTGRES_CA_FILE TURN_SERVERS TURN_SECRET STUN_SERVERS
TURN_USERNAME TURN_PASSWORD RECORDING_BUCKET AWS_REGION AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
QSVC_SSO_ENABLED QSVC_SSO_DEFAULT_DOMAIN QSVC_SSO_WEB_URL QSVC_SSO_AUTH_URL QSVC_SSO_IDP_HOSTS
QSVC_KEYCLOAK_ISSUER QSVC_KEYCLOAK_INTERNAL_URL QSVC_KEYCLOAK_CLIENT_ID QSVC_KEYCLOAK_CLIENT_SECRET
QSVC_KEYCLOAK_ADMIN_CLIENT_ID QSVC_KEYCLOAK_ADMIN_CLIENT_SECRET
""".split())


def private_file(path):
    info = path.lstat()
    if (not path.is_absolute() or not stat.S_ISREG(info.st_mode) or info.st_uid != 0
            or stat.S_IMODE(info.st_mode) != 0o600):
        raise ValueError(f'{path} must be an absolute, root-owned regular file with mode 600')
    return path.read_text(encoding='utf8')


def parse_answers(text):
    values = {}
    for n, line in enumerate(text.splitlines(), 1):
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        key, sep, value = line.strip().partition('=')
        if not sep or key not in ALLOWED or key in values or '\0' in value:
            raise ValueError(f'Unknown, malformed or duplicate setting at line {n}')
        if value.startswith(("'", '"')):
            parts = shlex.split(value, comments=True)
            if len(parts) != 1:
                raise ValueError(f'Invalid quoted setting at line {n}')
            value = parts[0]
        values[key] = value
    return values


def internal_tls(ip, host, pki):
    """Publish a complete key set atomically, preserving trust across setup retries."""
    pki.parent.mkdir(parents=True, exist_ok=True)
    if not pki.exists():
        with tempfile.TemporaryDirectory(dir=pki.parent) as tmp:
            work = Path(tmp) / 'certs'
            work.mkdir(mode=0o700)

            def run(*args):
                subprocess.run(['openssl', *args], cwd=work, check=True, timeout=60,
                               stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

            run('req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-days', '3650',
                '-subj', '/CN=QS-VC private site CA', '-keyout', 'ca.key', '-out', 'ca.pem',
                '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
                '-addext', 'keyUsage=critical,keyCertSign,cRLSign')
            run('req', '-new', '-newkey', 'rsa:3072', '-nodes', '-subj', '/CN=QS-VC workspace',
                '-keyout', 'server.key', '-out', 'server.csr')
            san = f'IP:{ip}' + (f',DNS:{host}' if host != ip else '')
            (work / 'leaf.ext').write_text('basicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n'
                                          f'subjectAltName={san}\n')
            run('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key',
                '-CAcreateserial', '-days', '365', '-extfile', 'leaf.ext', '-out', 'server.pem')
            work.rename(pki)
    if pki.is_symlink() or pki.stat().st_uid != os.geteuid() or pki.stat().st_mode & 0o077:
        raise ValueError('Unsafe native PKI directory')
    for flag, target in [('-verify_ip', ip)] + ([('-verify_hostname', host)] if host != ip else []):
        subprocess.run(['openssl', 'verify', '-purpose', 'sslserver', flag, target,
                        '-CAfile', pki / 'ca.pem', pki / 'server.pem'], check=True, timeout=15)
    return dict(QSVC_TLS_CA=str(pki / 'ca.pem'), QSVC_TLS_CERT=str(pki / 'server.pem'),
                QSVC_TLS_KEY=str(pki / 'server.key'))


def configure(args):
    v = parse_answers(private_file(args.answers)) if args.answers else {}
    guided = not args.answers and not args.silent
    if guided:
        if not sys.stdin.isatty():
            raise ValueError('Use --answers FILE for unattended installation')
        print((HERE / 'EULA.txt').read_text())
        v['QSVC_ACCEPT_EULA'] = input('Accept this licence? Type yes to continue: ').strip()
    if v.get('QSVC_ACCEPT_EULA') != 'yes':
        raise ValueError('Installation requires explicit QSVC_ACCEPT_EULA=yes')
    if guided and args.keys:
        for key in ('Ed25519.pub', 'ML-DSA-65.pub'):
            print(key, hashlib.sha256((args.keys / key).read_bytes()).hexdigest())
        if input('Do both fingerprints match the trusted release keys? Type yes: ').strip() != 'yes':
            raise ValueError('Release key fingerprints not confirmed')
    if v.get('QSVC_TRUST_FINGERPRINTS'):
        if not args.keys:
            raise ValueError('Provide trusted key directory to compare release fingerprints')
        digests = [hashlib.sha256((args.keys / name).read_bytes()).hexdigest()
                   for name in ('Ed25519.pub', 'ML-DSA-65.pub')]
        if v['QSVC_TRUST_FINGERPRINTS'] != ','.join(digests):
            raise ValueError('Release key fingerprints do not match')
    if args.workspace:
        for key, value in zip(('QSVC_SERVER_IP', 'QSVC_DOMAIN', 'QSVC_HTTPS_PORT'), args.workspace):
            if v.get(key) and v[key] != value:
                raise ValueError(f'{key} does not match the operator workspace')
            v[key] = value

    def ask(key, label, default=''):
        if key not in v and guided:
            suffix = f' [{default}]' if default else ''
            v[key] = input(f'{label}{suffix}: ').strip()
        v[key] = v.get(key) or default
        return v[key]

    ip = ask('QSVC_SERVER_IP', 'Assigned server IPv4', v.get('SFU_ANNOUNCED_IP', ''))
    addr = ipaddress.IPv4Address(ip)
    if addr.is_loopback or addr.is_multicast or addr.is_unspecified or addr.is_reserved or ip.startswith('0.'):
        raise ValueError('Use the assigned server IPv4')
    v['SFU_ANNOUNCED_IP'] = v.get('SFU_ANNOUNCED_IP') or ip
    host = ask('QSVC_DOMAIN', 'Workspace DNS name or server IP', ip).lower()
    v['QSVC_DOMAIN'] = host
    port = ask('QSVC_HTTPS_PORT', 'HTTPS port', '443')
    if host != ip and re.fullmatch(r'[0-9.]+', host):
        raise ValueError('IP workspace must use the assigned server IPv4')
    if port in ('80', '3478', '4000', '4001', '4002', '4003', '4004', '4010'):
        raise ValueError('HTTPS port conflicts with an internal service')
    subprocess.run(['bash', '-c', 'source "$1" && qsvc_site_address "$2" "$3"',
                    'workspace', HERE / 'site-address.sh', host, port], check=True)
    exposure = ask('QSVC_EXPOSURE', 'Access via private LAN/VPN or approved public edge (private/public)', 'private')
    if guided and Path('/proc/meminfo').is_file():
        kib = int(Path('/proc/meminfo').read_text().splitlines()[0].split()[1])
        if kib < 8 * 1024 * 1024:
            ask('QSVC_TEST_MODE', 'Experimental small LAN test only (yes/no)', 'no')
    if v.get('QSVC_TEST_MODE', 'no') not in ('yes', 'no'):
        raise ValueError('QSVC_TEST_MODE must be yes or no')
    if v.get('QSVC_TEST_MODE') == 'yes' and exposure != 'private':
        raise ValueError('Small test mode requires private access')
    if exposure not in ('private', 'public'):
        raise ValueError('Invalid access profile')
    bundled = any((HERE.parent / 'packages').glob('*.rpm')) or any((HERE.parent / 'packages').glob('*.deb'))
    airgap_default = 'yes' if (exposure == 'private' and bundled) else 'no'
    airgap_mode = v.setdefault('QSVC_AIRGAP_MODE', airgap_default)
    if airgap_mode not in ('yes', 'no'):
        raise ValueError('QSVC_AIRGAP_MODE must be yes or no')
    if airgap_mode == 'yes' and exposure != 'private':
        raise ValueError('Air-gapped mode requires private Intranet exposure')
    update_channel = v.setdefault('QSVC_UPDATE_CHANNEL', 'security')
    if update_channel not in ('security', 'stable', 'pilot'):
        raise ValueError('QSVC_UPDATE_CHANNEL must be security, stable or pilot')
    if exposure == 'public':
        if host == ip or '.' not in host or not ask('QSVC_ADMIN_NETWORKS', 'Private admin CIDRs, space separated'):
            raise ValueError('Public profile requires a DNS name and restricted administration networks')
    mode = ask('QSVC_DATABASE_MODE', 'Database (local/existing)', 'local')
    if mode not in ('local', 'existing') or (mode == 'existing' and guided):
        raise ValueError('For an existing database, use a reviewed answers file with connection details')
    v.setdefault('QSVC_APPLY_MIGRATIONS', 'yes' if mode == 'local' else 'no')
    ask('QSVC_INSTALL_PACKAGES', 'Install prerequisites from bundled packages or approved repositories (yes/no)',
        'yes' if bundled else 'no')
    if airgap_mode == 'yes' and v['QSVC_INSTALL_PACKAGES'] == 'yes' and not bundled:
        raise ValueError('Air-gapped mode cannot download OS packages online. Bundle offline packages or preinstall prerequisites and set QSVC_INSTALL_PACKAGES=no.')
    if any(v[k] not in ('yes', 'no') for k in ('QSVC_INSTALL_PACKAGES', 'QSVC_APPLY_MIGRATIONS')):
        raise ValueError('Use yes or no for installation and migration settings')
    if mode == 'existing' and not (v.get('QSVC_ADMIN_EMAILS') or v.get('QSVC_ADMIN_EMAIL')):
        raise ValueError('Specify QSVC_ADMIN_EMAILS for the existing site or create an administrator')
    if mode == 'local' or v.get('QSVC_ADMIN_EMAIL') or v.get('QSVC_ADMIN_PASSWORD_FILE'):
        if not re.fullmatch(r'[^@\s]+@[^@\s]+\.[^@\s]+', ask('QSVC_ADMIN_EMAIL', 'First administrator email')):
            raise ValueError('Enter a valid administrator email')
        if guided:
            password = getpass.getpass('First administrator password (12–72 bytes): ')
            if password != getpass.getpass('Repeat password: '):
                raise ValueError('Passwords do not match')
        else:
            password = private_file(Path(v.get('QSVC_ADMIN_PASSWORD_FILE', ''))).rstrip('\r\n')
        if len(password) < 12 or len(password.encode()) > 72 or any(c in password for c in '\r\n\0'):
            raise ValueError('Use a single-line administrator password of at least 12 characters and up to 72 bytes')
        pw_file = args.output.parent / 'admin.password'
        with pw_file.open('x') as f:
            f.write(password + '\n')
        v['QSVC_ADMIN_PASSWORD_FILE'] = str(pw_file)
    tls = ask('QSVC_TLS_MODE', 'TLS (internal/organisation)',
              'organisation' if exposure == 'public' or v.get('QSVC_TLS_CERT') else 'internal')
    if tls == 'internal' and exposure == 'private':
        if any(v.get(k) for k in ('QSVC_TLS_CERT', 'QSVC_TLS_KEY', 'QSVC_TLS_CA')):
            raise ValueError('Use organisation TLS mode with supplied certificate files')
        v.update(internal_tls(ip, host, PKI))
    elif tls == 'organisation':
        if exposure == 'public' and v.get('QSVC_TLS_CA'):
            raise ValueError('Public access requires a publicly trusted certificate')
        for key, label in [('QSVC_TLS_CERT', 'Certificate chain'), ('QSVC_TLS_KEY', 'Private key'),
                           ('QSVC_TLS_CA', 'Optional CA bundle')]:
            if key == 'QSVC_TLS_CA' and exposure == 'public':
                continue
            path = ask(key, label + ' path')
            if not path and key == 'QSVC_TLS_CA':
                continue
            if not Path(path).is_absolute() or not Path(path).is_file():
                raise ValueError(f'Supply a readable absolute file path for {key}')
    else:
        raise ValueError('Public access requires organisation TLS')
    with args.output.open('x') as f:
        for key, value in v.items():
            f.write(f'{key}={shlex.quote(value)}\n')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    parser.add_argument('--workspace', nargs=3, metavar=('IP', 'HOST', 'PORT'))
    parser.add_argument('--answers', type=Path)
    parser.add_argument('--silent', action='store_true')
    parser.add_argument('--keys', type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    if os.geteuid() or not args.output.is_absolute() or args.output.parent.stat().st_uid or args.output.parent.stat().st_mode & 0o077:
        parser.error('Use sudo and a private root-owned directory for the generated configuration')
    try:
        configure(args)
    except (ValueError, OSError, EOFError, subprocess.SubprocessError) as error:
        parser.error(str(error))
