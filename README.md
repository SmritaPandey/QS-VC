# QS-VC: Quantum-Safe Video Conferencing

> Quantum-safe, end-to-end encrypted video meetings built on NIST-standardized post-quantum cryptography: ML-KEM-1024 (NIST FIPS 203) key exchange, ML-DSA-87 (NIST FIPS 204) signed key distribution and AES-256-GCM per-frame media encryption, on by default in Chrome, Edge, Safari and Firefox. The media server forwards packets it cannot decrypt; keys rotate whenever someone leaves, and every participant can compare a meeting security code.

---

## Architecture

```
┌────────────────┐     ┌──────────────┐     ┌─────────────┐
│   Web Client   │◄───►│  Signaling   │◄───►│  SFU (media  │
│   (React 18)   │ WS  │  (Node.js)   │ HTTP│  soup)       │
└────────────────┘     └──────┬───────┘     └─────────────┘
                              │
         ┌────────────────────┼────────────────────┐
         │                    │                    │
   ┌─────▼─────┐       ┌─────▼─────┐       ┌─────▼──────┐
   │    Auth    │       │  Meeting  │       │  Recording │
   │  Service   │       │  Service  │       │   Service  │
   └─────┬─────┘       └─────┬─────┘       └─────┬──────┘
         │                    │                    │
    ┌────▼────────────────────▼────────────────────▼────┐
    │            PostgreSQL 16  +  Redis 7              │
    └───────────────────────────────────────────────────┘
```

## Tech Stack

| Layer | Technology |
|-------|-----------|
| **Frontend** | React 18 + TypeScript + Vite |
| **Desktop** | Electron 28 |
| **SFU** | mediasoup (Node.js) |
| **Signaling** | WebSocket + JSON-RPC 2.0 |
| **Backend** | Express.js + Zod validation |
| **Database** | PostgreSQL 16 + Redis 7 |
| **Storage** | MinIO (S3-compatible) |
| **TURN/STUN** | coturn |
| **Reverse Proxy** | Caddy (managed internal TLS for intranet; automatic public certificates for AWS) |
| **CI/CD** | GitHub Actions |
| **Containerization** | Docker Compose |

## Services

| Service | Port | Description |
|---------|------|-------------|
| **SFU** | 4000 | mediasoup-based Selective Forwarding Unit |
| **Signaling** | 4001 | WebSocket signaling server (JSON-RPC 2.0) |
| **Auth** | 4002 | JWT authentication, user management, RBAC |
| **Meeting** | 4003 | Meeting CRUD, scheduling, participant tracking |
| **Recording** | 4004 | Authorized recording lifecycle and configured S3 storage |
| **MCU** | 4005 | Optional development control scaffold |
| **Web** | 5173 | React frontend (Vite dev server) |

## Prerequisites

- **Node.js** ≥ 20.0.0
- **Docker** & **Docker Compose** (for infrastructure services)
- **PostgreSQL 16** (via Docker or local)
- **Redis 7** (via Docker or local)

## Quick Start

### 1. Start infrastructure

```bash
docker compose up -d postgres redis minio coturn
```

For Node services running on the host, set `POSTGRES_PORT=5434` in the root
`.env`. This is the port published by the development Compose file. Containers
reach PostgreSQL at `postgres:5432`. Use the same host database configuration for
migrations and the dev services. An allowlisted admin email needs an active
account and password in that database.


### 2. Install dependencies

Mediasoup builds its worker locally because its prebuilt installer uses the tar 7 API.
Use Node 22 or later and have Python with pip, Make, and a C++ compiler installed.

```bash
MEDIASOUP_SKIP_WORKER_PREBUILT_DOWNLOAD=true npm ci
```

### 3. Run database migrations

```bash
npm run db:migrate
```

### 4. Start all services (development)

```bash
npm run dev
```

Verify database access at http://localhost:4002/ready before signing in.

This starts all 5 backend services and the web frontend concurrently.

### 5. Open the app

Visit **http://localhost:5173**

## Docker (Full Stack)

```bash
# Development
docker compose up

# Production intranet (Caddy issues a private internal CA certificate)
docker compose -f docker-compose.prod.yml up -d
```

For a Linux intranet deployment, use the [production intranet runbook](docs/PRODUCTION_INTRANET.md).
The production Compose profile is a single-signaling-instance deployment; the
local `start-intranet.js` launcher remains a development tool.

## Testing

```bash
# Run all tests
npm test

# Watch mode
npm run test:watch

# Coverage report
npm run test:coverage
```

## Project Structure

```
QS_VC/
├── architecture/          # 13 architecture documents
├── db/migrations/         # PostgreSQL migrations
├── docs/                  # OpenAPI spec + User Manual
├── frontend/
│   ├── web/               # React + Vite web client
│   └── desktop/           # Electron desktop client
├── services/
│   ├── sfu/               # mediasoup SFU server
│   ├── signaling/         # WebSocket signaling
│   ├── auth/              # Authentication & identity
│   ├── meeting/           # Meeting orchestration
│   └── recording/         # Recording management
├── shared/                # Shared validation schemas
├── nginx/                 # Reverse proxy config
├── certs/                 # SSL certificates
├── docker-compose.yml     # Development stack
└── docker-compose.prod.yml # Production stack
```

## Documentation

- [System Architecture](architecture/01_system_architecture.md)
- [Component Design](architecture/02_component_design.md)
- [AI Architecture](architecture/03_ai_architecture.md)
- [Quantum Security](architecture/04_quantum_security.md)
- [Deployment Models](architecture/05_deployment_models.md)
- [Database Design](architecture/06_database_design.md)
- [API Structure](architecture/07_api_structure.md)
- [UI/UX Design](architecture/08_ui_ux_design.md)
- [DevOps Pipeline](architecture/09_devops_pipeline.md)
- [Roadmap](architecture/10_roadmap.md)
- [OpenAPI Spec](docs/openapi.yaml)
- [User Manual](docs/USER_MANUAL.md)

## Default Dev Credentials

| Service | Credential |
|---------|-----------|
| PostgreSQL | `qsvc` / `qsvc_dev_2025` |
| MinIO Console | `qsvc_minio` / `qsvc_minio_secret` (http://localhost:9001) |
| Admin User | `admin@qsvc.dev` / `admin123` |

## License

Proprietary — All rights reserved.
