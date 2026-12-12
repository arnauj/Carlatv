<?php
// CarlaTV · análisis del formato de un canal en directo.
//
// Lee la lista .m3u8 de un canal y el principio del primer trozo, y dice qué
// vídeo y audio lleva y si el iPhone lo puede mostrar (hay señales «RAW» con
// imagen entrelazada o audio MP2 que Safari no admite).
//
//   live.php?a=probe&u=<url .m3u8 del canal en base64url>  → JSON
//
// Solo acepta direcciones con forma Xtream (/live/…/<id>.m3u8) y solo
// devuelve el resultado del análisis (nunca el vídeo): no sirve de proxy.
// Los resultados se guardan una semana.

declare(strict_types=1);

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
const TTL = 7 * 86400;

@set_time_limit(40);
header('Access-Control-Allow-Origin: *');
header('Content-Type: application/json; charset=utf-8');
header('X-Robots-Tag: noindex');

function out(int $code, array $data): never
{
    http_response_code($code);
    header('Cache-Control: ' . ($code === 200 ? 'max-age=3600' : 'no-store'));
    echo json_encode($data, JSON_UNESCAPED_UNICODE);
    exit;
}

if (($_GET['a'] ?? '') === 'ping') out(200, ['ok' => true, 'live' => 1]);

$s = strtr((string) ($_GET['u'] ?? ''), '-_', '+/');
$src = (string) base64_decode($s . str_repeat('=', (4 - strlen($s) % 4) % 4), true);
$p = parse_url($src);
if (
    !$p || !in_array($p['scheme'] ?? '', ['http', 'https'], true) || empty($p['host'])
    || !preg_match('#^/live/[^/]+/[^/]+/(\d+)\.m3u8$#', $p['path'] ?? '', $m)
) {
    out(400, ['error' => 'Dirección no válida']);
}
$host = strtolower($p['host']);
if (filter_var($host, FILTER_VALIDATE_IP) && !filter_var($host, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE)) {
    out(400, ['error' => 'Dirección no válida']);
}
$streamId = $m[1];

// ---------- caché ----------
$dir = sys_get_temp_dir() . '/carlatv-live';
@mkdir($dir, 0700, true);
$cache = $dir . '/' . hash('sha256', $host . '|' . $streamId) . '.json';
if (empty($_GET['fresh']) && is_file($cache) && time() - filemtime($cache) < TTL) {
    $c = @file_get_contents($cache);
    if ($c) {
        echo $c;
        exit;
    }
}

function get(string $url, int $max = 0): array
{
    $ch = curl_init($url);
    $buf = '';
    curl_setopt_array($ch, [
        CURLOPT_FOLLOWLOCATION => true,
        CURLOPT_MAXREDIRS => 5,
        CURLOPT_CONNECTTIMEOUT => 8,
        CURLOPT_TIMEOUT => 20,
        CURLOPT_USERAGENT => UA,
        CURLOPT_PROTOCOLS => CURLPROTO_HTTP | CURLPROTO_HTTPS,
        CURLOPT_REDIR_PROTOCOLS => CURLPROTO_HTTP | CURLPROTO_HTTPS,
        // cortamos en cuanto tenemos bastante: el directo no se acaba nunca
        CURLOPT_WRITEFUNCTION => function ($ch, $data) use (&$buf, $max) {
            $buf .= $data;
            return ($max && strlen($buf) >= $max) ? 0 : strlen($data);
        },
    ]);
    curl_exec($ch);
    $code = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    $eff = (string) curl_getinfo($ch, CURLINFO_EFFECTIVE_URL);
    curl_close($ch);
    return [$buf, $code, $eff];
}

function absolute(string $ref, string $base): string
{
    if (preg_match('#^https?://#i', $ref)) return $ref;
    if (str_starts_with($ref, '/')) return preg_replace('#^(https?://[^/]+).*$#i', '$1', $base) . $ref;
    return preg_replace('#[^/]*(\?.*)?$#', '', $base) . $ref;
}

function first_uri(string $m3u): ?string
{
    foreach (preg_split('/\r?\n/', $m3u) as $l) {
        $l = trim($l);
        if ($l !== '' && $l[0] !== '#') return $l;
    }
    return null;
}

