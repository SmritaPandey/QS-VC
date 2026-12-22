#!/usr/bin/env bash
# Run from trusted installer tools, after verifying both signatures and the inventory.
set -euo pipefail
cd "$1"
for file in VERSION TARGET bin/openssl bin/node native-linux/{setup.sh,configure.py,site-address.sh,qsvc-native,EULA.txt,activate.py,create-admin.cjs} \
  services/{auth,sfu,signaling,meeting,recording}/dist/index.js frontend/web/dist/index.html \
  shared/database.cjs db/migrate.js trial/{license-public.pem,state.cjs,gateway.cjs,stop-at-expiry.cjs} node_modules/pg/package.json; do
  [[ -s $file ]] || { echo "Incomplete native release: $file" >&2; exit 1; }
done
[[ $(cat VERSION) =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.]+)?$ ]]
[[ $(cat TARGET) =~ ^(el9|ubuntu24.04)-x86_64$ ]]
[[ $(bin/node -p 'process.versions.node.split(".")[0]') == 22 ]]
[[ ! -e qsvc-intranet-images.tar && ! -e docker-compose.prod.yml ]]
