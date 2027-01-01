# CarlaTV

Reproductor IPTV (Xtream Codes) como **aplicación web progresiva (PWA)** que se instala en iPhone, Android y escritorio.

Se puede alojar en **GitHub Pages**, sin servidor. Si quieres reproducir `.mkv` en iPhone, puedes añadir un servidor opcional en Rust que hace el remux con ffmpeg.

- **TV en vivo**, **Películas** y **Series**, cada una con sus categorías.
- Carátulas, valoración, año, sinopsis, reparto, temporadas y episodios.
- **Búsqueda** instantánea en toda la lista, sin importar tildes ni mayúsculas.
- Filtro por idioma: «ES» muestra solo las categorías `ES - …`, `ES| …` o `ESPAÑA …`.
- Favoritos, «Continuar viendo» con progreso y paso automático al siguiente episodio, hasta el final de la serie.
- Guía de programación (EPG) de los canales, imagen en imagen (PiP) y pantalla completa.
- Varias listas, cada una con su nombre e icono. Se puede pegar el enlace M3U del proveedor (`get.php?username=…&password=…`) y los datos se rellenan solos.
- Aviso en Inicio cuando a la cuenta le queda una semana o menos.
- **Copia de seguridad** (Ajustes): un fichero con listas, favoritos, progreso y ajustes. Incluye las contraseñas de las listas.

## Arquitectura

La app funciona de **dos formas**, y elige sola la que corresponde:

```
 1) Modo directo (GitHub Pages, sin servidor)
 ┌───────────────────────────┐   HTTPS + CORS   ┌─────────────────┐
 │ PWA en GitHub Pages       │ ───────────────► │ Proveedor IPTV  │
 │ React + Web Worker + IDB  │ ◄─────────────── │ (Xtream Codes)  │
 └───────────────────────────┘                  └─────────────────┘

 2) Con servidor CarlaTV (opcional, en casa)
 ┌──────────────┐  HTTPS   ┌──────────────────────────┐   HTTP   ┌─────────────────┐
 │ PWA          │ ───────► │ Servidor CarlaTV (Rust)  │ ───────► │ Proveedor IPTV  │
 └──────────────┘          │ axum + reqwest + ffmpeg  │          └─────────────────┘
                           └──────────────────────────┘
```

### 1. Modo directo (por defecto en GitHub Pages)

El navegador habla directamente con el proveedor:

