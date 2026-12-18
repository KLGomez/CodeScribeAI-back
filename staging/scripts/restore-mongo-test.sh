#!/usr/bin/env bash
set -euo pipefail

# Prueba de restauración no destructiva hacia una base temporal
# Uso: ./scripts/restore-mongo-test.sh /var/backups/codescribe/.../codescribe-*.archive.gz

ARCHIVE_FILE="${1:-}"
MONGO_CONTAINER="${MONGO_CONTAINER:-codescribe-mongo}"
SOURCE_DB="${MONGO_DB:-codescribe}"
TEST_DB="${TEST_DB:-codescribe_restore_test}"

if [[ -z "${ARCHIVE_FILE}" || ! -f "${ARCHIVE_FILE}" ]]; then
  echo "Uso: $0 <ruta-al-archive.gz>" >&2
  exit 1
fi

[[ "$SOURCE_DB" =~ ^[a-zA-Z0-9_-]+$ && "$TEST_DB" =~ ^codescribe_restore_test(_[a-zA-Z0-9]+)?$ && "$SOURCE_DB" != "$TEST_DB" ]] || exit 1
TEST_DB="${TEST_DB}_$(date +%s)_$$_$RANDOM"
expected="$(awk 'NR==1 {print $1}' "${ARCHIVE_FILE}.sha256")"
[[ "$expected" =~ ^[a-f0-9]{64}$ && "$expected" == "$(sha256sum "$ARCHIVE_FILE" | cut -d' ' -f1)" ]] || exit 1

echo "[$(date -u +%FT%TZ)] Restaurando '${ARCHIVE_FILE}' en base temporal '${TEST_DB}'..."
cat "${ARCHIVE_FILE}" | docker exec -i "${MONGO_CONTAINER}" mongorestore \
  --archive --gzip --stopOnError --nsInclude="${SOURCE_DB}.*" \
  --nsFrom="${SOURCE_DB}.*" \
  --nsTo="${TEST_DB}.*"

echo "[$(date -u +%FT%TZ)] Verificando colecciones restauradas en '${TEST_DB}'..."
docker exec "${MONGO_CONTAINER}" mongosh --quiet --eval "
  const d = db.getSiblingDB('${TEST_DB}');
  const cols = d.getCollectionNames();
  print('Colecciones:', JSON.stringify(cols));
  if (!cols || cols.length === 0) { throw new Error('Restauración vacía'); }
  for (const c of cols) {
    print(' - ' + c + ': ' + d.getCollection(c).countDocuments());
  }
  d.dropDatabase();
"
echo "[$(date -u +%FT%TZ)] Prueba de restauración exitosa y base temporal eliminada."
