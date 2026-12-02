# AWS demo deployment (separate from Windows intranet)

## Proposed AWS resources — approval required before creation

- Region: Mumbai, ap-south-1; existing default VPC shared with private qs-db.
- One Amazon Linux 2023 x86_64 EC2 t3.small (2 vCPU, 2 GiB RAM) for a light demo; t3.medium is an optional paid-plan upgrade.
- 40 GiB encrypted gp3 root disk; one Elastic IPv4 address.
- Instance metadata requires IMDSv2; CPU credits Standard to avoid surplus-credit fees.
- EC2 role: SSM administration without public SSH, plus object access limited to the private recordings bucket prefixes.
- No load balancer, NAT gateway, Kubernetes or RDS Proxy for this demo.
- Internet inbound: TCP 80/443; TCP/UDP 3478; TCP/UDP 40000–40100 (media);
  UDP 49152–49200 (TURN relay). No SSH, database or internal service ports exposed.
- RDS inbound 5432 must reference this backend's security group only, never an IP range.

AWS Pricing API returned t3.medium Linux Mumbai at $0.0448/hour on 2 November 2026:
$32.70 per 730-hour month, before storage, IPv4, database, data transfer and taxes.
Public IPv4 is $0.005/hour ($3.65 per 730 hours). Disk/database/transfer are additional.
This is a small demo host, not a production capacity guarantee or high-availability cluster.

## GitHub Actions production releases

The production workflow scans the AWS backend and web images before pushing them to
the private `qsvc-production` ECR repository in `ap-south-1`. The checked S3 release
archive carries the two ECR digests in `deploy/aws/release-images.env`. EC2 pulls
both images before replacing the release files, then runs the existing storage
check, migrations, and service startup with those same image references.

Before enabling this workflow on an existing host, apply the ECR changes in
`backend-stack.json` with `CAPABILITY_IAM`. Set `GitHubDeployRoleName` to the
existing role named by `QSVC_DEPLOY_ROLE_ARN`. If the host or ECR repository is
managed separately, apply the equivalent repository and repository-scoped IAM
policies to the actual GitHub deploy role and EC2 instance role. Keep the image
digests for any release you may need to restore.

If GitHub Actions reports `AccessDeniedException` for
`ecr:GetAuthorizationToken`, confirm the existing stack has
`GitHubDeployRoleName` set to the role name from the failed run. For a separately
managed role and an existing ECR repository, an IAM administrator can apply the
same publish policy from the template:

```bash
set -euo pipefail
role=QSVCGitHubDeployRole
repository_arn=$(aws ecr describe-repositories --region ap-south-1 \
  --repository-names qsvc-production --query 'repositories[0].repositoryArn' --output text)
publish_policy=$(jq -ce --arg arn "$repository_arn" \
  '.Resources.GitHubPublishProductionImages.Properties.PolicyDocument
   | (.Statement[] | select(.Resource["Fn::GetAtt"]? != null) | .Resource) = $arn' \
  deploy/aws/backend-stack.json)
aws iam put-role-policy --role-name "$role" \
  --policy-name QSVCPublishProductionImages --policy-document "$publish_policy"
```

Run this with the production AWS account selected and substitute the role name
if it differs. The token action requires `Resource: "*"`. Image actions are
scoped to the private repository. Rerun the failed deployment after the
policy is applied.

For manual Compose commands on a deployed host, pass both env files in order
(`--env-file deploy/aws/.env --env-file deploy/aws/release-images.env`). The
setup steps below use local image tags for an initial manual deployment.

## Deployment sequence

For the Cloudflare website + AWS backend split, `DOMAIN` is
`backend.qsvcmeet.com`, while `WEB_URL` stays `https://qsvcmeet.com` and
`CORS_ORIGINS` includes the public website origins. TURN uses the backend
hostname, with a DNS-only record so media goes directly to the server.
Do not move the public website's A record away from Cloudflare.

`backend-stack.json` prepares the host, Elastic IP, SSM administration role and
the backend-only RDS ingress rule. It does not deploy application source or
credentials, change DNS, migrate the database or start the application. Create
it in Mumbai only after cost and security-access approval, using the existing
database VPC and an Internet-routed subnet. Never put credentials in stack inputs
or EC2 user data. The stack creates an IAM role and needs `CAPABILITY_IAM`.

