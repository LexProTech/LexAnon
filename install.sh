#!/usr/bin/env bash
# Скачивает JSZip в папку vendor/
# Запустите один раз перед загрузкой расширения:  bash install.sh

set -e

JSZIP_VERSION="3.10.1"
DEST="vendor/jszip.min.js"

echo "Скачиваем JSZip v${JSZIP_VERSION}…"
curl -fsSL \
  "https://cdnjs.cloudflare.com/ajax/libs/jszip/${JSZIP_VERSION}/jszip.min.js" \
  -o "$DEST"

echo "✓ Сохранено: $DEST"
echo ""
echo "Теперь загрузите расширение в Chrome:"
echo "  chrome://extensions  →  «Режим разработчика»  →  «Загрузить распакованное»"
echo "  Укажите папку: $(pwd)"
