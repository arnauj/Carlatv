//! Utilidades compartidas: firmas HMAC, normalización de texto y lectura
//! tolerante de campos JSON (los servidores Xtream mezclan números y strings).

use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use hmac::{Hmac, KeyInit, Mac};
use serde_json::Value;
use sha2::Sha256;
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

// ---------- Errores ----------

#[derive(Debug)]
pub struct AppError(pub StatusCode, pub String);

impl AppError {
    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self(StatusCode::BAD_REQUEST, msg.into())
    }
    pub fn not_found(msg: impl Into<String>) -> Self {
        Self(StatusCode::NOT_FOUND, msg.into())
    }
    pub fn upstream(msg: impl Into<String>) -> Self {
        Self(StatusCode::BAD_GATEWAY, msg.into())
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let body = serde_json::json!({ "error": self.1 });
        (self.0, axum::Json(body)).into_response()
    }
}

impl From<reqwest::Error> for AppError {
    fn from(e: reqwest::Error) -> Self {
        // la URL lleva el usuario y la contraseña de la lista: fuera del mensaje
        AppError::upstream(format!("Error contactando con el servidor IPTV: {}", e.without_url()))
    }
}

pub type AppResult<T> = Result<T, AppError>;

// ---------- Firmas ----------

/// Firma una URL externa para que el proxy sólo acepte URLs emitidas por
/// este servidor (evita que se use como proxy abierto).
pub fn sign(secret: &[u8], url: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).expect("clave HMAC");
    mac.update(url.as_bytes());
    let out = mac.finalize().into_bytes();
    hex::encode(&out[..16])
}

pub fn verify(secret: &[u8], url: &str, sig: &str) -> bool {
    let expected = sign(secret, url);
    // comparación en tiempo constante
    expected.len() == sig.len()
        && expected
            .bytes()
            .zip(sig.bytes())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0
}

pub fn b64(s: &str) -> String {
    URL_SAFE_NO_PAD.encode(s.as_bytes())
}

pub fn unb64(s: &str) -> Option<String> {
    URL_SAFE_NO_PAD
        .decode(s.as_bytes())
        .ok()
        .and_then(|v| String::from_utf8(v).ok())
}

/// Ruta local firmada hacia el proxy genérico.
pub fn proxy_path(secret: &[u8], url: &str) -> String {
    format!("/api/proxy?u={}&s={}", b64(url), sign(secret, url))
}

/// Las imágenes `http://` se sirven a través del proxy (una PWA en HTTPS no
/// puede cargar contenido mixto). Las `https://` se dejan tal cual.
pub fn image_url(secret: &[u8], raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() || raw == "null" {
        return None;
    }
    if raw.starts_with("https://") {
        return Some(raw.to_string());
    }
    if raw.starts_with("http://") {
        return Some(format!("/api/img?u={}&s={}", b64(raw), sign(secret, raw)));
    }
    None
}

// ---------- Texto ----------

/// Minúsculas, sin acentos, sólo alfanuméricos separados por un espacio.
pub fn normalize(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut last_space = true;
    for c in s.nfd().filter(|c| !is_combining_mark(*c)) {
        if c.is_alphanumeric() {
            for l in c.to_lowercase() {
                out.push(l);
            }
            last_space = false;
        } else if !last_space {
            out.push(' ');
            last_space = true;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

/// Extrae un año "(1999)" o "1999" del título.
pub fn year_from_name(name: &str) -> Option<u16> {
    let b = name.as_bytes();
    if b.len() < 4 {
        return None;
    }
    for i in (0..=b.len() - 4).rev() {
        let w = &b[i..i + 4];
        if w.iter().all(|c| c.is_ascii_digit()) {
            let before_ok = i == 0 || !b[i - 1].is_ascii_digit();
            let after_ok = i + 4 == b.len() || !b[i + 4].is_ascii_digit();
            if before_ok && after_ok {
                let y: u16 = std::str::from_utf8(w).ok()?.parse().ok()?;
                if (1900..=2100).contains(&y) {
                    return Some(y);
                }
            }
        }
    }
    None
}

// ---------- JSON tolerante ----------

pub fn v_str(v: &Value) -> Option<String> {
    match v {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

pub fn v_u64(v: &Value) -> Option<u64> {
    match v {
        Value::Number(n) => n.as_u64().or_else(|| n.as_f64().map(|f| f as u64)),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

pub fn v_i64(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

pub fn v_f32(v: &Value) -> Option<f32> {
    match v {
        Value::Number(n) => n.as_f64().map(|f| f as f32),
        Value::String(s) => s.trim().replace(',', ".").parse().ok(),
        _ => None,
    }
}

pub fn get<'a>(v: &'a Value, key: &str) -> &'a Value {
    v.get(key).unwrap_or(&Value::Null)
}

pub fn gs(v: &Value, key: &str) -> Option<String> {
    v_str(get(v, key))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn error_sin_credenciales() {
        let e = reqwest::Client::new()
            .get("http://127.0.0.1:1/player_api.php?username=usuario1&password=clave1")
            .send()
            .await
            .unwrap_err();
        let msg = AppError::from(e).1;
        assert!(!msg.contains("usuario1") && !msg.contains("clave1"), "{msg}");
    }

    #[test]
    fn normaliza() {
        assert_eq!(normalize("ES - Películas: ¡Acción!"), "es peliculas accion");
        assert_eq!(normalize("  Ñandú  "), "nandu");
    }

    #[test]
    fn anio() {
        assert_eq!(year_from_name("ES - Twin Peaks (1992)"), Some(1992));
        assert_eq!(year_from_name("Canal 4K 12345"), None);
    }

    #[test]
    fn firma() {
        let k = b"clave";
        let s = sign(k, "http://x/y");
        assert!(verify(k, "http://x/y", &s));
        assert!(!verify(k, "http://x/z", &s));
    }
}
