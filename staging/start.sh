#!/bin/bash
set -eu
: "${FRONTEND_URL:?}"
export GITHUB_CALLBACK_URL="${RENDER_EXTERNAL_URL:?}/api/auth/github/callback"
export PORT=3001 REDIS_TLS=true
export DEMO_ENABLED=false
: "${GITHUB_CLIENT_ID:?}" "${GITHUB_CLIENT_SECRET:?}" "${JWT_SECRET:?}" "${GITHUB_TOKEN_ENCRYPTION_KEY:?}"
: "${REDIS_HOST:?}" "${REDIS_PORT:?}" "${REDIS_PASSWORD:?}" "${MONGODB_URI:?}" "${AI_SERVICE_SECRET:?}" "${AI_SERVICE_URL:?}"
node -e '
  try {
    const frontend = new URL(process.env.FRONTEND_URL);
    if (frontend.protocol !== "https:" || frontend.origin !== process.env.FRONTEND_URL ||
        frontend.origin === new URL(process.env.RENDER_EXTERNAL_URL).origin) throw Error();
  } catch {
    console.error("FRONTEND_URL debe ser un origen HTTPS exacto sin ruta ni barra final");
    process.exit(1);
  }
  try {
    const uri = new URL(process.env.MONGODB_URI);
    if (uri.protocol !== "mongodb+srv:" || uri.pathname !== "/codescribe_staging") throw Error();
  } catch {
    console.error("Se requiere la base Atlas codescribe_staging");
    process.exit(1);
  }
'
[[ "$AI_SERVICE_URL" == https://* ]] || exit 1
if [[ -n "${GOOGLE_VERIFICATION_FILE:-}" ]]; then
  [[ "$GOOGLE_VERIFICATION_FILE" =~ ^google[a-f0-9]{16}\.html$ ]] || exit 1
  printf 'google-site-verification: %s' "$GOOGLE_VERIFICATION_FILE" > "/var/www/html/$GOOGLE_VERIFICATION_FILE"
fi
cd /app
setpriv --reuid=node --regid=node --init-groups node dist/main &
nginx -g 'daemon off;' &
wait -n
exit 1
