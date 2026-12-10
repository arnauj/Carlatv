//! Cliente de la API Xtream Codes (`player_api.php`) y catálogo en caché.

use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::Mutex;

use crate::util::*;

const CATALOG_TTL: Duration = Duration::from_secs(6 * 3600);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Live,
    Movie,
    Series,
}

impl Kind {
    pub const ALL: [Kind; 3] = [Kind::Live, Kind::Movie, Kind::Series];

    pub fn parse(s: &str) -> AppResult<Kind> {
        match s {
            "live" => Ok(Kind::Live),
            "movie" | "vod" => Ok(Kind::Movie),
            "series" => Ok(Kind::Series),
            _ => Err(AppError::bad_request("tipo desconocido (live|movie|series)")),
        }
    }
    pub fn idx(self) -> usize {
        self as usize
    }
    /// Segmento de ruta usado por el servidor para los streams.
    pub fn path(self) -> &'static str {
        match self {
            Kind::Live => "live",
            Kind::Movie => "movie",
            Kind::Series => "series",
        }
    }
    fn streams_action(self) -> &'static str {
        match self {
            Kind::Live => "get_live_streams",
            Kind::Movie => "get_vod_streams",
            Kind::Series => "get_series",
        }
    }
    fn categories_action(self) -> &'static str {
        match self {
            Kind::Live => "get_live_categories",
            Kind::Movie => "get_vod_categories",
            Kind::Series => "get_series_categories",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Creds {
    pub url: String,
    pub username: String,
    pub password: String,
}

impl Creds {
    pub fn normalized(mut self) -> AppResult<Self> {
        let mut u = self.url.trim().trim_end_matches('/').to_string();
        if u.is_empty() || self.username.trim().is_empty() || self.password.trim().is_empty() {
            return Err(AppError::bad_request("Faltan la URL, el usuario o la contraseña"));
        }
        if !u.starts_with("http://") && !u.starts_with("https://") {
            u = format!("http://{u}");
        }
        // quitamos un posible "/player_api.php" o "/get.php?..." pegado
        if let Ok(mut parsed) = url::Url::parse(&u) {
            parsed.set_query(None);
            parsed.set_path("");
            u = parsed.to_string().trim_end_matches('/').to_string();
        } else {
            return Err(AppError::bad_request("URL del servidor no válida"));
        }
        self.url = u;
        self.username = self.username.trim().to_string();
        self.password = self.password.trim().to_string();
        Ok(self)
    }

    pub fn id(&self) -> String {
        use sha2::{Digest, Sha256};
        let h = Sha256::digest(format!("{}|{}|{}", self.url, self.username, self.password));
        hex::encode(&h[..8])
    }

    fn api(&self, action: Option<&str>, extra: &[(&str, &str)]) -> String {
        let mut u = url::Url::parse(&format!("{}/player_api.php", self.url)).expect("url");
        {
            let mut q = u.query_pairs_mut();
            q.append_pair("username", &self.username);
            q.append_pair("password", &self.password);
            if let Some(a) = action {
                q.append_pair("action", a);
            }
            for (k, v) in extra {
                q.append_pair(k, v);
            }
        }
        u.to_string()
    }

    pub fn stream_url(&self, kind: Kind, id: u64, ext: &str) -> String {
        format!(
            "{}/{}/{}/{}/{}.{}",
            self.url,
            kind.path(),
            self.username,
            self.password,
            id,
            ext
        )
    }
}

// ---------- Catálogo ----------

#[derive(Serialize, Clone)]
pub struct Category {
    pub id: String,
    pub name: String,
    pub count: usize,
}

#[derive(Clone)]
pub struct Item {
    pub id: u64,
    pub name: String,
    pub icon: Option<String>,
    pub cats: Vec<String>,
    pub rating: Option<f32>,
    pub ext: Option<String>,
    pub added: i64,
    pub year: Option<u16>,
    pub norm: String,
    pub num: u64,
}

impl Item {
    pub fn to_json(&self, secret: &[u8], kind: Kind) -> Value {
        json!({
            "id": self.id,
            "kind": kind,
            "name": self.name,
            "icon": self.icon.as_deref().and_then(|i| image_url(secret, i)),
            "rating": self.rating,
            "ext": self.ext,
            "year": self.year,
            "added": self.added,
        })
    }
}

pub struct Catalog {
    pub categories: Vec<Category>,
    pub items: Vec<Item>,
}

impl Catalog {
    /// Categorías cuyo nombre empieza por un prefijo de idioma
    /// ("ES" → "ES - Películas", "ES| Deportes", "ESPAÑA SERIES"...).
    pub fn lang_categories(&self, lang: &str) -> std::collections::HashSet<&str> {
        let prefixes = lang_aliases(lang);
        self.categories
            .iter()
            .filter(|c| {
                let n = normalize(&c.name);
                let first = n.split(' ').next().unwrap_or("");
                prefixes.iter().any(|p| first == p)
            })
            .map(|c| c.id.as_str())
            .collect()
    }

    /// Elementos de una categoría (o de todas), opcionalmente filtrados por idioma.
    pub fn filtered<'a>(&'a self, category: Option<&str>, lang: Option<&str>) -> Vec<&'a Item> {
        let langs = lang.filter(|l| !l.trim().is_empty()).map(|l| self.lang_categories(l));
        self.items
            .iter()
            .filter(|i| match category {
                Some(c) => i.cats.iter().any(|x| x == c),
                None => true,
            })
            .filter(|i| match &langs {
                Some(set) => i.cats.iter().any(|x| set.contains(x.as_str())),
                None => true,
            })
            .collect()
    }
}

