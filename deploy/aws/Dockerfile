FROM node:22-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip make g++ ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/qsvc
ENV PUPPETEER_SKIP_DOWNLOAD=true
# Dependency manifests first: `npm ci` (including the mediasoup worker) is reused from the
# Docker layer cache on every release that does not change a package.json or the lockfile.
COPY package.json package-lock.json ./
COPY services/sfu/package.json services/sfu/
COPY services/signaling/package.json services/signaling/
COPY services/auth/package.json services/auth/
COPY services/meeting/package.json services/meeting/
COPY services/recording/package.json services/recording/
COPY services/mcu/package.json services/mcu/
COPY frontend/web/package.json frontend/web/
# mediasoup uses the tar 7 streaming API to unpack prebuilt workers.
RUN MEDIASOUP_SKIP_WORKER_PREBUILT_DOWNLOAD=true npm ci
COPY services ./services
COPY shared ./shared
COPY db ./db
COPY deploy/aws/prepare-demo-db.cjs ./deploy/aws/prepare-demo-db.cjs
RUN npm run build:sfu && npm run build:signaling && npm run build:auth \
    && npm run build:meeting && npm run build:recording \
    && npm prune --omit=dev --ignore-scripts
RUN mkdir -p /opt/qsvc/certs && node -e "fetch('https://truststore.pki.rds.amazonaws.com/ap-south-1/ap-south-1-bundle.pem').then(r=>{if(!r.ok)throw Error('RDS CA download failed');return r.text()}).then(p=>require('fs').writeFileSync('/opt/qsvc/certs/rds-ca.pem',p))"

FROM node:22-bookworm-slim AS runtime
RUN apt-get update \
    && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends ca-certificates espeak-ng ffmpeg \
    && rm -rf /var/lib/apt/lists/* /usr/local/lib/node_modules \
        /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
WORKDIR /opt/qsvc
COPY --from=build /opt/qsvc ./
ENV NODE_ENV=production
USER node
CMD ["node", "services/auth/dist/index.js"]
