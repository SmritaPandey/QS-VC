FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
WORKDIR /app
COPY services/auth/package.json ./
COPY services/auth/package-lock.json ./package-lock.json
RUN npm ci
COPY services/auth/tsconfig.json ./
COPY services/auth/src/ ./src/
COPY shared/ /shared/
RUN npm run build

FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS runtime
WORKDIR /app
COPY services/auth/package.json ./
COPY services/auth/package-lock.json ./package-lock.json
RUN npm ci --omit=dev
# Latest Alpine security fixes; drop npm/yarn/corepack, which the service never uses at runtime.
RUN apk upgrade --no-cache \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
              /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY --from=0 /app/dist ./dist
COPY shared/ /shared/
# Shared CommonJS modules live at /shared and use dependencies installed here.
ENV NODE_PATH=/app/node_modules
EXPOSE 4002
CMD ["node", "dist/index.js"]
