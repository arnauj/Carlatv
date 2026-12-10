//! CarlaTV: servidor en Rust para la PWA de IPTV.
//!
//! * Habla con la API Xtream Codes y guarda los catálogos en memoria.
//! * Ofrece paginación, filtros por categoría y búsqueda rápida, de modo que
//!   el móvil nunca descarga las listas completas (decenas de MB).
//! * Hace de proxy para imágenes y vídeo (HTTPS ↔ HTTP) y re-empaqueta con
//!   ffmpeg los formatos que el navegador no reproduce.
//! * Sirve la aplicación web compilada (`web/dist`).

mod media;
mod util;
mod xtream;

use std::{collections::HashMap, net::SocketAddr, path::PathBuf, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::StatusCode,
    routing::{delete, get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::RwLock;
use tower_http::{
    compression::CompressionLayer,
    cors::CorsLayer,
    services::{ServeDir, ServeFile},
};

use util::*;
use xtream::{Creds, Kind, Playlist};

pub struct AppState {
    pub http: reqwest::Client,
    pub secret: Vec<u8>,
    pub data_dir: PathBuf,
    pub user_agent: String,
    pub ffmpeg: Option<String>,
    pub playlists: RwLock<HashMap<String, Arc<Playlist>>>,
    pub transcodes: media::Transcodes,
    /// Contraseña opcional para usar la app (APP_PASSWORD).
    pub app_password: Option<String>,
}

impl AppState {
    pub async fn playlist(&self, id: &str) -> AppResult<Arc<Playlist>> {
        self.playlists.read().await.get(id).cloned().ok_or_else(|| {
            AppError(
                StatusCode::NOT_FOUND,
                "Lista no registrada en el servidor".into(),
            )
        })
    }

    async fn persist(&self) {
        let list: Vec<Creds> = self
            .playlists
            .read()
            .await
            .values()
            .map(|p| p.creds.clone())
            .collect();
        let path = self.data_dir.join("playlists.json");
        if let Err(e) = tokio::fs::write(&path, serde_json::to_vec_pretty(&list).unwrap()).await {
            tracing::warn!("no se pudo guardar {path:?}: {e}");
        }
    }
}

fn load_secret(data_dir: &std::path::Path) -> Vec<u8> {
    if let Ok(s) = std::env::var("CARLATV_SECRET") {
        return s.into_bytes();
    }
    let path = data_dir.join("secret.key");
    if let Ok(b) = std::fs::read(&path) {
        if b.len() >= 32 {
            return b;
        }
    }
    let mut b = vec![0u8; 32];
    getrandom::fill(&mut b).expect("aleatoriedad del sistema");
    let _ = std::fs::write(&path, &b);
    b
}

fn find_ffmpeg() -> Option<String> {
    let bin = std::env::var("FFMPEG").unwrap_or_else(|_| "ffmpeg".into());
    std::process::Command::new(&bin)
        .arg("-version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .ok()
        .filter(|s| s.success())
        .map(|_| bin)
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "carlatv_server=info".into()),
        )
        .init();

    let data_dir = PathBuf::from(std::env::var("DATA_DIR").unwrap_or_else(|_| "data".into()));
    std::fs::create_dir_all(data_dir.join("hls")).expect("crear DATA_DIR");
    // restos de ejecuciones anteriores
    let _ = std::fs::remove_dir_all(data_dir.join("hls"));
    let _ = std::fs::create_dir_all(data_dir.join("hls"));

    let user_agent =
        std::env::var("UPSTREAM_USER_AGENT").unwrap_or_else(|_| "VLC/3.0.21 LibVLC/3.0.21".into());
    let http = reqwest::Client::builder()
        .user_agent(&user_agent)
        .connect_timeout(Duration::from_secs(15))
        .pool_idle_timeout(Duration::from_secs(30))
        .gzip(true)
        .build()
        .expect("cliente http");

    let ffmpeg = find_ffmpeg();
    if ffmpeg.is_none() {
        tracing::warn!("ffmpeg no encontrado: los .mkv no se podrán re-empaquetar para iPhone");
    }

    let st = Arc::new(AppState {
        http,
        secret: load_secret(&data_dir),
        user_agent,
        ffmpeg,
        playlists: RwLock::new(HashMap::new()),
        transcodes: Default::default(),
        data_dir: data_dir.clone(),
        app_password: std::env::var("APP_PASSWORD").ok().filter(|p| !p.is_empty()),
    });
    if st.app_password.is_none() {
        tracing::warn!("APP_PASSWORD no definida: cualquiera que llegue al servidor podrá usarlo");
    }

    // listas guardadas
    if let Ok(b) = std::fs::read(data_dir.join("playlists.json")) {
        if let Ok(list) = serde_json::from_slice::<Vec<Creds>>(&b) {
            let mut map = st.playlists.write().await;
            for c in list {
                let p = Playlist::new(c);
                map.insert(p.id.clone(), Arc::new(p));
            }
            tracing::info!("{} lista(s) cargadas", map.len());
        }
    }

    tokio::spawn(media::janitor(st.clone()));

    let static_dir = PathBuf::from(std::env::var("STATIC_DIR").unwrap_or_else(|_| "../web/dist".into()));
    let spa = ServeDir::new(&static_dir).fallback(ServeFile::new(static_dir.join("index.html")));

    let api = Router::new()
        .route("/playlists", post(add_playlist))
        .route("/p/{pid}", delete(remove_playlist))
        .route("/p/{pid}/account", get(account))
        .route("/p/{pid}/categories/{kind}", get(categories))
        .route("/p/{pid}/items/{kind}", get(items))
        .route("/p/{pid}/search", get(search_all))
        .route("/p/{pid}/movie/{id}", get(movie))
        .route("/p/{pid}/series/{id}", get(series))
        .route("/p/{pid}/epg/{id}", get(epg))
        .route("/p/{pid}/play/{kind}/{file}", get(media::play))
        .route(
            "/p/{pid}/transcode",
            post(media::transcode_start).delete(media::transcode_stop),
        )
        .route_layer(axum::middleware::from_fn_with_state(st.clone(), require_auth))
        // Estas rutas no piden contraseña: sus URLs van firmadas (HMAC) o llevan
        // un token aleatorio, y sólo las emite una petición ya autenticada.
        // Así Safari puede reproducir HLS sin cabeceras ni cookies.
        .route("/hls/{token}/{file}", get(media::hls_file))
        .route("/img", get(media::image))
        .route("/proxy", get(media::proxy))
        .route("/health", get(health))
        .route("/login", post(login));

    // La web puede estar alojada en otro dominio (GitHub Pages): permitimos
    // CORS. La autenticación va por token (cabecera o ?k=), no por cookies.
    let cors = CorsLayer::new()
        .allow_origin(tower_http::cors::Any)
        .allow_methods(tower_http::cors::Any)
        .allow_headers(tower_http::cors::Any)
        .expose_headers(tower_http::cors::Any);

    let app = Router::new()
        .nest("/api", api.layer(CompressionLayer::new()).layer(cors))
        .fallback_service(spa)
        .with_state(st);

    let addr: SocketAddr = std::env::var("BIND")
        .unwrap_or_else(|_| "0.0.0.0:8080".into())
        .parse()
        .expect("BIND no válido");
    tracing::info!("CarlaTV escuchando en http://{addr} (web: {static_dir:?})");
    let listener = tokio::net::TcpListener::bind(addr).await.expect("puerto");
    axum::serve(listener, app).await.expect("servidor");
}

// ---------- Acceso ----------

const AUTH_COOKIE: &str = "carlatv_auth";

fn auth_token(st: &AppState) -> Option<String> {
    st.app_password
        .as_ref()
        .map(|p| sign(&st.secret, &format!("auth:{p}")))
}

fn is_authed(st: &AppState, headers: &axum::http::HeaderMap, query: Option<&str>) -> bool {
    let Some(expected) = auth_token(st) else {
        return true;
    };
    let bearer = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(str::to_string);
    let from_query = query.and_then(|q| {
        q.split('&')
            .filter_map(|kv| kv.split_once('='))
            .find(|(k, _)| *k == "k")
            .map(|(_, v)| v.to_string())
    });
    let from_cookie = headers
        .get_all(axum::http::header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|c| c.trim().split_once('='))
        .find(|(k, _)| *k == AUTH_COOKIE)
        .map(|(_, v)| v.to_string());
    [bearer, from_query, from_cookie]
        .into_iter()
        .flatten()
        .any(|t| verify_eq(&t, &expected))
}

fn verify_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

async fn require_auth(
    State(st): State<Arc<AppState>>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    if is_authed(&st, req.headers(), req.uri().query()) {
        next.run(req).await
    } else {
        AppError(StatusCode::UNAUTHORIZED, "auth".into()).into_response()
    }
}

#[derive(Deserialize)]
struct LoginReq {
    password: String,
}

async fn login(State(st): State<Arc<AppState>>, Json(req): Json<LoginReq>) -> AppResult<axum::response::Response> {
    use axum::response::IntoResponse;
    let (Some(pass), Some(token)) = (st.app_password.as_ref(), auth_token(&st)) else {
        return Ok(Json(json!({ "token": null })).into_response());
    };
    if !verify_eq(&sign(&st.secret, &req.password), &sign(&st.secret, pass)) {
        tokio::time::sleep(Duration::from_millis(800)).await;
        return Err(AppError(StatusCode::UNAUTHORIZED, "Contraseña incorrecta".into()));
    }
    let cookie = format!("{AUTH_COOKIE}={token}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax");
    Ok(([(axum::http::header::SET_COOKIE, cookie)], Json(json!({ "token": token }))).into_response())
}

// ---------- Handlers ----------

async fn health(
    State(st): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    uri: axum::http::Uri,
) -> Json<Value> {
    Json(json!({
        "ok": true,
        "ffmpeg": st.ffmpeg.is_some(),
        "auth_required": st.app_password.is_some(),
        "authed": is_authed(&st, &headers, uri.query()),
    }))
}

async fn add_playlist(State(st): State<Arc<AppState>>, Json(creds): Json<Creds>) -> AppResult<Json<Value>> {
    let creds = creds.normalized()?;
    let id = creds.id();
    let existing = st.playlists.read().await.get(&id).cloned();
    let pl = match existing {
        Some(p) => p,
        None => Arc::new(Playlist::new(creds)),
    };
    let account = pl.login(&st.http).await?;
    st.playlists.write().await.insert(id.clone(), pl.clone());
    st.persist().await;

    // precargamos los catálogos en segundo plano
    for kind in Kind::ALL {
        let (st, pl) = (st.clone(), pl.clone());
        tokio::spawn(async move {
            if let Err(e) = pl.catalog(&st.http, kind, false).await {
                tracing::warn!("precarga {kind:?}: {}", e.1);
            }
        });
    }
    Ok(Json(json!({ "id": id, "account": account })))
}

async fn remove_playlist(State(st): State<Arc<AppState>>, Path(pid): Path<String>) -> StatusCode {
    st.playlists.write().await.remove(&pid);
    st.persist().await;
    StatusCode::NO_CONTENT
}

async fn account(State(st): State<Arc<AppState>>, Path(pid): Path<String>) -> AppResult<Json<Value>> {
    let pl = st.playlist(&pid).await?;
    Ok(Json(pl.login(&st.http).await?))
}

#[derive(Deserialize)]
struct RefreshQ {
    #[serde(default)]
    refresh: bool,
}

async fn categories(
    State(st): State<Arc<AppState>>,
    Path((pid, kind)): Path<(String, String)>,
    Query(q): Query<RefreshQ>,
) -> AppResult<Json<Value>> {
    let pl = st.playlist(&pid).await?;
    let kind = Kind::parse(&kind)?;
    let cat = pl.catalog(&st.http, kind, q.refresh).await?;
    Ok(Json(json!({ "total": cat.items.len(), "categories": cat.categories })))
}

#[derive(Deserialize)]
struct ItemsQ {
    category: Option<String>,
    lang: Option<String>,
    q: Option<String>,
    #[serde(default)]
    sort: String,
    #[serde(default)]
    offset: usize,
    limit: Option<usize>,
}

async fn items(
    State(st): State<Arc<AppState>>,
    Path((pid, kind)): Path<(String, String)>,
    Query(q): Query<ItemsQ>,
) -> AppResult<Json<Value>> {
    let pl = st.playlist(&pid).await?;
    let kind = Kind::parse(&kind)?;
    let cat = pl.catalog(&st.http, kind, false).await?;
    let limit = q.limit.unwrap_or(60).clamp(1, 300);

    let by_cat = cat.filtered(q.category.as_deref().filter(|c| !c.is_empty()), q.lang.as_deref());
    let mut list: Vec<&xtream::Item> = match q.q.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(text) => xtream::search(by_cat, text),
        None => by_cat,
    };
    match q.sort.as_str() {
        "added" => list.sort_by(|a, b| b.added.cmp(&a.added)),
        "name" => list.sort_by(|a, b| a.norm.cmp(&b.norm)),
        "rating" => list.sort_by(|a, b| {
            b.rating
                .unwrap_or(0.0)
                .partial_cmp(&a.rating.unwrap_or(0.0))
                .unwrap_or(std::cmp::Ordering::Equal)
        }),
        "year" => list.sort_by(|a, b| b.year.cmp(&a.year).then(b.added.cmp(&a.added))),
        _ => {}
    }
    let total = list.len();
    let page: Vec<Value> = list
        .into_iter()
        .skip(q.offset)
        .take(limit)
        .map(|i| i.to_json(&st.secret, kind))
        .collect();
    Ok(Json(json!({ "total": total, "offset": q.offset, "items": page })))
}

