//! Proxy de imágenes y vídeo, reescritura de listas HLS y remux con ffmpeg.
//!
//! Por qué hace falta un proxy:
//!  * Los servidores IPTV sirven por `http://`; una PWA instalada va por
//!    HTTPS y el navegador bloquea el contenido mixto.
//!  * Muchas películas vienen en `.mkv`, que Safari (iPhone) no reproduce.
//!    Con ffmpeg las re-empaquetamos a HLS sin recodificar el vídeo.

use std::{
    collections::HashMap,
    path::PathBuf,
    process::Stdio,
    sync::Arc,
    time::{Duration, Instant},
};

use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use tokio::{process::Child, sync::Mutex};

use crate::{
    AppState,
    util::*,
    xtream::{Kind, Playlist},
};

#[derive(Deserialize)]
pub struct Signed {
    u: String,
    s: String,
}

fn check(st: &AppState, q: &Signed) -> AppResult<String> {
    let url = unb64(&q.u).ok_or_else(|| AppError::bad_request("url"))?;
    if !verify(&st.secret, &url, &q.s) {
        return Err(AppError(StatusCode::FORBIDDEN, "firma no válida".into()));
    }
    Ok(url)
}

// ---------- Imágenes ----------

pub async fn image(State(st): State<Arc<AppState>>, Query(q): Query<Signed>) -> AppResult<Response> {
    let url = check(&st, &q)?;
    let resp = st
        .http
        .get(&url)
        .timeout(Duration::from_secs(20))
        .send()
        .await?;
    if !resp.status().is_success() {
        return Err(AppError::not_found("imagen no disponible"));
    }
    let ct = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("image/jpeg")
        .to_string();
    if !(ct.starts_with("image/") || ct.starts_with("application/octet-stream")) {
        return Err(AppError::bad_request("no es una imagen"));
    }
    let bytes = resp.bytes().await?;
    Ok((
        [
            (header::CONTENT_TYPE, ct),
            (header::CACHE_CONTROL, "public, max-age=1209600, immutable".to_string()),
        ],
        bytes,
    )
        .into_response())
}

// ---------- Vídeo ----------

fn is_playlist(url: &str, content_type: &str) -> bool {
    let ct = content_type.to_ascii_lowercase();
    ct.contains("mpegurl")
        || url
            .split('?')
            .next()
            .is_some_and(|p| p.to_ascii_lowercase().ends_with(".m3u8"))
}

/// Reescribe cada URI de una lista M3U8 para que pase por nuestro proxy.
pub fn rewrite_m3u8(body: &str, base: &url::Url, secret: &[u8]) -> String {
    let mut out = String::with_capacity(body.len() * 2);
    let abs = |u: &str| base.join(u).map(|x| x.to_string()).unwrap_or_else(|_| u.to_string());
    for line in body.lines() {
        let t = line.trim();
        if t.is_empty() {
        } else if t.starts_with('#') {
            if let Some(start) = t.find("URI=\"") {
                let rest = &t[start + 5..];
                if let Some(end) = rest.find('"') {
                    let uri = &rest[..end];
                    out.push_str(&t[..start + 5]);
                    out.push_str(&proxy_path(secret, &abs(uri)));
                    out.push_str(&rest[end..]);
                } else {
                    out.push_str(t);
                }
            } else {
                out.push_str(t);
            }
        } else {
            out.push_str(&proxy_path(secret, &abs(t)));
        }
        out.push('\n');
    }
    out
}

const PASS_HEADERS: [header::HeaderName; 5] = [
    header::CONTENT_TYPE,
    header::CONTENT_LENGTH,
    header::CONTENT_RANGE,
    header::ACCEPT_RANGES,
    header::LAST_MODIFIED,
];

/// Descarga `url` y la reenvía (con soporte de Range). Si es una lista HLS,
/// la reescribe.
async fn forward(st: &AppState, url: &str, req_headers: &HeaderMap, ext_hint: Option<&str>) -> AppResult<Response> {
    let mut rb = st.http.get(url);
    if let Some(r) = req_headers.get(header::RANGE) {
        rb = rb.header(header::RANGE, r);
    }
    let resp = rb.send().await?;
    let status = resp.status();
    if !status.is_success() {
        let msg = match status.as_u16() {
            401 | 403 | 511 => "El proveedor ha rechazado la conexión (¿límite de conexiones o IP bloqueada?)",
            404 => "El contenido no existe en el servidor",
            _ => "El servidor IPTV devolvió un error",
        };
        return Err(AppError(StatusCode::BAD_GATEWAY, format!("{msg} ({status})")));
    }
    let final_url = resp.url().clone();
    let ct = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    if is_playlist(final_url.as_str(), &ct) || is_playlist(url, "") {
        let text = resp.text().await?;
        let body = rewrite_m3u8(&text, &final_url, &st.secret);
        return Ok((
            [
                (header::CONTENT_TYPE, "application/vnd.apple.mpegurl"),
                (header::CACHE_CONTROL, "no-cache"),
            ],
            body,
        )
            .into_response());
    }

    let mut out = Response::builder().status(status);
    let h = out.headers_mut().expect("headers");
    for name in PASS_HEADERS {
        if let Some(v) = resp.headers().get(&name) {
            h.insert(name, v.clone());
        }
    }
    // Muchos paneles devuelven application/octet-stream: ayudamos al navegador.
    let generic = ct.is_empty() || ct.starts_with("application/octet-stream") || ct.starts_with("text/");
    if generic {
        let guess = match ext_hint.unwrap_or_else(|| final_url.path().rsplit('.').next().unwrap_or("")) {
            "mp4" | "m4v" => "video/mp4",
            "mkv" => "video/x-matroska",
            "webm" => "video/webm",
            "ts" => "video/mp2t",
            "m4s" => "video/iso.segment",
            "aac" => "audio/aac",
            _ => "application/octet-stream",
        };
        h.insert(header::CONTENT_TYPE, HeaderValue::from_static(guess));
    }
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(out
        .body(Body::from_stream(resp.bytes_stream()))
        .map_err(|e| AppError::upstream(e.to_string()))?)
}

