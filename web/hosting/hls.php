<?php
// CarlaTV · conversor MKV → HLS (fMP4) sin recodificar.
//
// AirPlay y Chromecast no abren .mkv. Este script lee el .mkv del proveedor
// por partes (peticiones Range) y lo ofrece como HLS: una lista .m3u8,
// un segmento de inicio y trozos de unos segundos empaquetados en MP4
// fragmentado. No recodifica nada: solo cambia el envoltorio, así que
// apenas gasta procesador.
//
//   hls.php?u=<url del vídeo en base64url>            → lista .m3u8
//   hls.php?u=…&a=init                                → segmento de inicio
//   hls.php?u=…&a=seg&n=<n>                           → trozo n
//   hls.php?u=…&a=info                                → pistas de audio y subtítulos (JSON)
//   hls.php?u=…&a=cues&t=<pista>&from=<s>&to=<s>      → subtítulos de los trozos ya servidos
//   hls.php?a=ping                                    → comprobación
// Opcionales: &audio=<pista> y &lang=<es|en|…> para elegir el audio.
//
// Solo acepta direcciones de vídeo con forma Xtream (/movie/…, /series/…)
// terminadas en .mkv, y solo devuelve vídeo reempaquetado: no sirve como
// proxy de uso general.

declare(strict_types=1);

const SEG_TARGET = 6.0;          // duración objetivo de cada trozo (s)
const BYTES_PER_SEG = 8 << 20;   // trozos por tamaño si el mkv no tiene índice
const HEAD_BYTES = 512 * 1024;
const TOKEN_TTL = 600;           // el proveedor caduca las direcciones firmadas
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';

@set_time_limit(300);
ignore_user_abort(false);

header('Access-Control-Allow-Origin: *');
header('Access-Control-Expose-Headers: Content-Length, Content-Range');
header('X-Robots-Tag: noindex');

function fail(int $code, string $msg): never
{
    http_response_code($code);
    header('Content-Type: text/plain; charset=utf-8');
    header('Cache-Control: no-store');
    echo $msg, "\n";
    exit;
}

$action = $_GET['a'] ?? 'm3u8';

// registro mínimo para diagnosticar (sin direcciones ni credenciales):
// hls.php?a=log muestra las últimas peticiones
function log_path(): string
{
    return sys_get_temp_dir() . '/carlatv-hls.log';
}
$T0 = microtime(true);
if ($action !== 'log' && $action !== 'ping') {
    register_shutdown_function(function () use ($action, $T0) {
        $ua = substr(preg_replace('/[^\x20-\x7e]/', '', $_SERVER['HTTP_USER_AGENT'] ?? ''), 0, 90);
        $line = sprintf("%s %-5s %4s %3d %6.2fs %9d %s\n", date('H:i:s'), $action, $_GET['n'] ?? '', http_response_code(),
            microtime(true) - $T0, (int) (headers_list() ? array_reduce(headers_list(), fn($c, $h) => stripos($h, 'Content-Length:') === 0 ? (int) trim(substr($h, 15)) : $c, 0) : 0), $ua);
        $f = log_path();
        if (@filesize($f) > 200000) @rename($f, $f . '.1');
        @file_put_contents($f, $line, FILE_APPEND | LOCK_EX);
    });
}
if ($action === 'log') {
    header('Content-Type: text/plain; charset=utf-8');
    header('Cache-Control: no-store');
    $lines = @file(log_path()) ?: [];
    echo implode('', array_slice($lines, -150));
    exit;
}
if ($action === 'ping') {
    header('Content-Type: application/json');
    header('Cache-Control: no-store');
    echo json_encode(['ok' => true, 'hls' => 1]);
    exit;
}

// ---------- dirección del vídeo ----------

function b64url_decode(string $s): string
{
    $s = strtr($s, '-_', '+/');
    return (string) base64_decode($s . str_repeat('=', (4 - strlen($s) % 4) % 4), true);
}

$src = b64url_decode((string) ($_GET['u'] ?? ''));
$p = parse_url($src);
if (
    !$p || !in_array($p['scheme'] ?? '', ['http', 'https'], true) || empty($p['host'])
    || !preg_match('#^/(movie|series)/[^/]+/[^/]+/\d+\.mkv$#', $p['path'] ?? '')
) {
    fail(400, 'Dirección de vídeo no válida');
}
$host = strtolower($p['host']);
if (filter_var($host, FILTER_VALIDATE_IP) && !filter_var($host, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE)) {
    fail(400, 'Dirección de vídeo no válida');
}
$cfg = __DIR__ . '/hls-config.php';
if (is_file($cfg)) {
    $conf = include $cfg;
    $allowed = array_filter(array_map('strtolower', (array) ($conf['hosts'] ?? [])));
    if ($allowed && !in_array($host, $allowed, true)) fail(403, 'Servidor no permitido');
}

// ---------- caché ----------

function cache_dir(): string
{
    foreach ([sys_get_temp_dir() . '/carlatv-hls', __DIR__ . '/.hls-cache'] as $d) {
        if ((is_dir($d) || @mkdir($d, 0700, true)) && is_writable($d)) return $d;
    }
    fail(500, 'Sin carpeta temporal');
}
// audio elegido: cada elección tiene su propia ficha
$AUDIO = max(0, (int) ($_GET['audio'] ?? 0));
$LANG = preg_match('/^[a-z]{2}$/', (string) ($_GET['lang'] ?? '')) ? $_GET['lang'] : '';
$BASE = cache_dir() . '/' . hash('sha256', $src);
$CACHE = $BASE . ($AUDIO || $LANG ? "-$AUDIO$LANG" : '') . '.json';
$SUBS = $BASE . '.subs';

/**
 * Limpieza del caché (de vez en cuando): fuera lo que lleva 2 días sin usarse,
 * los ficheros temporales a medias y, si aun así hay demasiados, los más viejos.
 */
function cleanup_cache(string $dir): void
{
    if (random_int(0, 25) !== 0) return;
    $files = glob($dir . '/*.{json,lock,tmp,subs}', GLOB_BRACE) ?: [];
    $keep = [];
    foreach ($files as $f) {
        $m = @filemtime($f) ?: 0;
        $old = str_ends_with($f, '.tmp') ? 3600 : 86400 * 2;
        if ($m < time() - $old) @unlink($f);
        elseif (str_ends_with($f, '.json')) $keep[$f] = $m;
    }
    if (count($keep) > 400) {
        asort($keep);
        foreach (array_slice(array_keys($keep), 0, count($keep) - 400) as $f) {
            @unlink($f);
        }
    }
}

// ---------- red ----------

final class Net
{
    public string $src;
    public ?string $final = null;
    public int $resolvedAt = 0;

    public function __construct(string $src) { $this->src = $src; }

    /** Pide a la dirección del proveedor y apunta adónde redirige (dirección firmada). */
    public function resolve(): void
    {
        // la cuenta solo admite una conexión: si el iPhone aún está descargando
        // (justo al pasar a AirPlay), el proveedor nos rechaza un momento
        $waits = [2, 3, 4, 5, 6, 8, 10, 12, 15];
        for ($i = 0; ; $i++) {
            $code = $this->tryResolve();
            if ($code === 200 || $code === 206) return;
            if ($i >= count($waits) || in_array($code, [401, 404], true)) fail(502, "El proveedor respondió $code");
            sleep($waits[$i]);
        }
    }