/// Campos que nos interesan de cada elemento; el resto se ignora al
/// deserializar para no cargar en memoria las listas enteras (50+ MB).
#[derive(Deserialize)]
struct RawItem {
    #[serde(default)]
    num: Value,
    #[serde(default)]
    name: Value,
    #[serde(default)]
    stream_id: Value,
    #[serde(default)]
    series_id: Value,
    #[serde(default)]
    stream_icon: Value,
    #[serde(default)]
    cover: Value,
    #[serde(default)]
    category_id: Value,
    #[serde(default)]
    category_ids: Value,
    #[serde(default)]
    rating: Value,
    #[serde(default)]
    container_extension: Value,
    #[serde(default)]
    added: Value,
    #[serde(default)]
    last_modified: Value,
    #[serde(default)]
    year: Value,
    #[serde(default, rename = "releaseDate")]
    release_date: Value,
}

#[derive(Deserialize)]
struct RawCategory {
    #[serde(default)]
    category_id: Value,
    #[serde(default)]
    category_name: Value,
}

fn parse_items(raw: Vec<RawItem>, kind: Kind) -> Vec<Item> {
    raw.into_iter()
        .filter_map(|r| {
            let id = match kind {
                Kind::Series => v_u64(&r.series_id),
                _ => v_u64(&r.stream_id),
            }?;
            let name = v_str(&r.name).unwrap_or_default().trim().to_string();
            let icon = match kind {
                Kind::Series => v_str(&r.cover),
                _ => v_str(&r.stream_icon),
            };
            let mut cats: Vec<String> = match &r.category_ids {
                Value::Array(a) => a.iter().filter_map(v_str).collect(),
                _ => vec![],
            };
            if let Some(c) = v_str(&r.category_id) {
                if !cats.contains(&c) {
                    cats.insert(0, c);
                }
            }
            let year = year_from_name(&name)
                .or_else(|| v_u64(&r.year).map(|y| y as u16))
                .or_else(|| v_str(&r.release_date).and_then(|d| year_from_name(&d)))
                .filter(|y| (1900..=2100).contains(y));
            Some(Item {
                id,
                norm: normalize(&name),
                name,
                icon,
                cats,
                rating: v_f32(&r.rating).filter(|r| *r > 0.0),
                ext: v_str(&r.container_extension),
                added: v_i64(&r.added).or_else(|| v_i64(&r.last_modified)).unwrap_or(0),
                year,
                num: v_u64(&r.num).unwrap_or(u64::MAX),
            })
        })
        .collect()
}