1. Approve cost and creation of the EC2 role/security groups/public service ports.
2. Launch using bootstrap.sh as user data, encrypted disk and IMDSv2 required.
3. Attach a stable Elastic IP. Allow backend security-group access on the private RDS
   security group; remove all other RDS ingress. Keep PubliclyAccessible=false.
4. Send a source archive excluding .git, .env*, .aws, node_modules, dist and credentials
   through a private temporary S3 transfer location. Use SSM to download/extract to
   /opt/qsvc. Remove the transfer object after verification; never make the bucket public.
5. Enter the two restricted application URLs privately in /opt/qsvc/deploy/aws/.env (mode 0600).
   Use qs_auth_app for AUTH_DATABASE_URL and qs_meeting_app for MEETING_DATABASE_URL.
   Use qsvcadmin only in MIGRATION_DATABASE_URL while running maintenance.
   Use .env.example for nonsecret settings. Generate JWT_SECRET and TURN_SECRET
   on the server. Set SFU_ANNOUNCED_IP to the Elastic IP.
6. Build: docker compose -f deploy/aws/compose.yml --env-file deploy/aws/.env build
7. Migrate before starting traffic:
   docker compose -f deploy/aws/compose.yml --env-file deploy/aws/.env --profile maintenance run --rm migrate
8. Run the demo-only guard before public access:
   docker compose -f deploy/aws/compose.yml --env-file deploy/aws/.env --profile maintenance run --rm -e QSVC_DEMO_DATABASE=yes migrate node deploy/aws/prepare-demo-db.cjs
   This disables the schema's seeded development administrator. It has
   a known demo password. Create synthetic accounts using auth's demo account tool;
   save generated credentials to a private file and never put them in logs/source.
   The demo account tool must use the same verified TLS settings as the services.
9. Start: docker compose -f deploy/aws/compose.yml --env-file deploy/aws/.env up -d
10. Verify /ready internally for auth/meeting; verify SQL migrations, login/logout,
    persisted contact enquiries and authenticated meeting scheduling against RDS.
11. Update backend.qsvcmeet.com A record to the Elastic IP at the authoritative DNS provider after checking existing
    A/AAAA/CAA records. Preserve mail/MX/TXT records. Caddy obtains/renews HTTPS after
    DNS reaches the server. Keep the record DNS-only for TURN/media. After HTTPS is
    verified, set the Cloudflare Worker runtime `BACKEND_ORIGIN` to
    `https://backend.qsvcmeet.com`. Frontend API/WebSocket URLs use the public
    website origin. Preserve the public website's current Cloudflare routing.
12. Test HTTPS, two external devices, camera/mic, chat, screen share, reconnect and TURN.

Cloud recording requires RECORDING_BUCKET from the stack output and the instance role’s scoped S3 permissions. The bucket blocks public access, requires TLS, and encrypts objects. No automatic deletion lifecycle is configured: recordings stay until the host deletes them. Stack deletion retains the bucket to avoid accidental loss. Signed-in meeting owners record in their browser and upload on stop, with an 80 MiB upload cap and an earlier approximately 70 MiB capture cutoff. The host must keep the tab open until saving succeeds. Download happens only on request from the three-dot menu. Intentional share links are revocable; already-issued media URLs can last five minutes. S3 storage and data transfer consume credits or incur costs. Translation requires a separately configured available provider.
RDS migrations and private connectivity have not been executed by writing these files.

## Intranet on Windows

Keep the existing local database. This AWS compose file is Linux-host-specific and must
not replace the Windows intranet configuration. Windows may run Linux services through
WSL2/Docker Desktop (organisation licensing permitting) or a supported Linux VM. Intranet
clients connect over LAN; remote staff connect through the organisation's VPN. Local DNS,
trusted HTTPS, identity, storage and language models must be available locally for offline use.
There is no database synchronisation or automatic AWS failover.

## Deployment smoke check

After every install or upgrade, run from a computer on the users' network:

```bash
npm run smoke:deploy -- https://<your-meeting-domain> [--ca <internal-ca.crt>] [--token <session token>]
```

It verifies TLS, the gateway, signaling → SFU service discovery, every published TURN server
(STUN answer plus an authenticated relay allocation) and the SFU's announced UDP media address
(a real ICE connectivity check, the same one browsers send). Exit code 0 means users can connect
and carry audio/video; any FAIL line names the setting to fix.