    private function tryResolve(): int
    {
        $ch = curl_init($this->src);
        curl_setopt_array($ch, [
            CURLOPT_FOLLOWLOCATION => true,
            CURLOPT_MAXREDIRS => 5,
            CURLOPT_RANGE => '0-0',
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_CONNECTTIMEOUT => 10,
            CURLOPT_TIMEOUT => 20,
            CURLOPT_USERAGENT => UA,
            CURLOPT_PROTOCOLS => CURLPROTO_HTTP | CURLPROTO_HTTPS,
            CURLOPT_REDIR_PROTOCOLS => CURLPROTO_HTTP | CURLPROTO_HTTPS,
        ]);
        curl_exec($ch);
        $code = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        $url = (string) curl_getinfo($ch, CURLINFO_EFFECTIVE_URL);
        curl_close($ch);
        if ($code === 206 || $code === 200) {
            $this->final = $url;
            $this->resolvedAt = time();
        }
        return $code;
    }

    /** Bytes [start, start+len) del vídeo. Devuelve [datos, tamaño total|null]. */
    public function range(int $start, int $len, bool $retry = true): array
    {
        if (!$this->final || time() - $this->resolvedAt > TOKEN_TTL) $this->resolve();
        $total = null;
        $ch = curl_init($this->final);
        curl_setopt_array($ch, [
            CURLOPT_FOLLOWLOCATION => true,
            CURLOPT_MAXREDIRS => 5,
            CURLOPT_RANGE => $start . '-' . ($start + $len - 1),
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_CONNECTTIMEOUT => 10,
            CURLOPT_TIMEOUT => 240,
            CURLOPT_USERAGENT => UA,
            CURLOPT_PROTOCOLS => CURLPROTO_HTTP | CURLPROTO_HTTPS,
            CURLOPT_REDIR_PROTOCOLS => CURLPROTO_HTTP | CURLPROTO_HTTPS,
            CURLOPT_HEADERFUNCTION => function ($ch, $line) use (&$total) {
                if (preg_match('#^content-range:\s*bytes\s+\d+-\d+/(\d+)#i', $line, $m)) $total = (int) $m[1];
                return strlen($line);
            },
        ]);
        $data = curl_exec($ch);
        $code = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        curl_close($ch);
        if ($code === 206 && is_string($data)) return [$data, $total];
        if ($code === 200 && is_string($data) && $start === 0) return [substr($data, 0, $len), strlen($data)];
        if ($retry) {
            // dirección firmada caducada o servidor de vídeo distinto: volvemos a pedirla
            $this->resolve();
            return $this->range($start, $len, false);
        }
        fail(502, $code === 200 ? 'El servidor de vídeo no permite pedir por partes' : "El servidor de vídeo respondió $code");
    }
}

// ---------- EBML ----------

const ID_EBML = 0x1a45dfa3, ID_SEGMENT = 0x18538067, ID_SEEKHEAD = 0x114d9b74, ID_SEEK = 0x4dbb,
    ID_SEEKID = 0x53ab, ID_SEEKPOS = 0x53ac, ID_INFO = 0x1549a966, ID_TCSCALE = 0x2ad7b1, ID_DURATION = 0x4489,
    ID_TRACKS = 0x1654ae6b, ID_TRACKENTRY = 0xae, ID_TRACKNUMBER = 0xd7, ID_TRACKTYPE = 0x83, ID_FLAGDEFAULT = 0x88,
    ID_NAME = 0x536e, ID_BLOCKDURATION = 0x9b, ID_CODECID = 0x86, ID_CODECPRIVATE = 0x63a2, ID_DEFAULTDURATION = 0x23e383, ID_LANGUAGE = 0x22b59c,
    ID_VIDEO = 0xe0, ID_PIXELWIDTH = 0xb0, ID_PIXELHEIGHT = 0xba, ID_AUDIO = 0xe1, ID_SAMPLINGFREQ = 0xb5,
    ID_CHANNELS = 0x9f, ID_CONTENTENCODINGS = 0x6d80, ID_CONTENTENCODING = 0x6240, ID_CONTENTCOMPRESSION = 0x5034,
    ID_COMPALGO = 0x4254, ID_COMPSETTINGS = 0x4255, ID_CLUSTER = 0x1f43b675, ID_TIMECODE = 0xe7,
    ID_SIMPLEBLOCK = 0xa3, ID_BLOCKGROUP = 0xa0, ID_BLOCK = 0xa1, ID_REFERENCEBLOCK = 0xfb, ID_CUES = 0x1c53bb6b,
    ID_CUEPOINT = 0xbb, ID_CUETIME = 0xb3, ID_CUETRACKPOS = 0xb7, ID_CUETRACK = 0xf7, ID_CUECLUSTERPOS = 0xf1;
const TOP_LEVEL = [ID_SEEKHEAD, ID_INFO, ID_TRACKS, ID_CLUSTER, ID_CUES, 0x1254c367, 0x1043a770, 0x1941a469, 0xec];
const UNKNOWN = -1;

/** Cabecera de elemento en $pos: [id, tamaño|UNKNOWN, longitud de cabecera] o null si faltan bytes. */
function ebml_header(string $b, int $pos): ?array
{
    $n = strlen($b);
    if ($pos >= $n) return null;
    $first = ord($b[$pos]);
    $idLen = $first >= 0x80 ? 1 : ($first >= 0x40 ? 2 : ($first >= 0x20 ? 3 : ($first >= 0x10 ? 4 : 0)));
    if (!$idLen) throw new RuntimeException('EBML: ID no válido');
    if ($pos + $idLen >= $n) return null;
    $id = 0;
    for ($i = 0; $i < $idLen; $i++) $id = $id * 256 + ord($b[$pos + $i]);
    $v = ebml_vint($b, $pos + $idLen);
    if (!$v) return null;
    return [$id, $v[2] ? UNKNOWN : $v[0], $idLen + $v[1]];
}

/** Entero de longitud variable: [valor, longitud, desconocido]. */
function ebml_vint(string $b, int $pos): ?array
{
    if ($pos >= strlen($b)) return null;
    $first = ord($b[$pos]);
    $len = 1;
    $mask = 0x80;
    while ($len <= 8 && !($first & $mask)) { $len++; $mask >>= 1; }
    if ($len > 8) throw new RuntimeException('EBML: tamaño no válido');
    if ($pos + $len > strlen($b)) return null;
    $v = $first & ($mask - 1);
    $all = $v === $mask - 1;
    for ($i = 1; $i < $len; $i++) {
        $c = ord($b[$pos + $i]);
        $v = $v * 256 + $c;
        if ($c !== 0xff) $all = false;
    }
    return [$v, $len, $all];
}

function ebml_uint(string $b, int $pos, int $size): int
{
    $v = 0;
    for ($i = 0; $i < $size; $i++) $v = $v * 256 + ord($b[$pos + $i]);
    return $v;
}

