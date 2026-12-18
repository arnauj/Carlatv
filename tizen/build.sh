#!/usr/bin/env bash
# Genera la app de CarlaTV para televisores Samsung (Tizen).
#
#   ./tizen/build.sh [dirección de tu CarlaTV]
#   p. ej. ./tizen/build.sh http://tv.midominio.es/
#
# Resultado en tizen/dist/:
#   CarlaTV.wgt                  el paquete (firmado si está instalado el CLI de Tizen)
#   usb/userwidget/CarlaTV.wgt   copia en la carpeta que leen las teles antiguas (2015-2017) desde un USB
#
# Sin dirección, la app la pregunta la primera vez que se abre en la tele.
# Para firmar hace falta Tizen Studio CLI (comando `tizen`) y un perfil de
# certificados; si no hay perfil, se crea uno («CarlaTV») con un certificado
# de autor propio y el de distribuidor público de Tizen.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$HERE")"
OUT="$HERE/dist"
BUILD="$OUT/app"
BASE="${1:-}"
PROFILE="${TIZEN_PROFILE:-CarlaTV}"
TIZEN="${TIZEN:-$(command -v tizen || ls "$HOME"/tizen-studio/tools/ide/bin/tizen 2>/dev/null || true)}"

rm -rf "$OUT"
mkdir -p "$BUILD" "$OUT/usb/userwidget"

cp "$HERE/config.xml" "$BUILD/config.xml"
cp "$ROOT/web/public/pwa-512.png" "$BUILD/icon.png"

# index.html = el receptor tv.html en «modo app»: sala.php se pide a la
# dirección guardada (o a la que se pasa aquí) y usa las API de la tele.
python3 - "$ROOT/web/public/tv.html" "$BUILD/index.html" "$BASE" <<'PY'
import json, sys
src, dst, base = sys.argv[1], sys.argv[2], sys.argv[3].strip()
if base:
    if not base.startswith(("http://", "https://")):
        base = "http://" + base
    if not base.endswith("/"):
        base += "/"
html = open(src, encoding="utf-8").read()
inject = (
    '<script src="$WEBAPIS/webapis/webapis.js"></script>\n'
    "<script>window.CARLATV_APP = true; window.CARLATV_BASE = %s;</script>\n" % json.dumps(base)
)
assert html.count("</head>") == 1
open(dst, "w", encoding="utf-8").write(html.replace("</head>", inject + "</head>"))
PY

if [ -n "$TIZEN" ] && [ -x "$TIZEN" ]; then
  if ! "$TIZEN" security-profiles list 2>/dev/null | grep -qw "$PROFILE"; then
    echo "Creando el perfil de firma «$PROFILE»…"
    CERTS="$HOME/.carlatv-tizen"
    mkdir -p "$CERTS"
    PASS="${TIZEN_CERT_PASSWORD:-carlatv}"
    [ -f "$CERTS/author.p12" ] || "$TIZEN" certificate -a CarlaTV -p "$PASS" -c ES -n CarlaTV -f author -- "$CERTS" >/dev/null
    "$TIZEN" security-profiles add -f -A -n "$PROFILE" -a "$CERTS/author.p12" -p "$PASS" >/dev/null
    # Sin llavero del sistema (Linux sin escritorio) el CLI no sabe leer las
    # contraseñas cifradas (.pwd) y falla con «Invalid password»: las
    # dejamos en claro en el perfil (son certificados solo para esta app).
    XML="$("$TIZEN" security-profiles list 2>/dev/null | sed -n "s/^Loaded in '\(.*\)'.*/\1/p")"
    if [ -f "$XML" ]; then
      python3 - "$XML" "$PROFILE" "$PASS" <<'PY'
import re, sys
path, name, pw = sys.argv[1:4]
xml = open(path, encoding="utf-8").read()
def fix(block):
    block = re.sub(r'(distributor="0" key="[^"]*" password=")[^"]*\.pwd(")', lambda m: m.group(1) + pw + m.group(2), block)
    return re.sub(r'(distributor="1" key="[^"]*tizen-distributor-signer\.p12" password=")[^"]*\.pwd(")', r"\1tizenpkcs12passfordsigner\2", block)
xml = re.sub(r'<profile name="%s">.*?</profile>' % re.escape(name), lambda m: fix(m.group(0)), xml, flags=re.S)
open(path, "w", encoding="utf-8").write(xml)
PY
    fi
  fi
  "$TIZEN" package -t wgt -s "$PROFILE" -o "$OUT" -- "$BUILD" >/dev/null || true
  WGT="$(ls "$OUT"/*.wgt 2>/dev/null | head -1)"
  if [ -z "$WGT" ]; then
    echo "ERROR: no se pudo firmar el paquete. Mira el registro del CLI de Tizen (tizen-studio-data/cli/logs/cli.log)." >&2
    exit 1
  fi
  [ "$WGT" = "$OUT/CarlaTV.wgt" ] || mv "$WGT" "$OUT/CarlaTV.wgt"
  echo "Paquete firmado con el perfil «$PROFILE»."
else
  echo "AVISO: no encuentro el CLI de Tizen; el paquete queda SIN FIRMAR. TizenBrew Installer lo firma al instalarlo; para «tizen install» hay que firmarlo." >&2
  (cd "$BUILD" && zip -qr "$OUT/CarlaTV.wgt" .)
fi

cp "$OUT/CarlaTV.wgt" "$OUT/usb/userwidget/CarlaTV.wgt"
rm -rf "$BUILD"
echo "Listo: $OUT/CarlaTV.wgt"