// ---------- lista y primer trozo ----------
[$m3u, $code, $eff] = get($src, 200000);
if ($code !== 200 || !str_contains($m3u, '#EXTM3U')) out(502, ['error' => "El proveedor respondió $code"]);
$uri = first_uri($m3u);
if ($uri === null) out(502, ['error' => 'Lista vacía']);
$segUrl = absolute($uri, $eff);
if (preg_match('#\.m3u8(\?|$)#i', $segUrl)) {
    // lista maestra: bajamos a la primera variante
    [$sub, $c2, $eff2] = get($segUrl, 200000);
    $uri = $c2 === 200 ? first_uri($sub) : null;
    if ($uri === null) out(502, ['error' => 'Lista de variantes vacía']);
    $segUrl = absolute($uri, $eff2);
}
[$ts, $c3] = get($segUrl, 1200000);
if (strlen($ts) < 188 * 20) out(502, ['error' => "Trozo no disponible ($c3)"]);

// ---------- MPEG-TS: tablas PAT/PMT y primer SPS ----------
const STREAMS = [
    0x01 => ['v', 'mpeg1'], 0x02 => ['v', 'mpeg2'], 0x1b => ['v', 'h264'], 0x24 => ['v', 'hevc'],
    0x03 => ['a', 'mp2'], 0x04 => ['a', 'mp2'], 0x0f => ['a', 'aac'], 0x11 => ['a', 'aac-latm'],
    0x81 => ['a', 'ac3'], 0x87 => ['a', 'eac3'],
];

// sincronía: tres paquetes seguidos que empiezan por 0x47
$sync = 0;
for ($k = 0; $k < min(strlen($ts) - 377, 188 * 50); $k++) {
    if ($ts[$k] === "\x47" && $ts[$k + 188] === "\x47" && $ts[$k + 376] === "\x47") {
        $sync = $k;
        break;
    }
}
$pmtPid = null;
$pids = [];          // pid → [tipo, códec]
$video = null;
$audio = [];
$videoPid = null;
$pes = '';           // primeros bytes del vídeo (para buscar el SPS)
for ($i = $sync; $i + 188 <= strlen($ts); $i += 188) {
    if (ord($ts[$i]) !== 0x47) break;
    $pid = ((ord($ts[$i + 1]) & 0x1f) << 8) | ord($ts[$i + 2]);
    $pusi = (ord($ts[$i + 1]) & 0x40) !== 0;
    $afc = (ord($ts[$i + 3]) >> 4) & 3;
    $pos = $i + 4;
    if ($afc & 2) $pos += 1 + ord($ts[$pos]);
    if (!($afc & 1) || $pos >= $i + 188) continue;
    $payload = substr($ts, $pos, $i + 188 - $pos);
    if ($pid === 0 && $pusi && $pmtPid === null) {
        $q = 1 + ord($payload[0]);
        $pmtPid = ((ord($payload[$q + 10]) & 0x1f) << 8) | ord($payload[$q + 11]);
        continue;
    }
    if ($pmtPid !== null && $pid === $pmtPid && $pusi && !$pids) {
        $q = 1 + ord($payload[0]);
        $len = ((ord($payload[$q + 1]) & 0x0f) << 8) | ord($payload[$q + 2]);
        $end = min(strlen($payload), $q + 3 + $len - 4);
        $pil = ((ord($payload[$q + 10]) & 0x0f) << 8) | ord($payload[$q + 11]);
        $r = $q + 12 + $pil;
        while ($r + 5 <= $end) {
            $st = ord($payload[$r]);
            $epid = ((ord($payload[$r + 1]) & 0x1f) << 8) | ord($payload[$r + 2]);
            $eil = ((ord($payload[$r + 3]) & 0x0f) << 8) | ord($payload[$r + 4]);
            $desc = substr($payload, $r + 5, $eil);
            $kind = STREAMS[$st] ?? null;
            if ($st === 0x06) {
                // privado: AC-3/E-AC-3 van con un descriptor
                for ($d = 0; $d + 2 <= strlen($desc); $d += 2 + ord($desc[$d + 1])) {
                    $tag = ord($desc[$d]);
                    if ($tag === 0x6a) $kind = ['a', 'ac3'];
                    elseif ($tag === 0x7a) $kind = ['a', 'eac3'];
                }
            }
            if ($kind) {
                $pids[$epid] = $kind;
                if ($kind[0] === 'v' && $video === null) {
                    $video = $kind[1];
                    $videoPid = $epid;
                } elseif ($kind[0] === 'a' && !in_array($kind[1], $audio, true)) {
                    $audio[] = $kind[1];
                }
            }
            $r += 5 + $eil;
        }
        continue;
    }
    if ($videoPid !== null && $pid === $videoPid && strlen($pes) < 400000) $pes .= $payload;
}