function ebml_float(string $b, int $pos, int $size): float
{
    if ($size === 4) return unpack('G', substr($b, $pos, 4))[1];
    if ($size === 8) return unpack('E', substr($b, $pos, 8))[1];
    return 0.0;
}

/** Hijos de un elemento completo: lista de [id, pos del contenido, tamaño]. */
function ebml_children(string $b, int $start, int $end): array
{
    $out = [];
    $pos = $start;
    while ($pos < $end) {
        $h = ebml_header($b, $pos);
        if (!$h) break;
        $size = $h[1] === UNKNOWN ? $end - $pos - $h[2] : $h[1];
        $out[] = [$h[0], $pos + $h[2], $size];
        $pos += $h[2] + $size;
    }
    return $out;
}

/** Subtítulos de texto (los de imagen no se pueden pintar en la app). */
function is_text_sub(array $t): bool
{
    return $t['type'] === 17 && preg_match('#^S_TEXT/(UTF8|ASS|SSA|WEBVTT)$#', $t['codec']) === 1;
}

/** "spa", "es-ES", "cas"… → "es" */
function lang2(string $l): string
{
    $l = strtolower($l);
    $map = ['spa' => 'es', 'esp' => 'es', 'cas' => 'es', 'eng' => 'en', 'fre' => 'fr', 'fra' => 'fr', 'ger' => 'de', 'deu' => 'de', 'ita' => 'it', 'por' => 'pt', 'cat' => 'ca'];
    return $map[substr($l, 0, 3)] ?? substr($l, 0, 2);
}

function parse_tracks(string $b, int $start, int $end): array
{
    $out = [];
    foreach (ebml_children($b, $start, $end) as [$id, $pos, $size]) {
        if ($id !== ID_TRACKENTRY) continue;
        $t = ['number' => 0, 'type' => 0, 'codec' => '', 'priv' => null, 'width' => 0, 'height' => 0,
            'rate' => 8000, 'channels' => 1, 'defdur' => null, 'lang' => 'eng', 'default' => true, 'strip' => null, 'name' => ''];
        foreach (ebml_children($b, $pos, $pos + $size) as [$cid, $cp, $cs]) {
            switch ($cid) {
                case ID_TRACKNUMBER: $t['number'] = ebml_uint($b, $cp, $cs); break;
                case ID_TRACKTYPE: $t['type'] = ebml_uint($b, $cp, $cs); break;
                case ID_CODECID: $t['codec'] = rtrim(substr($b, $cp, $cs), "\0"); break;
                case ID_NAME: $t['name'] = rtrim(substr($b, $cp, $cs), "\0"); break;
                case ID_CODECPRIVATE: $t['priv'] = substr($b, $cp, $cs); break;
                case ID_DEFAULTDURATION: $t['defdur'] = ebml_uint($b, $cp, $cs) / 1e9; break;
                case ID_LANGUAGE: $t['lang'] = rtrim(substr($b, $cp, $cs), "\0"); break;
                case ID_FLAGDEFAULT: $t['default'] = ebml_uint($b, $cp, $cs) === 1; break;
                case ID_VIDEO:
                    foreach (ebml_children($b, $cp, $cp + $cs) as [$vid, $vp, $vs]) {
                        if ($vid === ID_PIXELWIDTH) $t['width'] = ebml_uint($b, $vp, $vs);
                        if ($vid === ID_PIXELHEIGHT) $t['height'] = ebml_uint($b, $vp, $vs);
                    }
                    break;
                case ID_AUDIO:
                    foreach (ebml_children($b, $cp, $cp + $cs) as [$aid, $ap, $as]) {
                        if ($aid === ID_SAMPLINGFREQ) $t['rate'] = (int) round(ebml_float($b, $ap, $as));
                        if ($aid === ID_CHANNELS) $t['channels'] = ebml_uint($b, $ap, $as);
                    }
                    break;
                case ID_CONTENTENCODINGS:
                    foreach (ebml_children($b, $cp, $cp + $cs) as [$eid, $ep, $es]) {
                        if ($eid !== ID_CONTENTENCODING) continue;
                        foreach (ebml_children($b, $ep, $ep + $es) as [$xid, $xp, $xs]) {
                            if ($xid !== ID_CONTENTCOMPRESSION) continue;
                            $algo = 0;
                            $set = null;
                            foreach (ebml_children($b, $xp, $xp + $xs) as [$zid, $zp, $zs]) {
                                if ($zid === ID_COMPALGO) $algo = ebml_uint($b, $zp, $zs);
                                if ($zid === ID_COMPSETTINGS) $set = substr($b, $zp, $zs);
                            }
                            if ($algo === 3 && $set !== null) $t['strip'] = $set;
                            else throw new RuntimeException('Pistas comprimidas no soportadas');
                        }
                    }
                    break;
            }
        }
        if ($t['type'] === 1 || $t['type'] === 2 || is_text_sub($t)) $out[] = $t;
    }
    return $out;
}

