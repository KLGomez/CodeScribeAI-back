#!/bin/bash
# Staging efímero. Las claves y los datos se descartan al recrear el servicio.
set -eu
export FRONTEND_URL="${RENDER_EXTERNAL_URL:?}"
export GITHUB_CALLBACK_URL="$FRONTEND_URL/api/auth/github/callback"
export GITHUB_CLIENT_ID=offline GITHUB_CLIENT_SECRET=offline
export MONGODB_URI=mongodb://127.0.0.1:27017/codescribe REDIS_HOST=127.0.0.1
export PORT=3001
random_hex() { node -p "require('crypto').randomBytes($1).toString('hex')"; }
JWT_SECRET=$(random_hex 32)
GITHUB_TOKEN_ENCRYPTION_KEY=$(random_hex 16)
REDIS_PASSWORD=$(random_hex 32)
export JWT_SECRET GITHUB_TOKEN_ENCRYPTION_KEY REDIS_PASSWORD
install -d -o node -g node /tmp/staging-db
cd /tmp/staging-db
setpriv --reuid=node --regid=node --init-groups mongod --bind_ip 127.0.0.1 --dbpath . --wiredTigerCacheSizeGB 0.25 --quiet &
setpriv --reuid=node --regid=node --init-groups redis-server --bind 127.0.0.1 --requirepass "$REDIS_PASSWORD" --save "" &
cd /app
setpriv --reuid=node --regid=node --init-groups node dist/main &
nginx -g 'daemon off;' &
wait -n
exit 1