// ---------- H.264: ¿entrelazado? (frame_mbs_only_flag del SPS) ----------
final class Bits
{
    private int $p = 0;
    public function __construct(private string $b) {}
    public function u(int $n): int
    {
        $v = 0;
        for ($i = 0; $i < $n; $i++) {
            $byte = $this->p >> 3;
            if ($byte >= strlen($this->b)) throw new RuntimeException('fin');
            $v = ($v << 1) | ((ord($this->b[$byte]) >> (7 - ($this->p & 7))) & 1);
            $this->p++;
        }
        return $v;
    }
    public function ue(): int
    {
        $z = 0;
        while ($this->u(1) === 0) if (++$z > 31) throw new RuntimeException('ue');
        return (1 << $z) - 1 + ($z ? $this->u($z) : 0);
    }
    public function se(): int
    {
        $k = $this->ue();
        return $k & 1 ? ($k + 1) >> 1 : -($k >> 1);
    }
}

function h264_sps(string $es): ?array
{
    $at = strpos($es, "\x00\x00\x01\x67");
    if ($at === false) return null;
    $raw = substr($es, $at + 4, 120);
    $raw = str_replace("\x00\x00\x03", "\x00\x00", $raw); // bytes de prevención
    try {
        $b = new Bits($raw);
        $profile = $b->u(8);
        $b->u(8);
        $level = $b->u(8);
        $b->ue();
        $chroma = 1;
        if (in_array($profile, [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135], true)) {
            $chroma = $b->ue();
            if ($chroma === 3) $b->u(1);
            $b->ue();
            $b->ue();
            $b->u(1);
            if ($b->u(1)) {
                for ($i = 0; $i < ($chroma !== 3 ? 8 : 12); $i++) {
                    if ($b->u(1)) {
                        $last = 8;
                        $next = 8;
                        for ($j = 0; $j < ($i < 6 ? 16 : 64); $j++) {
                            if ($next !== 0) $next = ($last + $b->se() + 256) % 256;
                            $last = $next === 0 ? $last : $next;
                        }
                    }
                }
            }
        }
        $b->ue();
        $poc = $b->ue();
        if ($poc === 0) $b->ue();
        elseif ($poc === 1) {
            $b->u(1);
            $b->se();
            $b->se();
            $n = $b->ue();
            for ($i = 0; $i < $n; $i++) $b->se();
        }
        $b->ue();
        $b->u(1);
        $w = ($b->ue() + 1) * 16;
        $hMap = $b->ue() + 1;
        $frameMbsOnly = $b->u(1);
        return [
            'profile' => $profile, 'level' => $level, 'chroma' => $chroma,
            'width' => $w, 'height' => $hMap * 16 * (2 - $frameMbsOnly),
            'interlaced' => $frameMbsOnly === 0,
        ];
    } catch (Throwable) {
        return null;
    }
}

// el vídeo de los PES: quitamos las cabeceras PES de forma aproximada (el SPS
// va justo detrás y lo buscamos por su código de inicio)
$sps = $video === 'h264' ? h264_sps($pes) : null;

// ---------- veredicto para el iPhone ----------
$problems = [];
if ($video === 'mpeg2' || $video === 'mpeg1') $problems[] = 'vídeo MPEG-2';
if ($video === 'hevc') $problems[] = 'vídeo H.265 en TS';
if ($sps && $sps['interlaced']) $problems[] = 'imagen entrelazada';
if ($sps && $sps['chroma'] !== 1) $problems[] = 'color 4:2:2';
$okAudio = array_values(array_intersect($audio, ['aac', 'ac3', 'eac3']));
if ($audio && !$okAudio) $problems[] = 'audio ' . strtoupper(implode('/', $audio));

$res = [
    'id' => (int) $streamId,
    'video' => $video,
    'audio' => $audio,
    'width' => $sps['width'] ?? null,
    'height' => $sps['height'] ?? null,
    'interlaced' => $sps['interlaced'] ?? null,
    'ios' => !$problems,
    'problems' => $problems,
    'at' => time(),
];
@file_put_contents($cache, json_encode($res, JSON_UNESCAPED_UNICODE), LOCK_EX);
out(200, $res);