pub async fn proxy(
    State(st): State<Arc<AppState>>,
    Query(q): Query<Signed>,
    headers: HeaderMap,
) -> AppResult<Response> {
    let url = check(&st, &q)?;
    forward(&st, &url, &headers, None).await
}

/// `/api/p/{pid}/play/{kind}/{id}.{ext}`
pub async fn play(
    State(st): State<Arc<AppState>>,
    Path((pid, kind, file)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> AppResult<Response> {
    let pl = st.playlist(&pid).await?;
    let kind = Kind::parse(&kind)?;
    let (id, ext) = parse_file(&file)?;
    let url = pl.creds.stream_url(kind, id, &ext);
    forward(&st, &url, &headers, Some(&ext)).await
}

fn parse_file(file: &str) -> AppResult<(u64, String)> {
    let (id, ext) = file.split_once('.').ok_or_else(|| AppError::bad_request("falta la extensión"))?;
    let id: u64 = id.parse().map_err(|_| AppError::bad_request("id no válido"))?;
    if ext.is_empty() || ext.len() > 5 || !ext.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err(AppError::bad_request("extensión no válida"));
    }
    Ok((id, ext.to_ascii_lowercase()))
}

// ---------- Remux a HLS con ffmpeg ----------

pub struct Transcode {
    pub token: String,
    pub dir: PathBuf,
    pub last_access: Instant,
    _child: Child,
}

impl Drop for Transcode {
    fn drop(&mut self) {
        // el proceso se mata solo (kill_on_drop); borramos los segmentos
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

pub type Transcodes = Mutex<HashMap<String, Transcode>>;

#[derive(Deserialize)]
pub struct TranscodeReq {
    kind: String,
    id: u64,
    ext: String,
    #[serde(default)]
    start: f64,
}

async fn probe_video_codec(ffprobe: &str, url: &str, ua: &str) -> Option<String> {
    let out = tokio::time::timeout(
        Duration::from_secs(20),
        tokio::process::Command::new(ffprobe)
            .args(["-v", "error", "-user_agent", ua, "-select_streams", "v:0"])
            .args(["-show_entries", "stream=codec_name", "-of", "csv=p=0", url])
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!s.is_empty()).then_some(s)
}

pub async fn transcode_start(
    State(st): State<Arc<AppState>>,
    Path(pid): Path<String>,
    axum::Json(req): axum::Json<TranscodeReq>,
) -> AppResult<Response> {
    let Some(ffmpeg) = st.ffmpeg.clone() else {
        return Err(AppError(
            StatusCode::NOT_IMPLEMENTED,
            "ffmpeg no está instalado en el servidor".into(),
        ));
    };
    let pl: Arc<Playlist> = st.playlist(&pid).await?;
    let kind = Kind::parse(&req.kind)?;
    let (id, ext) = parse_file(&format!("{}.{}", req.id, req.ext))?;
    let url = pl.creds.stream_url(kind, id, &ext);

    // Una sola conexión por lista (los proveedores suelen limitarlo a 1).
    st.transcodes.lock().await.remove(&pid);

    let ffprobe = ffmpeg.replace("ffmpeg", "ffprobe");
    let codec = probe_video_codec(&ffprobe, &url, &st.user_agent).await;
    tracing::info!("remux {kind:?} {id}.{ext} desde {:.0}s (vídeo: {codec:?})", req.start);

    let mut buf = [0u8; 12];
    getrandom::fill(&mut buf).map_err(|e| AppError::upstream(e.to_string()))?;
    let token = hex::encode(buf);
    let dir = st.data_dir.join("hls").join(&token);
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| AppError::upstream(e.to_string()))?;

    let mut cmd = tokio::process::Command::new(&ffmpeg);
    cmd.args(["-hide_banner", "-loglevel", "error", "-nostdin"])
        .args(["-user_agent", &st.user_agent])
        .args(["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5"]);
    if req.start > 0.5 {
        cmd.args(["-ss", &format!("{:.1}", req.start)]);
    }
    cmd.args(["-i", &url])
        .args(["-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn"])
        .args(["-c:v", "copy"]);
    match codec.as_deref() {
        Some("hevc") | Some("h265") => {
            cmd.args(["-tag:v", "hvc1"]);
        }
        _ => {}
    }
    cmd.args(["-c:a", "aac", "-ac", "2", "-b:a", "192k"])
        .args(["-f", "hls", "-hls_time", "4", "-hls_list_size", "0"])
        .args(["-hls_playlist_type", "event", "-hls_segment_type", "fmp4"])
        .args(["-hls_flags", "independent_segments+temp_file"])
        .args(["-hls_fmp4_init_filename", "init.mp4"])
        .arg("-hls_segment_filename")
        .arg(dir.join("seg%05d.m4s"))
        .arg(dir.join("index.m3u8"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|e| AppError::upstream(format!("ffmpeg: {e}")))?;

    // Esperamos a que exista la lista con al menos un segmento.
    let index = dir.join("index.m3u8");
    let deadline = Instant::now() + Duration::from_secs(45);
    loop {
        if let Ok(s) = tokio::fs::read_to_string(&index).await {
            if s.contains("#EXTINF") {
                break;
            }
        }
        if let Ok(Some(status)) = child.try_wait() {
            let _ = std::fs::remove_dir_all(&dir);
            return Err(AppError::upstream(format!(
                "ffmpeg terminó antes de tiempo ({status}). ¿El proveedor rechazó la conexión?"
            )));
        }
        if Instant::now() > deadline {
            let _ = std::fs::remove_dir_all(&dir);
            return Err(AppError::upstream("ffmpeg tardó demasiado en empezar"));
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }

    st.transcodes.lock().await.insert(
        pid.clone(),
        Transcode {
            token: token.clone(),
            dir,
            last_access: Instant::now(),
            _child: child,
        },
    );
    Ok(axum::Json(serde_json::json!({
        "url": format!("/api/hls/{token}/index.m3u8"),
        "start": req.start,
    }))
    .into_response())
}

pub async fn transcode_stop(State(st): State<Arc<AppState>>, Path(pid): Path<String>) -> StatusCode {
    st.transcodes.lock().await.remove(&pid);
    StatusCode::NO_CONTENT
}

pub async fn hls_file(
    State(st): State<Arc<AppState>>,
    Path((token, file)): Path<(String, String)>,
) -> AppResult<Response> {
    if !file.chars().all(|c| c.is_ascii_alphanumeric() || c == '.') || file.starts_with('.') {
        return Err(AppError::bad_request("fichero"));
    }
    let dir = {
        let mut map = st.transcodes.lock().await;
        let t = map
            .values_mut()
            .find(|t| t.token == token)
            .ok_or_else(|| AppError::not_found("sesión terminada"))?;
        t.last_access = Instant::now();
        t.dir.clone()
    };
    let path = dir.join(&file);
    let mut bytes = tokio::fs::read(&path).await;
    // el segmento puede estar escribiéndose aún
    for _ in 0..20 {
        if bytes.is_ok() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
        bytes = tokio::fs::read(&path).await;
    }
    let bytes = bytes.map_err(|_| AppError::not_found("segmento no disponible"))?;
    let ct = if file.ends_with(".m3u8") {
        "application/vnd.apple.mpegurl"
    } else {
        "video/mp4"
    };
    Ok(([(header::CONTENT_TYPE, ct), (header::CACHE_CONTROL, "no-cache")], bytes).into_response())
}

/// Cierra los remux que nadie está viendo.
pub async fn janitor(st: Arc<AppState>) {
    loop {
        tokio::time::sleep(Duration::from_secs(20)).await;
        let mut map = st.transcodes.lock().await;
        map.retain(|_, t| t.last_access.elapsed() < Duration::from_secs(60));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reescribe_m3u8() {
        let base = url::Url::parse("http://lb.example/hls/abc/index.m3u8?token=1").unwrap();
        let body = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n#EXTINF:10,\nseg1.ts\nhttp://other/seg2.ts\n";
        let out = rewrite_m3u8(body, &base, b"k");
        assert!(out.contains(&proxy_path(b"k", "http://lb.example/hls/abc/key.bin")));
        assert!(out.contains(&proxy_path(b"k", "http://lb.example/hls/abc/seg1.ts")));
        assert!(out.contains(&proxy_path(b"k", "http://other/seg2.ts")));
        assert!(out.starts_with("#EXTM3U\n"));
    }

    #[test]
    fn fichero() {
        assert_eq!(parse_file("123.mkv").unwrap(), (123, "mkv".into()));
        assert!(parse_file("123.../etc").is_err());
    }
}
