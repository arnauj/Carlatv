#!/usr/bin/env bash
# Instala CarlaTV en una tele Samsung (Tizen) por la red de casa.
#
#   ./tizen/instalar.sh <IP de la tele> [dirección de tu CarlaTV]
#   p. ej. ./tizen/instalar.sh 192.168.1.50 http://tv.midominio.es/
#
# Antes, en la tele: Apps → en el panel pulsa 1 2 3 4 5 → «Developer mode» ON,
# escribe la IP de este ordenador y reinicia la tele (mantén el botón de encendido).
# Necesita Tizen Studio CLI (comandos `tizen` y `sdb`).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
IP="${1:?Uso: $0 <IP de la tele> [dirección de tu CarlaTV]}"
STUDIO="${TIZEN_STUDIO:-$HOME/tizen-studio}"
export PATH="$PATH:$STUDIO/tools/ide/bin:$STUDIO/tools"
command -v tizen >/dev/null && command -v sdb >/dev/null || {
  echo "No encuentro Tizen Studio CLI. Instálalo desde https://developer.tizen.org/development/tizen-studio/download (CLI) o indica su carpeta con TIZEN_STUDIO=…" >&2
  exit 1
}

"$HERE/build.sh" "${2:-}"

echo "Conectando con la tele $IP…"
sdb connect "$IP" >/dev/null
SERIAL="$IP:26101"
sdb devices | grep -q "^$SERIAL" || {
  echo "La tele no responde. Comprueba que el modo desarrollador está activo con la IP de este ordenador y que reiniciaste la tele." >&2
  exit 1
}
tizen install -s "$SERIAL" -n CarlaTV.wgt -- "$HERE/dist"
echo "Hecho: busca «CarlaTV» en Apps de la tele."