/** Cabecera, pistas, índice y lista de trozos. */
function analyze(Net $net, int $wantAudio, string $wantLang): array
{
    [$head, $total] = $net->range(0, HEAD_BYTES);
    $e = ebml_header($head, 0);
    if (!$e || $e[0] !== ID_EBML) fail(415, 'No es un fichero Matroska');
    $s = ebml_header($head, $e[2] + $e[1]);
    if (!$s || $s[0] !== ID_SEGMENT) fail(415, 'Matroska sin Segment');
    $segStart = $e[2] + $e[1] + $s[2];
    $info = ['segStart' => $segStart, 'duration' => 0.0, 'tcscale' => 1000000, 'tracks' => null,
        'firstCluster' => 0, 'cuesPos' => null, 'size' => $total];
    $seeks = [];
    $durRaw = 0.0;
    $parseInfo = function (string $b, int $st, int $en) use (&$info, &$durRaw) {
        foreach (ebml_children($b, $st, $en) as [$id, $p, $z]) {
            if ($id === ID_TCSCALE) $info['tcscale'] = ebml_uint($b, $p, $z);
            if ($id === ID_DURATION) $durRaw = ebml_float($b, $p, $z);
        }
        $info['infoDone'] = true;
    };
    $pos = $segStart;
    while ($pos < strlen($head)) {
        $h = ebml_header($head, $pos);
        if (!$h) break;
        $body = $pos + $h[2];
        if ($h[0] === ID_CLUSTER) { $info['firstCluster'] = $pos; break; }
        if ($h[1] === UNKNOWN) break;
        if ($body + $h[1] <= strlen($head)) {
            if ($h[0] === ID_SEEKHEAD) {
                foreach (ebml_children($head, $body, $body + $h[1]) as [$id, $p, $z]) {
                    if ($id !== ID_SEEK) continue;
                    $sid = 0;
                    $spos = 0;
                    foreach (ebml_children($head, $p, $p + $z) as [$xid, $xp, $xs]) {
                        if ($xid === ID_SEEKID) $sid = ebml_uint($head, $xp, $xs);
                        if ($xid === ID_SEEKPOS) $spos = ebml_uint($head, $xp, $xs);
                    }
                    $seeks[$sid] ??= $segStart + $spos;
                }
            } elseif ($h[0] === ID_INFO) $parseInfo($head, $body, $body + $h[1]);
            elseif ($h[0] === ID_TRACKS) $info['tracks'] = parse_tracks($head, $body, $body + $h[1]);
        }
        $pos = $body + $h[1];
    }
    $fetchEl = function (int $id) use ($net, $seeks): ?string {
        if (!isset($seeks[$id])) return null;
        [$hb] = $net->range($seeks[$id], 16);
        $h = ebml_header($hb, 0);
        if (!$h || $h[0] !== $id || $h[1] === UNKNOWN) return null;
        return $h[1] ? $net->range($seeks[$id] + $h[2], $h[1])[0] : '';
    };
    if (empty($info['infoDone']) && ($b = $fetchEl(ID_INFO)) !== null) $parseInfo($b, 0, strlen($b));
    if ($info['tracks'] === null) {
        $b = $fetchEl(ID_TRACKS);
        if ($b === null) fail(415, 'No se encontraron las pistas del vídeo');
        $info['tracks'] = parse_tracks($b, 0, strlen($b));
    }
    unset($info['infoDone']);
    $info['duration'] = $durRaw * $info['tcscale'] / 1e9;
    if (!$info['firstCluster']) $info['firstCluster'] = $seeks[ID_CLUSTER] ?? $pos;
    $info['cuesPos'] = $seeks[ID_CUES] ?? null;
    if (!$info['size']) fail(502, 'No se conoce el tamaño del vídeo');

    // pistas: vídeo compatible + audio en español si lo hay
    $video = null;
    $audio = null;
    foreach ($info['tracks'] as $t) {
        if ($t['type'] === 1 && !$video && in_array($t['codec'], ['V_MPEG4/ISO/AVC', 'V_MPEGH/ISO/HEVC'], true) && $t['priv']) $video = $t;
    }
    if (!$video) fail(415, 'El códec de vídeo no es compatible con AirPlay');
    $okAudio = fn($t) => $t['type'] === 2 && (str_starts_with($t['codec'], 'A_AAC') || in_array($t['codec'], ['A_AC3', 'A_EAC3', 'A_MPEG/L3'], true));
    $score = fn($t) => ($wantAudio && $t['number'] === $wantAudio ? 4 : 0)
        + (lang2($t['lang']) === ($wantLang ?: 'es') ? 2 : 0) + ($t['default'] ? 1 : 0);
    foreach ($info['tracks'] as $t) {
        if ($okAudio($t) && (!$audio || $score($t) > $score($audio))) $audio = $t;
    }
    $info['video'] = $video['number'];
    $info['audio'] = $audio['number'] ?? null;

    // índice de saltos → trozos
    $cues = [];
    $other = []; // marcas de otras pistas (subtítulos): cortar ahí partiría una escena
    if ($info['cuesPos'] !== null) {
        [$hb] = $net->range($info['cuesPos'], 16);
        $h = ebml_header($hb, 0);
        if ($h && $h[0] === ID_CUES && $h[1] !== UNKNOWN && $h[1] < 64 << 20) {
            [$b] = $net->range($info['cuesPos'] + $h[2], $h[1]);
            foreach (ebml_children($b, 0, strlen($b)) as [$id, $p, $z]) {
                if ($id !== ID_CUEPOINT) continue;
                $time = 0;
                $cpos = -1;
                $mine = false;
                foreach (ebml_children($b, $p, $p + $z) as [$cid, $cp, $cs]) {
                    if ($cid === ID_CUETIME) $time = ebml_uint($b, $cp, $cs);
                    if ($cid === ID_CUETRACKPOS) {
                        $trk = 0;
                        $cl = -1;
                        foreach (ebml_children($b, $cp, $cp + $cs) as [$tid, $tp, $ts]) {
                            if ($tid === ID_CUETRACK) $trk = ebml_uint($b, $tp, $ts);
                            if ($tid === ID_CUECLUSTERPOS) $cl = ebml_uint($b, $tp, $ts);
                        }
                        if ($cl >= 0 && ($trk === $video['number'] || $cpos < 0)) $cpos = $cl;
                        if ($cl >= 0 && $trk === $video['number']) $mine = true;
                    }
                }
                if ($cpos < 0) continue;
                $cue = [$time * $info['tcscale'] / 1e9, $segStart + $cpos];
                if ($mine) $cues[] = $cue;
                else $other[] = $cue;
            }
            if (count($cues) < 2) $cues = array_merge($cues, $other);
        }
    }
    usort($cues, fn($a, $b) => $a[0] <=> $b[0]);
    $end = $info['size'];
    if ($info['cuesPos'] !== null && $info['cuesPos'] > $info['firstCluster']) $end = min($end, $info['cuesPos']);
    $segs = []; // [tiempo inicial, posición inicial]
    if (count($cues) >= 2 && $info['duration'] > 0) {
        $segs[] = [0.0, $info['firstCluster']];
        foreach ($cues as [$t, $p]) {
            $last = $segs[count($segs) - 1];
            if ($p > $last[1] && $t - $last[0] >= SEG_TARGET && $info['duration'] - $t >= 2) $segs[] = [$t, $p];
        }
        $info['indexed'] = true;
    } else {
        // sin índice: trozos por tamaño y duración estimada
        $dur = $info['duration'] > 0 ? $info['duration'] : 3600.0;
        $n = max(1, (int) ceil(($end - $info['firstCluster']) / BYTES_PER_SEG));
        $span = max(1, $end - $info['firstCluster']);
        for ($i = 0; $i < $n; $i++) $segs[] = [$dur * min(1, $i * BYTES_PER_SEG / $span), $info['firstCluster'] + $i * BYTES_PER_SEG];
        $info['duration'] = $dur;
        $info['indexed'] = false;
    }
    $info['segs'] = $segs;
    $info['end'] = $end;
    return $info;
}

// ---------- muestras de un trozo ----------

/**
 * Lee los clusters que empiezan en [from, to) y devuelve sus muestras por pista:
 * [número de pista => [[pts (s), clave, datos], …]].
 */