pub struct Playlist {
    pub creds: Creds,
    pub id: String,
    catalogs: [Mutex<Option<(Instant, Arc<Catalog>)>>; 3],
}

impl Playlist {
    pub fn new(creds: Creds) -> Self {
        Self {
            id: creds.id(),
            creds,
            catalogs: [Mutex::new(None), Mutex::new(None), Mutex::new(None)],
        }
    }

    pub async fn call(&self, http: &reqwest::Client, action: Option<&str>, extra: &[(&str, &str)]) -> AppResult<Value> {
        let resp = http
            .get(self.creds.api(action, extra))
            .timeout(Duration::from_secs(60))
            .send()
            .await?;
        if !resp.status().is_success() {
            return Err(AppError::upstream(format!("El servidor IPTV respondió {}", resp.status())));
        }
        let bytes = resp.bytes().await?;
        serde_json::from_slice(&bytes).map_err(|_| AppError::upstream("Respuesta no válida del servidor IPTV"))
    }

    /// Comprueba las credenciales y devuelve la información de la cuenta.
    pub async fn login(&self, http: &reqwest::Client) -> AppResult<Value> {
        let v = self.call(http, None, &[]).await?;
        let info = get(&v, "user_info");
        let auth = v_u64(get(info, "auth")).unwrap_or(0);
        if auth != 1 {
            return Err(AppError(
                axum::http::StatusCode::UNAUTHORIZED,
                "Usuario o contraseña incorrectos".into(),
            ));
        }
        Ok(json!({
            "status": gs(info, "status"),
            "exp_date": v_i64(get(info, "exp_date")),
            "max_connections": v_u64(get(info, "max_connections")),
            "active_cons": v_u64(get(info, "active_cons")),
            "message": gs(info, "message"),
        }))
    }

    pub async fn catalog(&self, http: &reqwest::Client, kind: Kind, refresh: bool) -> AppResult<Arc<Catalog>> {
        let mut slot = self.catalogs[kind.idx()].lock().await;
        if let Some((at, cat)) = slot.as_ref() {
            if !refresh && at.elapsed() < CATALOG_TTL {
                return Ok(cat.clone());
            }
        }
        let started = Instant::now();
        let fetch = |action: &'static str| {
            let url = self.creds.api(Some(action), &[]);
            let http = http.clone();
            async move {
                let resp = http.get(url).timeout(Duration::from_secs(180)).send().await?;
                if !resp.status().is_success() {
                    return Err(AppError::upstream(format!("El servidor IPTV respondió {}", resp.status())));
                }
                Ok::<_, AppError>(resp.bytes().await?)
            }
        };
        let (cats_bytes, items_bytes) =
            tokio::try_join!(fetch(kind.categories_action()), fetch(kind.streams_action()))?;

        let parsed = tokio::task::spawn_blocking(move || -> AppResult<Catalog> {
            let raw_cats: Vec<RawCategory> = serde_json::from_slice(&cats_bytes).unwrap_or_default();
            let raw_items: Vec<RawItem> = serde_json::from_slice(&items_bytes)
                .map_err(|e| AppError::upstream(format!("Lista no válida: {e}")))?;
            let mut items = parse_items(raw_items, kind);
            if kind == Kind::Live {
                items.sort_by_key(|i| i.num);
            }
            let mut counts = std::collections::HashMap::<&str, usize>::new();
            for it in &items {
                for c in &it.cats {
                    *counts.entry(c.as_str()).or_default() += 1;
                }
            }
            let categories = raw_cats
                .into_iter()
                .filter_map(|c| {
                    let id = v_str(&c.category_id)?;
                    let count = counts.get(id.as_str()).copied().unwrap_or(0);
                    (count > 0).then(|| Category {
                        name: v_str(&c.category_name).unwrap_or_else(|| id.clone()),
                        id,
                        count,
                    })
                })
                .collect();
            Ok(Catalog { categories, items })
        })
        .await
        .map_err(|e| AppError::upstream(e.to_string()))??;

