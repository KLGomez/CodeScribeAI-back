#!/usr/bin/env bash
set -euo pipefail

# Backup automatizado de MongoDB con compresión y verificación SHA-256
# Uso: BACKUP_BASE_DIR=/var/backups/codescribe MONGO_CONTAINER=codescribe-mongo ./scripts/backup-mongo.sh

BACKUP_BASE_DIR="${BACKUP_BASE_DIR:-/var/backups/codescribe}"
MONGO_CONTAINER="${MONGO_CONTAINER:-codescribe-mongo}"
MONGO_DB="${MONGO_DB:-codescribe}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"

umask 077
[[ "$MONGO_DB" =~ ^[a-zA-Z0-9_-]+$ && "$RETENTION_DAYS" =~ ^[1-9][0-9]*$ ]] || exit 1
TIMESTAMP="$(date -u +%Y-%m-%d_%H%M%SZ)"
TARGET_DIR="${BACKUP_BASE_DIR}/${TIMESTAMP}"
ARCHIVE_FILE="${TARGET_DIR}/${MONGO_DB}-${TIMESTAMP}.archive.gz"

mkdir -p "${TARGET_DIR}"

echo "[$(date -u +%FT%TZ)] Iniciando mongodump de '${MONGO_DB}' desde '${MONGO_CONTAINER}'..."
if [[ -n "${MONGODB_URI:-}" ]]; then
  docker exec "${MONGO_CONTAINER}" mongodump --db="${MONGO_DB}" --uri="${MONGODB_URI}" --archive --gzip > "${ARCHIVE_FILE}"
else
  docker exec "${MONGO_CONTAINER}" mongodump --db="${MONGO_DB}" --archive --gzip > "${ARCHIVE_FILE}"
fi

if [[ ! -s "${ARCHIVE_FILE}" ]]; then
  echo "ERROR: El archivo de respaldo '${ARCHIVE_FILE}' está vacío." >&2
  rm -f "${ARCHIVE_FILE}"
  exit 1
fi

sha256sum "${ARCHIVE_FILE}" > "${ARCHIVE_FILE}.sha256"
echo "[$(date -u +%FT%TZ)] Backup generado: ${ARCHIVE_FILE} ($(stat -c%s "${ARCHIVE_FILE}" 2>/dev/null || wc -c < "${ARCHIVE_FILE}") bytes)"

# Purga segura solo si el backup actual fue exitoso y verificado
sha256sum -c "${ARCHIVE_FILE}.sha256"
while IFS= read -r -d '' dir; do
  name="${dir##*/}"
  [[ "$name" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{6}Z$ ]] || continue
  old="$dir/$MONGO_DB-$name.archive.gz"
  if [[ -f "$old" && -f "$old.sha256" ]]; then
    rm -- "$old" "$old.sha256"
    rmdir -- "$dir" 2>/dev/null || true
  fi
done < <(find "$BACKUP_BASE_DIR" -mindepth 1 -maxdepth 1 -type d -mtime +"$RETENTION_DAYS" -print0)
echo "[$(date -u +%FT%TZ)] Retención aplicada (>${RETENTION_DAYS} días)."