function read_samples(Net $net, array $info, int $from, int $to, array $want): array
{
    $out = [];
    foreach ($want as $n) $out[$n] = [];
    $tracks = [];
    foreach ($info['tracks'] as $t) $tracks[$t['number']] = $t;
    $indexed = $info['indexed'];
    $sync = !$indexed;      // sin índice, el trozo empieza a mitad de un cluster
    $pos = $from;           // posición absoluta de $buf[0]
    $buf = '';
    $off = 0;
    $chunk = max(1 << 16, min($to - $from, 32 << 20));
    $clusterTc = 0;
    $inCluster = false;
    $clusterEnd = PHP_INT_MAX;
    $more = function () use (&$buf, &$pos, $net, $info, &$chunk): bool {
        $start = $pos + strlen($buf);
        if ($start >= $info['end']) return false;
        [$d] = $net->range($start, min($chunk, $info['end'] - $start));
        if ($d === '') return false;
        $buf .= $d;
        $chunk = 2 << 20;
        return true;
    };
    $consume = function (int $n) use (&$buf, &$off, &$pos) {
        $off += $n;
        if ($off > (4 << 20)) { $buf = substr($buf, $off); $pos += $off; $off = 0; }
    };
    $block = [ID_TIMECODE, ID_SIMPLEBLOCK, ID_BLOCKGROUP];

    for ($guard = 0; $guard < 2000000; $guard++) {
        $abs = $pos + $off;
        if ($inCluster && $abs >= $clusterEnd) $inCluster = false;
        if ($abs >= $to && ($indexed || !$inCluster)) break;
        if ($sync) {
            $i = strpos($buf, "\x1f\x43\xb6\x75", $off);
            if ($i === false) {
                $consume(max(0, strlen($buf) - 3 - $off));
                if ($pos + $off >= $to || !$more()) break;
                continue;
            }
            $consume($i - $off);
            // comprobamos que es un cluster de verdad: su primer hijo es Timecode, CRC-32, Void, Position o PrevSize
            if (strlen($buf) - $off < 16) { if (!$more()) break; continue; }
            try {
                $c = ebml_header($buf, $off);
                $tc = $c ? ebml_header($buf, $off + $c[2]) : null;
            } catch (RuntimeException) {
                $tc = null;
            }
            if (!$tc || !in_array($tc[0], [ID_TIMECODE, 0xbf, 0xec, 0xa7, 0xab], true)) { $consume(1); continue; }
            $sync = false;
            $inCluster = false;
            continue;
        }
        try {
            $h = ebml_header($buf, $off);
        } catch (RuntimeException) {
            $sync = true;
            $consume(1);
            continue;
        }
        if (!$h) { if (!$more()) break; continue; }
        [$id, $size, $hl] = $h;
        if ($id === ID_CLUSTER) {
            if ($abs >= $to) break; // es del trozo siguiente
            $inCluster = true;
            $clusterTc = 0;
            $clusterEnd = $size === UNKNOWN ? PHP_INT_MAX : $abs + $hl + $size;
            $consume($hl);
            continue;
        }
        if ($inCluster && $clusterEnd === PHP_INT_MAX && in_array($id, TOP_LEVEL, true)) $inCluster = false;
        if ($size === UNKNOWN) { $sync = true; $consume($hl); continue; }
        if ($inCluster && in_array($id, $block, true)) {
            if ($off + $hl + $size > strlen($buf)) { if (!$more()) break; continue; }
            $body = substr($buf, $off + $hl, $size);
            if ($id === ID_TIMECODE) $clusterTc = ebml_uint($body, 0, $size);
            elseif ($id === ID_SIMPLEBLOCK) {
                $tn = ebml_vint($body, 0);
                block($body, (ord($body[$tn[1] + 2]) & 0x80) !== 0, $clusterTc, $info, $tracks, $out);
            } else {
                $blk = null;
                $ref = false;
                $dur = 0.0;
                foreach (ebml_children($body, 0, $size) as [$cid, $cp, $cs]) {
                    if ($cid === ID_BLOCK) $blk = substr($body, $cp, $cs);
                    if ($cid === ID_REFERENCEBLOCK) $ref = true;
                    if ($cid === ID_BLOCKDURATION) $dur = ebml_uint($body, $cp, $cs) * $info['tcscale'] / 1e9;
                }
                if ($blk !== null) block($blk, !$ref, $clusterTc, $info, $tracks, $out, $dur);
            }
            $consume($hl + $size);
            continue;
        }
        // cualquier otro elemento (Cues, Tags, Void…): lo saltamos sin descargarlo
        if ($off + $hl + $size <= strlen($buf)) $consume($hl + $size);
        else {
            $pos = $abs + $hl + $size;
            $buf = '';
            $off = 0;
        }
    }
    return $out;
}

function block(string $b, bool $key, int $clusterTc, array $info, array $tracks, array &$out, float $dur = 0.0): void
{
    $tn = ebml_vint($b, 0);
    $num = $tn[0];
    if (!array_key_exists($num, $out)) return;
    $t = $tracks[$num];
    $p = $tn[1];
    $rel = (ord($b[$p]) << 8) | ord($b[$p + 1]);
    if ($rel >= 0x8000) $rel -= 0x10000;
    $flags = ord($b[$p + 2]);
    $p += 3;
    $pts = ($clusterTc + $rel) * $info['tcscale'] / 1e9;
    $lacing = ($flags >> 1) & 3;
    $len = strlen($b);
    if ($lacing === 0) $sizes = [$len - $p];
    else {
        $n = ord($b[$p++]) + 1;
        $sizes = [];
        if ($lacing === 1) {
            for ($i = 0; $i < $n - 1; $i++) {
                $s = 0;
                do { $v = ord($b[$p++]); $s += $v; } while ($v === 255);
                $sizes[] = $s;
            }
        } elseif ($lacing === 3) {
            $f = ebml_vint($b, $p);
            $p += $f[1];
            $sizes[] = $f[0];
            for ($i = 1; $i < $n - 1; $i++) {
                $d = ebml_vint($b, $p);
                $p += $d[1];
                $sizes[] = $sizes[$i - 1] + $d[0] - ((1 << (7 * $d[1] - 1)) - 1);
            }
        } else {
            $each = intdiv($len - $p, $n);
            for ($i = 0; $i < $n - 1; $i++) $sizes[] = $each;
        }
        $sizes[] = $len - $p - array_sum($sizes);
    }
    $step = $t['defdur'] ?? 0;
    foreach ($sizes as $i => $s) {
        $data = substr($b, $p, $s);
        $p += $s;
        if ($t['strip'] !== null) $data = $t['strip'] . $data;
        $out[$num][] = [$pts + $i * $step, $key || $t['type'] === 2, $data, $dur];
    }
}

// ---------- MP4 fragmentado ----------

function u16(int $n): string { return pack('n', $n & 0xffff); }
function u32(int $n): string { return pack('N', $n & 0xffffffff); }
function u64(int $n): string { return pack('J', $n); }
function box(string $type, string ...$parts): string
{
    $body = implode('', $parts);
    return u32(strlen($body) + 8) . $type . $body;
}
function fullbox(string $type, int $v, int $flags, string ...$parts): string
{
    return box($type, chr($v) . substr(u32($flags), 1), ...$parts);
}
function matrix(): string
{
    return u32(0x10000) . u32(0) . u32(0) . u32(0) . u32(0x10000) . u32(0) . u32(0) . u32(0) . u32(0x40000000);
}

final class Bits
{
    private int $p = 0;
    public function __construct(private string $b) {}
    public function read(int $n): int
    {
        $v = 0;
        for ($i = 0; $i < $n; $i++) {
            $byte = $this->p >> 3 < strlen($this->b) ? ord($this->b[$this->p >> 3]) : 0;
            $v = $v * 2 + (($byte >> (7 - ($this->p & 7))) & 1);
            $this->p++;
        }
        return $v;
    }
}

