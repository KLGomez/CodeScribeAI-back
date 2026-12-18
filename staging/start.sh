#!/bin/bash
set -eu
export FRONTEND_URL="${RENDER_EXTERNAL_URL:?}"
export GITHUB_CALLBACK_URL="$FRONTEND_URL/api/auth/github/callback"
export PORT=3001 REDIS_TLS=true
export DEMO_ENABLED=false
: "${GITHUB_CLIENT_ID:?}" "${GITHUB_CLIENT_SECRET:?}" "${JWT_SECRET:?}" "${GITHUB_TOKEN_ENCRYPTION_KEY:?}"
: "${REDIS_HOST:?}" "${REDIS_PORT:?}" "${REDIS_PASSWORD:?}" "${MONGODB_URI:?}" "${AI_SERVICE_SECRET:?}" "${AI_SERVICE_URL:?}"
node -e '
  try {
    const uri = new URL(process.env.MONGODB_URI);
    if (uri.protocol !== "mongodb+srv:" || uri.pathname !== "/codescribe_staging") throw Error();
  } catch {
    console.error("Se requiere la base Atlas codescribe_staging");
    process.exit(1);
  }
'
[[ "$AI_SERVICE_URL" == https://* ]] || exit 1
cd /app
setpriv --reuid=node --regid=node --init-groups node dist/main &
nginx -g 'daemon off;' &
wait -n
exit 1
