FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
WORKDIR /app
COPY services/recording/package.json ./
COPY services/recording/package-lock.json ./package-lock.json
RUN npm ci
COPY services/recording/tsconfig.json ./
COPY services/recording/src/ ./src/
COPY shared/entitlements.cjs shared/entitlements.d.cts shared/plan-levels.json shared/recording-storage-gib.json \
     shared/service-secrets.cjs shared/service-secrets.d.cts /shared/
RUN npm run build

FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS runtime
WORKDIR /app
COPY services/recording/package.json ./
COPY services/recording/package-lock.json ./package-lock.json
RUN npm ci --omit=dev
# Latest Alpine security fixes; drop npm/yarn/corepack, which the service never uses at runtime.
RUN apk upgrade --no-cache \
    && apk add --no-cache ffmpeg \
    && install -d -m 0700 -o node -g node /var/lib/qsvc-recording \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
              /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY --from=0 /app/dist ./dist
COPY shared/entitlements.cjs shared/plan-levels.json shared/recording-storage-gib.json \
     shared/service-secrets.cjs /shared/

EXPOSE 4004
CMD ["node", "dist/index.js"]
