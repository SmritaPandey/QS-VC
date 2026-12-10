FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
WORKDIR /app
COPY services/recording/package.json ./
COPY services/recording/package-lock.json ./package-lock.json
RUN npm ci
COPY services/recording/tsconfig.json ./
COPY services/recording/src/ ./src/
COPY shared/entitlements.cjs shared/entitlements.d.cts shared/plan-levels.json shared/recording-storage-gib.json \
     shared/service-secrets.cjs shared/service-secrets.d.cts /shared/
RUN npm run build

FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS runtime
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