function hevc_codec(string $c): string
{
    $b = array_values(unpack('C*', substr($c, 0, 13)));
    $space = ['', 'A', 'B', 'C'][$b[1] >> 6];
    $tier = (($b[1] >> 5) & 1) ? 'H' : 'L';
    $compat = ($b[2] << 24) | ($b[3] << 16) | ($b[4] << 8) | $b[5];
    $rev = 0;
    for ($i = 0; $i < 32; $i++) { $rev = ($rev << 1) | ($compat & 1); $compat >>= 1; }
    $cons = array_slice($b, 6, 6);
    while ($cons && end($cons) === 0) array_pop($cons);
    return implode('.', array_merge(['hvc1', $space . ($b[1] & 0x1f), dechex($rev), $tier . $b[12]], array_map('dechex', $cons)));
}

function esds(int $ot, ?string $dsi): string
{
    $dsiDesc = $dsi !== null ? "\x05" . chr(strlen($dsi)) . $dsi : '';
    $dcd = "\x04" . chr(13 + strlen($dsiDesc)) . chr($ot) . "\x15" . "\0\0\0" . u32(0) . u32(0) . $dsiDesc;
    $es = "\x03" . chr(3 + strlen($dcd) + 3) . u16(1) . "\0" . $dcd . "\x06\x01\x02";
    return fullbox('esds', 0, 0, $es);
}

function aac_config(array $t): string
{
    $rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
    $idx = array_search($t['rate'], $rates, true);
    if ($idx === false) $idx = 3;
    $profile = preg_match('/HE|SBR/', $t['codec']) ? 5 : (str_contains($t['codec'], 'MAIN') ? 1 : 2);
    $v = ($profile << 11) | ($idx << 7) | (min($t['channels'], 7) << 3);
    return chr($v >> 8) . chr($v & 0xff);
}

function dac3(string $f): string
{
    $r = new Bits($f);
    $r->read(32);
    $fscod = $r->read(2);
    $frmsizecod = $r->read(6);
    $bsid = $r->read(5);
    $bsmod = $r->read(3);
    $acmod = $r->read(3);
    if (($acmod & 1) && $acmod !== 1) $r->read(2);
    if ($acmod & 4) $r->read(2);
    if ($acmod === 2) $r->read(2);
    $lfe = $r->read(1);
    $v = ($fscod << 22) | ($bsid << 17) | ($bsmod << 14) | ($acmod << 11) | ($lfe << 10) | (($frmsizecod >> 1) << 5);
    return box('dac3', substr(u32($v), 1));
}

/** [caja dec3, muestras por trama] */
function dec3(string $f, int $rate): array
{
    $r = new Bits($f);
    $r->read(16);
    $r->read(2);
    $r->read(3);
    $frmsiz = $r->read(11);
    $fscod = $r->read(2);
    $numblks = 6;
    if ($fscod === 3) $r->read(2);
    else $numblks = [1, 2, 3, 6][$r->read(2)];
    $acmod = $r->read(3);
    $lfe = $r->read(1);
    $bsid = $r->read(5);
    $samples = $numblks * 256;
    $sr = $fscod === 3 ? $rate : [48000, 44100, 32000][$fscod];
    $dataRate = (int) round(($frmsiz + 1) * 2 * 8 * $sr / $samples / 1000);
    $b = chr(($dataRate >> 5) & 0xff) . chr(($dataRate & 0x1f) << 3) . chr((($fscod & 3) << 6) | ($bsid << 1))
        . chr(($acmod << 1) | $lfe) . "\0";
    return [box('dec3', $b), $samples];
}

function audio_entry(string $type, int $ch, int $rate, string $ext): string
{
    return box($type, str_repeat("\0", 6), u16(1), u32(0), u32(0), u16($ch), u16(16), u16(0), u16(0), u32(($rate & 0xffff) << 16), $ext);
}

function video_entry(string $type, int $w, int $h, string $cfg): string
{
    return box($type, str_repeat("\0", 6), u16(1), u16(0), u16(0), u32(0), u32(0), u32(0), u16($w), u16($h),
        u32(0x00480000), u32(0x00480000), u32(0), u16(1), str_repeat("\0", 32), u16(0x18), u16(0xffff), $cfg);
}

/** Descripción MP4 de una pista: [entrada stsd, códec, reloj, muestras por trama]. */
function mux_track(array $t, string $first): ?array
{
    $c = $t['codec'];
    if ($t['type'] === 1) {
        if ($c === 'V_MPEG4/ISO/AVC') {
            $codec = sprintf('avc1.%02x%02x%02x', ord($t['priv'][1]), ord($t['priv'][2]), ord($t['priv'][3]));
            return [video_entry('avc1', $t['width'], $t['height'], box('avcC', $t['priv'])), $codec, 90000, 0];
        }
        if ($c === 'V_MPEGH/ISO/HEVC') {
            return [video_entry('hvc1', $t['width'], $t['height'], box('hvcC', $t['priv'])), hevc_codec($t['priv']), 90000, 0];
        }
        return null;
    }
    $rate = $t['rate'];
    if (str_starts_with($c, 'A_AAC')) {
        $asc = $t['priv'] !== null && strlen($t['priv']) >= 2 ? $t['priv'] : aac_config($t);
        return [audio_entry('mp4a', $t['channels'], $rate, esds(0x40, $asc)), 'mp4a.40.' . (ord($asc[0]) >> 3), $rate, 1024];
    }
    if ($c === 'A_AC3') return [audio_entry('ac-3', $t['channels'], $rate, dac3($first)), 'ac-3', $rate, 1536];
    if ($c === 'A_EAC3') {
        [$d, $n] = dec3($first, $rate);
        return [audio_entry('ec-3', $t['channels'], $rate, $d), 'ec-3', $rate, $n];
    }
    if ($c === 'A_MPEG/L3') return [audio_entry('mp4a', $t['channels'], $rate, esds(0x6b, null)), 'mp4a.6B', $rate, 1152];
    return null;
}