#[derive(Deserialize)]
struct SearchQ {
    q: String,
    lang: Option<String>,
    limit: Option<usize>,
}

async fn search_all(
    State(st): State<Arc<AppState>>,
    Path(pid): Path<String>,
    Query(q): Query<SearchQ>,
) -> AppResult<Json<Value>> {
    let pl = st.playlist(&pid).await?;
    let limit = q.limit.unwrap_or(40).clamp(1, 200);
    if normalize(&q.q).len() < 2 {
        return Err(AppError::bad_request("Escribe al menos 2 letras"));
    }
    let (live, movie, series) = tokio::try_join!(
        pl.catalog(&st.http, Kind::Live, false),
        pl.catalog(&st.http, Kind::Movie, false),
        pl.catalog(&st.http, Kind::Series, false),
    )?;
    let mut out = serde_json::Map::new();
    for (kind, cat) in [(Kind::Live, live), (Kind::Movie, movie), (Kind::Series, series)] {
        let hits = xtream::search(cat.filtered(None, q.lang.as_deref()), &q.q);
        out.insert(
            serde_json::to_value(kind).unwrap().as_str().unwrap().to_string(),
            json!({
                "total": hits.len(),
                "items": hits.into_iter().take(limit).map(|i| i.to_json(&st.secret, kind)).collect::<Vec<_>>(),
            }),
        );
    }
    Ok(Json(Value::Object(out)))
}

async fn movie(State(st): State<Arc<AppState>>, Path((pid, id)): Path<(String, u64)>) -> AppResult<Json<Value>> {
    let pl = st.playlist(&pid).await?;
    let raw = pl
        .call(&st.http, Some("get_vod_info"), &[("vod_id", &id.to_string())])
        .await?;
    Ok(Json(xtream::movie_info(&raw, &st.secret, id)))
}

async fn series(State(st): State<Arc<AppState>>, Path((pid, id)): Path<(String, u64)>) -> AppResult<Json<Value>> {
    let pl = st.playlist(&pid).await?;
    let raw = pl
        .call(&st.http, Some("get_series_info"), &[("series_id", &id.to_string())])
        .await?;
    Ok(Json(xtream::series_info(&raw, &st.secret, id)))
}

async fn epg(State(st): State<Arc<AppState>>, Path((pid, id)): Path<(String, u64)>) -> AppResult<Json<Value>> {
    let pl = st.playlist(&pid).await?;
    let raw = pl
        .call(
            &st.http,
            Some("get_short_epg"),
            &[("stream_id", &id.to_string()), ("limit", "6")],
        )
        .await?;
    Ok(Json(xtream::decode_epg(&raw)))
}