        tracing::info!(
            "catálogo {:?} de {} cargado: {} elementos en {:?}",
            kind,
            self.id,
            parsed.items.len(),
            started.elapsed()
        );
        let cat = Arc::new(parsed);
        *slot = Some((Instant::now(), cat.clone()));
        Ok(cat)
    }
}

/// Formas habituales de nombrar un idioma en las categorías de los paneles.
pub fn lang_aliases(lang: &str) -> Vec<String> {
    let l = normalize(lang);
    let extra: &[&str] = match l.as_str() {
        "es" => &["es", "esp", "espana", "spain", "spanish", "espanol", "castellano", "spa"],
        "en" => &["en", "eng", "uk", "us", "usa", "english"],
        "fr" => &["fr", "fra", "france", "french", "francais"],
        "it" => &["it", "ita", "italy", "italia", "italian", "italiano"],
        "de" => &["de", "ger", "germany", "deutsch", "deutschland", "german"],
        "pt" => &["pt", "por", "portugal", "portuguese", "portugues", "br", "brasil", "brazil"],
        "ar" => &["ar", "ara", "arab", "arabic"],
        "lat" => &["lat", "latino", "latam", "latin", "latinoamerica"],
        _ => &[],
    };
    let mut v: Vec<String> = extra.iter().map(|s| s.to_string()).collect();
    if !v.contains(&l) {
        v.push(l);
    }
    v
}

// ---------- Búsqueda ----------

/// Devuelve los índices de los elementos que contienen todas las palabras
/// de la consulta, los que empiezan por ella primero.
pub fn search<'a>(items: impl IntoIterator<Item = &'a Item>, query: &str) -> Vec<&'a Item> {
    let q = normalize(query);
    let tokens: Vec<&str> = q.split(' ').filter(|t| !t.is_empty()).collect();
    if tokens.is_empty() {
        return items.into_iter().collect();
    }
    let mut hits: Vec<(u8, &Item)> = items
        .into_iter()
        .filter(|it| tokens.iter().all(|t| it.norm.contains(t)))
        .map(|it| {
            // quitamos prefijos de idioma tipo "es " para puntuar
            let stripped = strip_prefix_norm(&it.norm);
            let score = if stripped == q {
                0
            } else if stripped.starts_with(&q) {
                1
            } else if it.norm.split(' ').any(|w| w.starts_with(tokens[0])) {
                2
            } else {
                3
            };
            (score, it)
        })
        .collect();
    hits.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.added.cmp(&a.1.added)));
    hits.into_iter().map(|(_, it)| it).collect()
}

fn strip_prefix_norm(n: &str) -> &str {
    // "es twin peaks 1992" -> "twin peaks 1992" (prefijos de 2-3 letras en mayúsculas en el original)
    match n.split_once(' ') {
        Some((p, rest)) if p.len() <= 3 && p.chars().all(|c| c.is_ascii_alphabetic()) => rest,
        _ => n,
    }
}

// ---------- Fichas ----------

fn first_str(v: &Value) -> Option<String> {
    match v {
        Value::Array(a) => a.iter().find_map(v_str),
        other => v_str(other),
    }
}

pub fn movie_info(raw: &Value, secret: &[u8], id: u64) -> Value {
    let info = get(raw, "info");
    let data = get(raw, "movie_data");
    let img = |k: &str| first_str(get(info, k)).and_then(|u| image_url(secret, &u));
    json!({
        "id": id,
        "name": gs(info, "name").or_else(|| gs(data, "name")),
        "plot": gs(info, "plot").or_else(|| gs(info, "description")),
        "cover": img("cover_big").or_else(|| img("movie_image")),
        "backdrop": img("backdrop_path"),
        "genre": gs(info, "genre"),
        "director": gs(info, "director"),
        "cast": gs(info, "cast").or_else(|| gs(info, "actors")),
        "release": gs(info, "releasedate").or_else(|| gs(info, "release_date")),
        "duration": gs(info, "duration"),
        "duration_secs": v_u64(get(info, "duration_secs")),
        "rating": v_f32(get(info, "rating")),
        "trailer": gs(info, "youtube_trailer"),
        "ext": gs(data, "container_extension"),
    })
}