- Los catálogos se descargan y procesan en un **Web Worker**, fuera del hilo de la interfaz, y se guardan en **IndexedDB**. Con tu lista, la primera carga de películas tarda unos 8 s (unos 7,5 MB comprimidos); las siguientes tardan menos de 1 s. Se renuevan solos cada 6 horas.
- La búsqueda, los filtros y la paginación se hacen en el propio dispositivo.
- GitHub Pages va por HTTPS y el navegador no deja cargar `http://`. Por eso:
  - si la URL del proveedor es `http://` (sin puerto o en el 80), la app prueba automáticamente su versión `https://`. Tu proveedor está detrás de Cloudflare y responde por HTTPS con CORS abierto, así que funciona;
  - las carátulas y logos `http://` se sirven a través de [images.weserv.nl](https://images.weserv.nl), una caché de imágenes pública que las entrega por HTTPS.

- **`.mkv` en iPhone sin servidor:** Safari no abre Matroska, así que la app lo re-empaqueta en el propio navegador (`web/src/mkv/`). Lee el fichero por partes con peticiones Range, extrae las pistas, construye MP4 fragmentado y se lo pasa a `ManagedMediaSource` (iOS 17.1 o posterior). No recodifica nada: H.264/H.265 con AAC, AC-3, E-AC-3 o MP3. Usa el índice (Cues) para saltar y, si el fichero no lo tiene, estima la posición. Elige la pista de audio en español si existe. Si el proveedor no admite peticiones Range desde el navegador (Safari manda antes una petición `OPTIONS` que algunos proveedores rechazan), lee el fichero de principio a fin: saltar hacia delante descarga hasta ese punto y retroceder vuelve a empezar la descarga.
  - Si el audio es DTS, TrueHD u Opus, se reproduce sin sonido y se avisa.
  - Si el proveedor redirige a una dirección `http://` o no permite leer por partes, el navegador no puede hacerlo: entonces queda VLC, Infuse o el servidor CarlaTV.

### 2. Servidor CarlaTV en Rust (opcional)

Se configura en *Ajustes → Servidor CarlaTV* y se usa en estos casos:

1. **Modo compatible:** re-empaqueta `.mkv` y audio AC3 a HLS con `ffmpeg`, sin recodificar el vídeo, para que se vean en iPhone. La línea de tiempo permite saltar a cualquier punto.
2. **Proveedores solo HTTP:** hace de proxy, firmado con HMAC, de la API, las imágenes y el vídeo, y reescribe las listas HLS.
3. **Catálogo en el servidor:** guarda y pagina el catálogo, de modo que el móvil no lo descarga entero.

El servidor también sirve la propia web, así que puedes usarlo sin GitHub Pages. Si lo usas junto con Pages, acepta peticiones de otros dominios (CORS) y se protege con `APP_PASSWORD`: la app se autentica con un token, no con cookies.

## Publicar en GitHub Pages

1. En GitHub, ve a **Settings → Pages → Build and deployment → Source** y elige **GitHub Actions**.
2. Haz merge de esta rama en `main`. El workflow `.github/workflows/pages.yml` compila `web/` y la publica en `https://arnauj.github.io/Carlatv/`.
   - Se ejecuta con cada push a `main` que toque `web/`, o a mano desde *Actions → GitHub Pages → Run workflow*.
3. Abre la URL en el móvil e instálala (ver abajo). La primera vez te pedirá los datos de tu lista.

> **Repositorio privado:** GitHub Pages en repositorios privados necesita un plan de pago (Pro, Team o Enterprise). Con el plan gratuito tendrías que hacer público el repositorio. El código no contiene tus credenciales: se introducen en la app y se guardan solo en tu dispositivo. Ten en cuenta que la web publicada es accesible para cualquiera que tenga la URL, aunque sin tus datos no muestra nada.

## Publicar en un subdominio http:// (Hostalia u otro hosting)

Algunos proveedores redirigen el vídeo a un servidor que solo funciona por `http://`. Desde una web HTTPS (GitHub Pages) el iPhone lo bloquea; desde una web `http://` no hay contenido mixto y, si ese servidor envía `Access-Control-Allow-Origin` (el de pruebas sí), el `.mkv` se reproduce en el propio iPhone. La app detecta la dirección final tras la redirección y, si ese servidor admite `Range`, la usa para saltar al instante; si el enlace temporal caduca, pide otro.

- El workflow `.github/workflows/hostalia.yml` construye la app para la raíz del subdominio (incluye `web/hosting/.htaccess`). Con los secretos `FTP_SERVER`, `FTP_USERNAME`, `FTP_PASSWORD` y `FTP_DIR` la sube por FTP; sin ellos deja un .zip (artefacto `carlatv-web`) para subirlo a mano.
- El subdominio no debe redirigir a `https://` ni enviar HSTS.
- Sin HTTPS no hay service worker: la app no funciona sin conexión ni se actualiza sola (siempre carga la última versión). En Android Chrome no se instala como app, solo como acceso directo; en iPhone «Añadir a pantalla de inicio» funciona.

### AirPlay de `.mkv` (hls.php)

El Apple TV no abre `.mkv`, y el MP4 que el iPhone fabrica en el navegador no se puede enviar por AirPlay. `web/hosting/hls.php` (se publica junto a la app) lee el `.mkv` del proveedor por partes y lo ofrece como HLS con MP4 fragmentado, sin recodificar: `hls.php?u=<url en base64url>` devuelve la lista maestra, y de ahí `a=media`, `a=init` y `a=seg&n=N`. Usa el índice (Cues) para cortar en fotogramas clave cada ~6 s; si no lo hay, corta por tamaño.

- Necesita PHP 8.1+ con curl. Guarda la cabecera y el índice de cada vídeo en la carpeta temporal del sistema y pide al proveedor de uno en uno (bloqueo por fichero), porque muchas cuentas solo admiten una conexión.
- Solo acepta direcciones Xtream de vídeo (`/movie/…/N.mkv`, `/series/…/N.mkv`) y no IPs privadas. Para limitarlo a tu proveedor, crea `hls-config.php` con `<?php return ['hosts' => ['tu.proveedor.com']];`.
- La app comprueba `hls.php?a=ping` al abrirse. Si existe, en Safari añade la lista HLS como segunda fuente del vídeo: el iPhone reproduce el `.mkv` convertido localmente y, al elegir AirPlay, Safari pasa la lista HLS al Apple TV. Mientras se ve en la tele, el iPhone deja de descargar.
- También sirve para ver los `.mkv` en el propio iPhone sin que el vídeo pase por la memoria de la página (iOS cierra la app si gasta demasiada). Ajustes → Reproducción → «Vídeos .mkv»: en automático se usa después de que el sistema haya cerrado la app viendo un vídeo; si el hosting falla, se vuelve a convertir en el iPhone. `a=info` da las pistas y `a=cues` los subtítulos de lo ya servido.
- El Apple TV no ejecuta JavaScript: cualquier protección antibots del hosting (pantallas «One moment, please…») tiene que estar desactivada para el subdominio.
- El vídeo pasa dos veces por el hosting (entrada y salida): cuenta para el tráfico del plan.

## Relé de vídeo (Cloudflare Workers, gratis)

Algunos proveedores redirigen el vídeo a un servidor `http://` sin CORS (por ejemplo `http://….vod42.ip5-st3.com`). Ningún navegador deja leerlo desde una web HTTPS como GitHub Pages. El relé (`web/src/relay/worker.js`) es un Cloudflare Worker que pide el vídeo, sigue la redirección y lo devuelve por HTTPS con CORS (incluye `Range` y reescritura de listas HLS). Se configura desde la app: Ajustes → «Relé de vídeo» genera el código con una clave propia, lo pegas en un Worker nuevo y guardas su dirección. Funciona solo si el proveedor no bloquea las IP de Cloudflare.

## Servidor CarlaTV (opcional)

### Con Docker

```bash
cp .env.example .env        # y cambia APP_PASSWORD
docker compose up -d --build
```

### Sin Docker (desarrollo)

Requisitos: Rust 1.85 o superior, Node 20 o superior, y `ffmpeg` (opcional).

```bash
cd server && cargo run --release          # escucha en :8080 y sirve web/dist
cd web && npm install && npm run dev      # http://localhost:5173 (con proxy a /api)
```

| Variable | Por defecto | Para qué sirve |
|---|---|---|
| `BIND` | `0.0.0.0:8080` | Dirección y puerto |
| `STATIC_DIR` | `../web/dist` | Carpeta de la web compilada |
| `DATA_DIR` | `data` | Listas registradas, clave de firma y temporales de ffmpeg |
| `APP_PASSWORD` | (vacía) | Contraseña para usar el servidor |
| `UPSTREAM_USER_AGENT` | `VLC/3.0.21 LibVLC/3.0.21` | User-Agent con el que se conecta al proveedor |
| `FFMPEG` | `ffmpeg` | Ruta de ffmpeg (ffprobe se busca a su lado) |

> ⚠️ Muchos proveedores bloquean las IPs de centros de datos. Con tu lista ocurre: desde un servidor en la nube la API responde, pero los streams devuelven `511`. Ejecuta el servidor **en casa** (PC, Raspberry Pi o NAS).
>
> Si la web está en GitHub Pages (HTTPS), el servidor también tiene que ir por **HTTPS**. Lo más fácil es **Tailscale**: ejecuta `tailscale serve --bg 8080` y pon en Ajustes la URL `https://tu-equipo.tu-red.ts.net`. También sirve **Cloudflare Tunnel**.

## Instalarla en el móvil

- **iPhone (Safari):** abre `https://arnauj.github.io/Carlatv/` y pulsa *Compartir → Añadir a pantalla de inicio*.
- **Android (Chrome):** abre la URL y pulsa *⋮ → Instalar aplicación*.

## Tele Samsung (app instalada, `tizen/`)

La app de la tele es **la misma CarlaTV del hosting en «modo tele»**: TV en vivo, películas, series, búsqueda y guía, manejadas con el mando. Las flechas mueven el recuadro, OK abre y *Atrás* vuelve. En el reproductor, OK pausa o sigue, ◀ ▶ saltan 10 s, ⏪ ⏩ saltan 30 s y CH+ CH− cambian de canal. El modo tele se activa solo en las Smart TV; en cualquier navegador se fuerza con `?tv=1` y se quita con `?tv=0`.

Para no escribir usuario y contraseña con el mando, la primera vez pulsa **Recibir la lista desde el móvil**: la tele muestra un código y el iPhone le pasa la lista. Lo mismo está luego en el menú, en **Desde el móvil**.

`tizen/` (y el módulo de TizenBrew) es solo el lanzador: la primera vez pide la dirección de tu CarlaTV en el hosting y después abre la app desde allí, así que siempre está al día. El **botón rojo (A)**, mientras pone «Abriendo CarlaTV…», permite cambiar la dirección; *Atrás* en el inicio de la app sale.

```bash
./tizen/build.sh [http://tv.midominio.es/]     # → tizen/dist/CarlaTV.wgt (+ usb/userwidget/)
./tizen/instalar.sh 192.168.1.50 [dirección]   # firma e instala por la red
```

Necesita [Tizen Studio CLI](https://developer.tizen.org/development/tizen-studio/download) (`tizen` y `sdb`). La primera vez crea un perfil de firma «CarlaTV» con un certificado de autor propio y el de distribuidor público de Tizen. Para actualizar la app, fírmala con el mismo perfil; si cambias de certificado, desinstala antes la versión anterior.

**¿Por USB?** Solo las Samsung de 2015-2017 (Tizen 2.x/3.0) instalan desde un pendrive: copia `dist/usb/userwidget/` a la raíz de un USB en FAT32 y conéctalo; la app aparece al poco en *Apps*. Las teles posteriores (como la de casa, con el menú de 2023 en adelante) **no instalan nada desde USB**. Hay que hacerlo por la red con el modo desarrollador:

1. En la tele: *Apps* → pulsa **1 2 3 4 5** con el mando → **Developer mode: On** → escribe la IP del ordenador → apaga y enciende la tele manteniendo pulsado el botón de encendido.
2. En el ordenador (en la misma red): `./tizen/instalar.sh <IP de la tele>`. La IP de la tele está en *Configuración → General → Red → Estado de red*.

Si la instalación falla por la firma («signature» o «certificate»), es que ese modelo exige un certificado de Samsung. Créalo en Tizen Studio (*Certificate Manager* → *Samsung*, con tu cuenta Samsung y el DUID de la tele), y luego ejecuta `TIZEN_PROFILE=<nombre del perfil> ./tizen/instalar.sh <IP>`.

### Como app propia (icono de CarlaTV en *Apps*)

TizenBrew Installer instala cualquier app publicada como *release* de GitHub y la firma con tu certificado de Samsung (el mismo que creó para TizenBrew).

1. Publica la app: en GitHub, *Actions → App Samsung (Tizen) → Run workflow*. Crea la release `tv-<versión>` con `CarlaTV.wgt`, que abre `http://carlatv.neleste.com/`; puedes cambiar la dirección al lanzarlo.
2. En la tele, en el modo desarrollador, pon como *Host PC IP* la IP del ordenador y reinicia la tele (mantén pulsado el botón de encendido).
3. En el ordenador, abre TizenBrew Installer → *Install from GitHub* → `arnauj/Carlatv`.
4. Vuelve a poner `127.0.0.1` como *Host PC IP* y reinicia la tele, para que TizenBrew siga funcionando.

CarlaTV aparece en *Apps* como una app más; puedes moverla a la barra de inicio. La app solo abre la CarlaTV del hosting, así que se actualiza sola: solo hay que reinstalarla si cambia `tizen/` o `web/public/tv.html`.

### Con TizenBrew (instalar una vez y actualizar desde GitHub)

[TizenBrew](https://github.com/reisxd/TizenBrew) es un cargador de apps caseras para Samsung. Se instala **una sola vez** desde un ordenador. Después carga CarlaTV directamente de este repositorio (vía jsDelivr), así que cada cambio subido a GitHub llega a la tele sin volver a usar el ordenador. El `package.json` de la raíz es el módulo: tipo `app`, abre `web/public/tv.html` y registra las teclas multimedia y el botón rojo.

1. **Instalar TizenBrew:** activa el modo desarrollador de la tele (ver arriba) con la IP del ordenador. Descarga y ejecuta [TizenBrew Installer](https://github.com/reisxd/TizenBrewInstaller/releases/latest) y pulsa *Install TizenBrew*. En Tizen 7 o posterior te pedirá iniciar sesión con una cuenta Samsung para crear el certificado.
2. **Añadir CarlaTV:** abre TizenBrew en la tele → *Module Manager* → añadir módulo de **GitHub** → escribe `arnauj/Carlatv@main`.
3. Abre *CarlaTV* en TizenBrew. La primera vez pide la dirección de tu CarlaTV en el hosting. *Atrás* vuelve al menú de TizenBrew.

jsDelivr guarda en caché los ficheros de una rama durante un tiempo: un cambio puede tardar unas horas en llegar a la tele. Para forzarlo, abre `https://purge.jsdelivr.net/gh/arnauj/Carlatv@main/web/public/tv.html`. Si la página se abre sin las API de Tizen, el salvapantallas puede saltar durante una película larga; en ese caso usa la app instalada (`CarlaTV.wgt`).

Sin instalar nada también funciona: abre `tu-dominio/tv.html` en el navegador *Internet* de la tele.

## Reproducción

| Contenido | iPhone / iPad | Android / escritorio |
|---|---|---|
| TV en vivo (HLS) | HLS nativo de Safari | hls.js |
| Películas/series `.mp4` | Directo | Directo |
| Películas/series `.mkv` | Sin servidor: remux en el navegador (MKV → MP4, iOS 17.1+). Con servidor: modo compatible (ffmpeg → HLS) | Directo y, si falla, remux en el navegador o en el servidor |

Si algo no se reproduce, el reproductor ofrece **Reintentar**, **Modo compatible** (con servidor) y **Abrir en VLC o Infuse**, que pasa el enlace directo del proveedor.

**Límite de conexiones:** tu cuenta permite **1 conexión simultánea**. Si estás viendo algo en otro dispositivo, el proveedor rechazará la segunda conexión. El reproductor lo indica con un mensaje y cierra el remux en cuanto sales.

## Privacidad

- Las credenciales de la lista se guardan en tu dispositivo (`localStorage`). Si usas el servidor, también en su `DATA_DIR/playlists.json`. **No** están en el repositorio ni en la web publicada.
- En modo directo, las URLs de carátulas `http://`, que son públicas, pasan por images.weserv.nl.
- Favoritos, progreso y ajustes se quedan en cada dispositivo.

## Tests

```bash
cd server && cargo test       # normalización, firmas, reescritura M3U8, filtro de idioma…
cd web && npx tsc -b          # comprobación de tipos
```
