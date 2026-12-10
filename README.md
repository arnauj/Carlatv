# CarlaTV

Reproductor IPTV (Xtream Codes) como **aplicación web progresiva (PWA)** que se instala en iPhone, Android y escritorio.

- **TV en vivo**, **Películas** y **Series**, cada una con sus categorías.
- Carátulas, valoración, año, sinopsis, reparto, temporadas y episodios.
- **Búsqueda** instantánea en toda la lista, sin importar tildes ni mayúsculas.
- Filtro por idioma: «ES» muestra solo las categorías `ES - …`, `ES| …` o `ESPAÑA …`.
- Favoritos, «Continuar viendo» con progreso y paso automático al siguiente episodio.
- Guía de programación (EPG) de los canales, imagen en imagen (PiP) y pantalla completa.
- Varias listas, cada una con su nombre e icono.

## Arquitectura

```
┌──────────────┐  HTTPS   ┌──────────────────────────┐   HTTP   ┌─────────────────┐
│ PWA (React)  │ ───────► │ Servidor CarlaTV (Rust)  │ ───────► │ Proveedor IPTV  │
│ iPhone/Android│ ◄─────── │ axum + reqwest + ffmpeg  │ ◄─────── │ (Xtream Codes)  │
└──────────────┘          └──────────────────────────┘          └─────────────────┘
```

El servidor en Rust (`server/`) es necesario por cuatro motivos:

1. **Tamaño del catálogo.** Una lista como la de prueba ocupa unos 100 MB en JSON: 131.000 películas, 29.000 series y 47.000 canales. El servidor la descarga, la guarda en memoria y la sirve por páginas. El móvil solo recibe unos pocos KB cada vez, y la búsqueda tarda unos 20 ms.
2. **Contenido mixto.** Los paneles IPTV sirven por `http://`, y una PWA instalada va por HTTPS. El navegador bloquearía esas imágenes y vídeos, así que el servidor hace de proxy. Las listas HLS se reescriben para que cada segmento pase también por él.
3. **Formatos.** Muchas películas vienen en `.mkv`, a menudo con audio AC3, y Safari en iPhone no las reproduce. En **modo compatible** el servidor las re-empaqueta a HLS con `ffmpeg`, sin recodificar el vídeo, y la línea de tiempo permite saltar a cualquier punto.
4. **Seguridad.** Las URLs del proxy van firmadas con HMAC, así que no funciona como proxy abierto. Además puedes poner una contraseña de acceso (`APP_PASSWORD`).

El frontend (`web/`) está hecho con React, TypeScript, Vite y `vite-plugin-pwa`. No tiene más dependencias que `hls.js`, que solo se carga al abrir el reproductor.

## Puesta en marcha

### Con Docker (recomendado)

```bash
cp .env.example .env        # y cambia APP_PASSWORD
docker compose up -d --build
```

Abre `http://IP-DEL-SERVIDOR:8080`, entra con la contraseña y configura tu lista: URL del servidor Xtream, usuario y contraseña.

### Sin Docker (desarrollo)

Requisitos: Rust 1.85 o superior, Node 20 o superior, y `ffmpeg` (opcional, para el modo compatible).

```bash
# servidor
cd server && cargo run --release          # escucha en :8080

# frontend con recarga en caliente (otra terminal)
cd web && npm install && npm run dev      # http://localhost:5173 (con proxy a /api)

# o bien, compilar el frontend y que lo sirva Rust
cd web && npm run build                   # genera web/dist, que el servidor sirve
```

Variables de entorno del servidor:

| Variable | Por defecto | Para qué sirve |
|---|---|---|
| `BIND` | `0.0.0.0:8080` | Dirección y puerto |
| `STATIC_DIR` | `../web/dist` | Carpeta de la web compilada |
| `DATA_DIR` | `data` | Listas registradas, clave de firma y temporales de ffmpeg |
| `APP_PASSWORD` | (vacía) | Contraseña para usar la app |
| `UPSTREAM_USER_AGENT` | `VLC/3.0.21 LibVLC/3.0.21` | User-Agent con el que se conecta al proveedor |
| `FFMPEG` | `ffmpeg` | Ruta de ffmpeg (ffprobe se busca a su lado) |

## Instalarla en el móvil

> ⚠️ **Dónde ejecutar el servidor:** muchos proveedores IPTV bloquean las IPs de centros de datos (VPS, nube). Con tu lista ocurre: desde un servidor en la nube la API responde, pero los streams devuelven `511`. Ejecuta CarlaTV **en casa**, en un PC, una Raspberry Pi o un NAS, que use tu conexión doméstica.

Para que se instale como app, iOS y Android exigen **HTTPS**. Las formas más sencillas desde casa:

- **Tailscale** (gratis): instala Tailscale en el servidor y en el móvil y ejecuta `tailscale serve --bg 8080`. Tendrás una URL `https://tu-equipo.tu-red.ts.net` que solo funciona en tus dispositivos.
- **Cloudflare Tunnel**: ejecuta `cloudflared tunnel --url http://localhost:8080` para una prueba rápida, o crea un túnel con tu dominio. En este caso pon siempre `APP_PASSWORD`.
- Un proxy inverso con certificado (Caddy o nginx) si ya tienes dominio y puertos abiertos.

Después:

- **iPhone (Safari):** abre la URL, pulsa *Compartir → Añadir a pantalla de inicio*.
- **Android (Chrome):** abre la URL, pulsa *⋮ → Instalar aplicación*, o acepta el aviso que aparece.

## Reproducción

| Contenido | iPhone / iPad | Android / escritorio |
|---|---|---|
| TV en vivo (HLS) | HLS nativo de Safari | hls.js |
| Películas/series `.mp4` | Directo | Directo |
| Películas/series `.mkv` | Modo compatible (ffmpeg → HLS) | Directo y, si falla, modo compatible automático |

Si algo no se reproduce, el reproductor ofrece **Reintentar**, **Modo compatible** y **Abrir en VLC**, que pasa el enlace directo del proveedor a VLC.

**Límite de conexiones:** tu cuenta permite **1 conexión simultánea**. Si estás viendo algo en otro dispositivo, el proveedor rechazará la segunda conexión. El reproductor lo indica con un mensaje y cierra el remux en cuanto sales.

## Privacidad

- Las credenciales de la lista se guardan en tu dispositivo (`localStorage`) y en `DATA_DIR/playlists.json` del servidor, para recordar las listas registradas. **No** se guardan en el repositorio.
- Favoritos, progreso y ajustes se quedan en cada dispositivo.

## Tests

```bash
cd server && cargo test       # normalización, firmas, reescritura M3U8, filtro de idioma…
cd web && npx tsc -b          # comprobación de tipos
```