pub fn series_info(raw: &Value, secret: &[u8], id: u64) -> Value {
    let info = get(raw, "info");
    let img = |v: &Value, k: &str| first_str(get(v, k)).and_then(|u| image_url(secret, &u));

    let mut seasons: Vec<(u64, Vec<Value>)> = vec![];
    let mut push = |season_key: Option<u64>, eps: &Value| {
        if let Value::Array(list) = eps {
            for ep in list {
                let einfo = get(ep, "info");
                let season = v_u64(get(ep, "season")).or(season_key).unwrap_or(1);
                let e = json!({
                    "id": v_u64(get(ep, "id")),
                    "num": v_u64(get(ep, "episode_num")),
                    "title": gs(ep, "title"),
                    "ext": gs(ep, "container_extension"),
                    "plot": gs(einfo, "plot"),
                    "image": img(einfo, "movie_image"),
                    "duration": gs(einfo, "duration"),
                    "duration_secs": v_u64(get(einfo, "duration_secs")),
                });
                match seasons.iter_mut().find(|(s, _)| *s == season) {
                    Some((_, v)) => v.push(e),
                    None => seasons.push((season, vec![e])),
                }
            }
        }
    };
    match get(raw, "episodes") {
        Value::Object(map) => {
            for (k, eps) in map {
                push(k.parse().ok(), eps);
            }
        }
        Value::Array(arr) => {
            for eps in arr {
                push(None, eps);
            }
        }
        _ => {}
    }
    seasons.sort_by_key(|(s, _)| *s);
    for (_, eps) in seasons.iter_mut() {
        eps.sort_by_key(|e| e.get("num").and_then(Value::as_u64).unwrap_or(0));
    }

    json!({
        "id": id,
        "name": gs(info, "name"),
        "plot": gs(info, "plot"),
        "cover": img(info, "cover"),
        "backdrop": img(info, "backdrop_path"),
        "genre": gs(info, "genre"),
        "director": gs(info, "director"),
        "cast": gs(info, "cast"),
        "release": gs(info, "releaseDate").or_else(|| gs(info, "release_date")),
        "rating": v_f32(get(info, "rating")),
        "trailer": gs(info, "youtube_trailer"),
        "seasons": seasons.into_iter().map(|(n, eps)| json!({"season": n, "episodes": eps})).collect::<Vec<_>>(),
    })
}

pub fn decode_epg(raw: &Value) -> Value {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let dec = |v: &Value| {
        v_str(v)
            .and_then(|s| STANDARD.decode(s.as_bytes()).ok())
            .and_then(|b| String::from_utf8(b).ok())
    };
    let list = match get(raw, "epg_listings") {
        Value::Array(a) => a.clone(),
        _ => vec![],
    };
    Value::Array(
        list.iter()
            .map(|e| {
                json!({
                    "title": dec(get(e, "title")),
                    "description": dec(get(e, "description")),
                    "start": v_i64(get(e, "start_timestamp")),
                    "end": v_i64(get(e, "stop_timestamp")),
                })
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cat(names: &[&str]) -> Catalog {
        Catalog {
            categories: names
                .iter()
                .enumerate()
                .map(|(i, n)| Category { id: i.to_string(), name: n.to_string(), count: 1 })
                .collect(),
            items: vec![],
        }
    }

    #[test]
    fn idioma() {
        let c = cat(&["ES - PELÍCULAS", "ES| DEPORTES", "ESPAÑA SERIES", "ESTRENOS X", "EN - Movies", "4K-ES - Algo"]);
        let mut ids: Vec<&str> = c.lang_categories("ES").into_iter().collect();
        ids.sort();
        assert_eq!(ids, vec!["0", "1", "2"]);
    }
}