/** Segmento de inicio con todas las pistas. $muxes: [[id, tipo, entrada, reloj, ancho, alto], …] */
function init_segment(array $muxes, float $duration): string
{
    $ftyp = box('ftyp', 'iso6', u32(1), 'iso6', 'isom', 'mp41', 'dash');
    $dur = (int) round($duration * 1000);
    $mvhd = fullbox('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32($dur), u32(0x10000), u16(0x100), str_repeat("\0", 10), matrix(), str_repeat("\0", 24), u32(count($muxes) + 1));
    $traks = '';
    $trex = '';
    foreach ($muxes as [$id, $kind, $entry, $ts, $w, $h]) {
        $video = $kind === 1;
        $tkhd = fullbox('tkhd', 0, 3, u32(0), u32(0), u32($id), u32(0), u32($dur), str_repeat("\0", 8), u16(0), u16(0), u16($video ? 0 : 0x100), u16(0), matrix(), u32($w << 16), u32($h << 16));
        $mdhd = fullbox('mdhd', 0, 0, u32(0), u32(0), u32($ts), u32(0), u16(0x55c4), u16(0));
        $hdlr = fullbox('hdlr', 0, 0, u32(0), $video ? 'vide' : 'soun', str_repeat("\0", 12), ($video ? 'Video' : 'Audio') . "\0");
        $xmhd = $video ? fullbox('vmhd', 0, 1, str_repeat("\0", 8)) : fullbox('smhd', 0, 0, u32(0));
        $dinf = box('dinf', fullbox('dref', 0, 0, u32(1), fullbox('url ', 0, 1)));
        $stbl = box('stbl', fullbox('stsd', 0, 0, u32(1), $entry), fullbox('stts', 0, 0, u32(0)), fullbox('stsc', 0, 0, u32(0)), fullbox('stsz', 0, 0, u32(0), u32(0)), fullbox('stco', 0, 0, u32(0)));
        $traks .= box('trak', $tkhd, box('mdia', $mdhd, $hdlr, box('minf', $xmhd, $dinf, $stbl)));
        $trex .= fullbox('trex', 0, 0, u32($id), u32(1), u32(0), u32(0), u32(0));
    }
    return $ftyp . box('moov', $mvhd, $traks, box('mvex', $trex));
}

/** moof + mdat de una pista. $samples: [[datos, dts, duración, cts, clave], …] */
function fragment(int $seq, int $trackId, bool $video, array $samples): string
{
    $flags = 0x1 | 0x100 | 0x200 | 0x400 | ($video ? 0x800 : 0);
    $per = 12 + ($video ? 4 : 0);
    $trunSize = 12 + 8 + $per * count($samples);
    $tfhd = fullbox('tfhd', 0, 0x020000, u32($trackId));
    $tfdt = fullbox('tfdt', 1, 0, u64(max(0, $samples[0][1])));
    $mfhd = fullbox('mfhd', 0, 0, u32($seq));
    $moofSize = 8 + strlen($mfhd) + 8 + strlen($tfhd) + strlen($tfdt) + $trunSize;
    $entries = '';
    $data = '';
    foreach ($samples as [$d, , $dur, $cts, $key]) {
        $entries .= u32($dur) . u32(strlen($d)) . u32($key ? 0x02000000 : 0x01010000);
        if ($video) $entries .= u32($cts);
        $data .= $d;
    }
    $trun = fullbox('trun', 1, $flags, u32(count($samples)), u32($moofSize + 8), $entries);
    return box('moof', $mfhd, box('traf', $tfhd, $tfdt, $trun)) . box('mdat', $data);
}

/** Muestras de vídeo (en orden de decodificación) → [datos, dts, duración, cts, clave] en 1/90000 s. */
function video_samples(array $s, float $fallback): array
{
    $out = [];
    $last = (int) round($fallback * 90000) ?: 3754;
    // empezamos en el primer fotograma clave
    while ($s && !$s[0][1]) array_shift($s);
    $n = count($s);
    $i = 0;
    while ($i < $n) {
        $j = $i + 1;
        while ($j < $n && !$s[$j][1]) $j++;
        $g = array_slice($s, $i, $j - $i);
        $pts = array_map(fn($x) => (int) round($x[0] * 90000), $g);
        $sorted = $pts;
        sort($sorted);
        $next = $j < $n ? (int) round($s[$j][0] * 90000) : null;
        foreach ($g as $k => $x) {
            $dts = $sorted[$k];
            $dur = $k + 1 < count($g) ? $sorted[$k + 1] - $dts : ($next !== null ? $next - $dts : $last);
            if ($dur <= 0 || $dur > $last * 4) $dur = $last;
            else $last = $dur;
            $out[] = [$x[2], $dts, $dur, $pts[$k] - $dts, $x[1]];
        }
        $i = $j;
    }
    return $out;
}

/** Apunta los subtítulos de un trozo (una línea por trozo, una sola vez). */
function save_subs(string $file, int $n, array $subs, array $samples): void
{
    $c = [];
    foreach ($subs as $t) {
        foreach ($samples[$t['number']] ?? [] as [$pts, , $text, $dur]) $c[] = [$t['number'], round($pts, 3), round($pts + ($dur > 0 ? $dur : 3), 3), $text];
    }
    if (!$c) return;
    foreach (@file($file) ?: [] as $line) if (str_starts_with($line, "{\"n\":$n,")) return;
    $row = ['n' => $n, 'from' => min(array_column($c, 1)), 'to' => max(array_column($c, 2)), 'c' => $c];
    @file_put_contents($file, json_encode($row, JSON_INVALID_UTF8_SUBSTITUTE) . "\n", FILE_APPEND);
}

/** Muestras de audio → tramos continuos de [datos, dts, duración, 0, true]. */
function audio_runs(array $s, int $ts, int $per): array
{
    $runs = [];
    $cur = [];
    $next = null;
    foreach ($s as [$pts, , $d]) {
        // rejilla de tramas: los trozos se piden por separado y así encajan sin solaparse
        $t = (int) round($pts * $ts / $per) * $per;
        if ($next === null || abs($t - $next) > $ts * 0.15) {
            if ($cur) $runs[] = $cur;
            $cur = [];
            $next = $t;
        }
        $cur[] = [$d, $next, $per, 0, true];
        $next += $per;
    }
    if ($cur) $runs[] = $cur;
    return $runs;
}

// ---------- peticiones ----------

// subtítulos de lo ya servido: se guardan al leer cada trozo, sin pedir nada más
// al proveedor (por eso no hace falta esperar turno)
if ($action === 'cues') {
    $trk = (int) ($_GET['t'] ?? 0);
    $from = (float) ($_GET['from'] ?? 0);
    $to = (float) ($_GET['to'] ?? 0);
    $out = [];
    foreach (@file($SUBS, FILE_IGNORE_NEW_LINES) ?: [] as $line) {
        $l = json_decode($line, true);
        if (!is_array($l) || $l['to'] < $from || $l['from'] > $to) continue;
        foreach ($l['c'] as $c) if ($c[0] === $trk && $c[2] >= $from && $c[1] <= $to) $out[] = [$c[1], $c[2], $c[3]];
    }
    header('Content-Type: application/json');
    header('Cache-Control: no-store');
    echo json_encode($out, JSON_INVALID_UTF8_SUBSTITUTE);
    exit;
}

// una petición al proveedor cada vez: la cuenta solo admite una conexión y el
// receptor suele pedir varios trozos a la vez
$lock = fopen($BASE . '.lock', 'c');
if ($lock) flock($lock, LOCK_EX);

$net = new Net($src);
$meta = null;
if (is_file($CACHE) && ($j = json_decode((string) file_get_contents($CACHE), true)) && ($j['v'] ?? 0) === 3) {
    @touch($CACHE); // en uso: que la limpieza no lo borre
    $meta = $j;
    foreach ($meta['tracks'] as &$t) {
        $t['priv'] = $t['priv'] !== null ? base64_decode($t['priv']) : null;
        $t['strip'] = $t['strip'] !== null ? base64_decode($t['strip']) : null;
    }
    unset($t);
    $net->final = $meta['final'];
    $net->resolvedAt = $meta['resolvedAt'];
}

$save = function () use (&$meta, $net, $CACHE) {
    $meta['final'] = $net->final;
    $meta['resolvedAt'] = $net->resolvedAt;
    $m = $meta;
    $m['v'] = 3;
    $m['final'] = $net->final;
    $m['resolvedAt'] = $net->resolvedAt;
    foreach ($m['tracks'] as &$t) {
        $t['priv'] = $t['priv'] !== null ? base64_encode($t['priv']) : null;
        $t['strip'] = $t['strip'] !== null ? base64_encode($t['strip']) : null;
    }
    unset($t);
    @file_put_contents($CACHE . '.tmp', json_encode($m, JSON_INVALID_UTF8_SUBSTITUTE));
    @rename($CACHE . '.tmp', $CACHE);
};
cleanup_cache(dirname($CACHE));

try {
    if (!$meta) {
        $meta = analyze($net, $AUDIO, $LANG);
        $save();
    }
    $tracks = [];
    foreach ($meta['tracks'] as $t) $tracks[$t['number']] = $t;
    $v = $tracks[$meta['video']];
    $a = $meta['audio'] !== null ? $tracks[$meta['audio']] : null;
    $segs = $meta['segs'];
    $q = 'u=' . rawurlencode((string) $_GET['u']) . ($AUDIO ? "&audio=$AUDIO" : '') . ($LANG ? "&lang=$LANG" : '');

    // descripción de las pistas (el audio Dolby necesita una trama para su configuración)
    $muxInfo = function () use (&$meta, $net, $v, $a, $save) {
        if (!isset($meta['mux'])) {
            $first = '';
            if ($a && in_array($a['codec'], ['A_AC3', 'A_EAC3'], true)) {
                $s = read_samples($net, $meta, $meta['segs'][0][1], $meta['segs'][1][1] ?? $meta['end'], [$a['number']]);
                $first = $s[$a['number']][0][2] ?? '';
            }
            $vm = mux_track($v, '');
            $am = $a && ($first !== '' || !in_array($a['codec'], ['A_AC3', 'A_EAC3'], true)) ? mux_track($a, $first) : null;
            $meta['mux'] = [
                'v' => [base64_encode($vm[0]), $vm[1], $vm[2], $vm[3]],
                'a' => $am ? [base64_encode($am[0]), $am[1], $am[2], $am[3]] : null,
            ];
            $save();
        }
        return $meta['mux'];
    };

    if ($action === 'm3u8') {
        // lista maestra: códecs y resolución para que el receptor sepa si puede
        $mux = $muxInfo();
        $codecs = $mux['v'][1] . ($mux['a'] ? ',' . $mux['a'][1] : '');
        $bw = $meta['duration'] > 0 ? (int) (($meta['end'] - $meta['firstCluster']) * 8 / $meta['duration'] * 1.3) : 20000000;
        header('Content-Type: application/vnd.apple.mpegurl');
        header('Cache-Control: private, max-age=600');
        echo "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n",
            sprintf('#EXT-X-STREAM-INF:BANDWIDTH=%d,CODECS="%s",RESOLUTION=%dx%d', $bw, $codecs, $v['width'], $v['height']), "\n",
            'hls.php?', $q, "&a=media\n";
        exit;
    }

    if ($action === 'info') {
        $muxInfo();
        $list = [];
        foreach ($meta['tracks'] as $t) {
            if ($t['type'] === 1) continue;
            $list[] = ['number' => $t['number'], 'type' => $t['type'] === 2 ? 'audio' : 'subtitle', 'codec' => $t['codec'],
                'name' => $t['name'], 'language' => $t['lang'], 'channels' => $t['channels']];
        }
        header('Content-Type: application/json');
        header('Cache-Control: no-store');
        echo json_encode(['tracks' => $list, 'audio' => $meta['mux']['a'] ? $meta['audio'] : null, 'duration' => $meta['duration']], JSON_INVALID_UTF8_SUBSTITUTE);
        exit;
    }

    if ($action === 'media') {
        $mux = $muxInfo();
        $n = count($segs);
        $lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-PLAYLIST-TYPE:VOD'];
        if ($meta['indexed']) $lines[] = '#EXT-X-INDEPENDENT-SEGMENTS';
        $durs = [];
        for ($i = 0; $i < $n; $i++) $durs[] = max(0.1, (($segs[$i + 1][0] ?? $meta['duration'])) - $segs[$i][0]);
        $lines[] = '#EXT-X-TARGETDURATION:' . (int) ceil(max($durs));
        $lines[] = '#EXT-X-MEDIA-SEQUENCE:0';
        $lines[] = '#EXT-X-MAP:URI="hls.php?' . $q . '&a=init"';
        for ($i = 0; $i < $n; $i++) {
            $lines[] = sprintf('#EXTINF:%.3f,', $durs[$i]);
            $lines[] = 'hls.php?' . $q . '&a=seg&n=' . $i;
        }
        $lines[] = '#EXT-X-ENDLIST';
        header('Content-Type: application/vnd.apple.mpegurl');
        header('Cache-Control: private, max-age=600');
        echo implode("\n", $lines), "\n";
        exit;
    }

    if ($action === 'init') {
        $mux = $muxInfo();
        $list = [[1, 1, base64_decode($mux['v'][0]), $mux['v'][2], $v['width'], $v['height']]];
        if ($mux['a']) $list[] = [2, 2, base64_decode($mux['a'][0]), $mux['a'][2], 0, 0];
        $body = init_segment($list, $meta['duration']);
        header('Content-Type: video/mp4');
        header('Cache-Control: private, max-age=3600');
        header('Content-Length: ' . strlen($body));
        echo $body;
        exit;
    }

    if ($action === 'seg') {
        $n = (int) ($_GET['n'] ?? -1);
        if ($n < 0 || $n >= count($segs)) fail(404, 'Trozo inexistente');
        $mux = $muxInfo();
        $from = $segs[$n][1];
        $to = $segs[$n + 1][1] ?? $meta['end'];
        $want = [$v['number']];
        if ($mux['a']) $want[] = $a['number'];
        $subs = array_values(array_filter($meta['tracks'], 'is_text_sub'));
        foreach ($subs as $t) $want[] = $t['number'];
        $s = read_samples($net, $meta, $from, $to, $want);
        save_subs($SUBS, $n, $subs, $s);
        $vs = video_samples($s[$v['number']], (float) ($v['defdur'] ?? 0));
        $body = '';
        $seq = $n * 64 + 1;
        if ($vs) $body .= fragment($seq++, 1, true, $vs);
        if ($mux['a'] && $s[$a['number']]) {
            // cada bloque está en un único cluster: no hay audio repetido entre trozos
            foreach (audio_runs($s[$a['number']], $mux['a'][2], $mux['a'][3] ?: 1024) as $run) $body .= fragment($seq++, 2, false, $run);
        }
        if ($body === '') fail(502, 'Trozo vacío');
        if ($net->resolvedAt !== ($meta['resolvedAt'] ?? 0)) $save();
        header('Content-Type: video/mp4');
        header('Cache-Control: private, max-age=3600');
        header('Content-Length: ' . strlen($body));
        echo $body;
        exit;
    }
    fail(400, 'Acción desconocida');
} catch (RuntimeException $e) {
    fail(415, $e->getMessage());
}
