<?php
// Diagnóstico temporal: qué formato envía un canal en directo.
if (($_GET['k'] ?? '') !== '57a6f9a552ca12fc5ae9cf17') { http_response_code(404); exit; }
header('Content-Type: text/plain; charset=utf-8');
set_time_limit(60);
function get($u, $max = 0) {
  $c = curl_init($u);
  curl_setopt_array($c, [CURLOPT_RETURNTRANSFER => true, CURLOPT_FOLLOWLOCATION => true, CURLOPT_TIMEOUT => 20,
    CURLOPT_USERAGENT => 'VLC/3.0.20 LibVLC/3.0.20']);
  if ($max) curl_setopt($c, CURLOPT_RANGE, "0-" . ($max - 1));
  $b = curl_exec($c);
  $r = [$b, curl_getinfo($c, CURLINFO_HTTP_CODE), curl_getinfo($c, CURLINFO_EFFECTIVE_URL), curl_getinfo($c, CURLINFO_CONTENT_TYPE)];
  curl_close($c);
  return $r;
}
$T = ['0x01'=>'MPEG-1 vídeo','0x02'=>'MPEG-2 vídeo','0x03'=>'MP1 audio','0x04'=>'MP2 audio','0x0f'=>'AAC','0x11'=>'AAC-LATM','0x1b'=>'H.264','0x24'=>'H.265/HEVC','0x81'=>'AC-3','0x87'=>'E-AC-3','0x06'=>'privado (AC-3/subs/teletexto)','0x86'=>'SCTE-35'];
function pmt($ts, $T) {
  $pmtPid = null; $out = [];
  for ($i = 0; $i + 188 <= strlen($ts); $i += 188) {
    if (ord($ts[$i]) !== 0x47) { $j = strpos($ts, "\x47", $i + 1); if ($j === false) break; $i = $j - 188; continue; }
    $pid = ((ord($ts[$i+1]) & 0x1f) << 8) | ord($ts[$i+2]);
    $pusi = ord($ts[$i+1]) & 0x40; $af = (ord($ts[$i+3]) >> 4) & 3; $p = $i + 4;
    if ($af & 2) $p += 1 + ord($ts[$p]);
    if (!$pusi) continue;
    $p += 1 + ord($ts[$p]);
    if ($pid === 0 && $pmtPid === null) { $pmtPid = ((ord($ts[$p+10]) & 0x1f) << 8) | ord($ts[$p+11]); continue; }
    if ($pmtPid !== null && $pid === $pmtPid) {
      $len = ((ord($ts[$p+1]) & 0x0f) << 8) | ord($ts[$p+2]); $end = $p + 3 + $len - 4;
      $pil = ((ord($ts[$p+10]) & 0x0f) << 8) | ord($ts[$p+11]); $q = $p + 12 + $pil;
      while ($q + 5 <= $end) {
        $st = sprintf('0x%02x', ord($ts[$q])); $eil = ((ord($ts[$q+3]) & 0x0f) << 8) | ord($ts[$q+4]);
        $desc = substr($ts, $q + 5, $eil); $extra = '';
        if ($st === '0x06') { if (strpos($desc, "\x6a") !== false) $extra = ' AC-3'; elseif (strpos($desc, "\x7a") !== false) $extra = ' E-AC-3'; elseif (strpos($desc, "\x59") !== false) $extra = ' subtítulos DVB'; elseif (strpos($desc, "\x56") !== false) $extra = ' teletexto'; }
        $out[] = $st . ' ' . ($T[$st] ?? '?') . $extra;
        $q += 5 + $eil;
      }
      return $out;
    }
  }
  return $out ?: ['(sin PMT en el primer trozo)'];
}
// resolución del H.264: busca el SPS
function sps($ts) {
  if (preg_match('/\x00\x00\x01\x67(.)(.)(.)/s', $ts, $m)) return sprintf('perfil %d nivel %d', ord($m[1]), ord($m[3]));
  return '';
}
$base = $_GET['b']; $u = $_GET['u']; $p = $_GET['p'];
$raw = isset($_GET['raw']);
if ($raw) header('Content-Type: application/octet-stream');
foreach (explode(',', $_GET['ids']) as $id) {
  echo "== canal $id\n";
  [$m3u, $code, $eff] = get("$base/live/$u/$p/$id.m3u8");
  echo "  m3u8 http=$code\n";
  if ($code != 200) { echo "  ", substr((string)$m3u, 0, 200), "\n"; continue; }
  $lines = array_values(array_filter(array_map('trim', explode("\n", $m3u))));
  foreach ($lines as $l) if (str_starts_with($l, '#EXT-X-STREAM-INF') || str_starts_with($l, '#EXT-X-TARGETDURATION')) echo "  $l\n";
  $seg = null; foreach ($lines as $l) if ($l[0] !== '#') { $seg = $l; break; }
  if (!$seg) { echo "  sin trozos\n"; continue; }
  $abs = preg_match('#^https?://#', $seg) ? $seg : (str_starts_with($seg, '/') ? preg_replace('#^(https?://[^/]+).*#', '$1', $eff) . $seg : preg_replace('#[^/]*$#', '', $eff) . $seg);
  if (str_ends_with(parse_url($abs, PHP_URL_PATH) ?? '', '.m3u8')) {
    [$sub, , $eff2] = get($abs);
    foreach (explode("\n", $sub) as $l) { $l = trim($l); if ($l && $l[0] !== '#') { $abs = preg_match('#^https?://#', $l) ? $l : preg_replace('#[^/]*$#', '', $eff2) . $l; break; } }
  }
  [$ts, $c2, , $ct] = get($abs, 1500000);
  if ($raw) { echo $ts; exit; }
  echo "  trozo http=$c2 bytes=", strlen((string)$ts), " tipo=$ct\n";
  echo "  pistas: ", implode(' | ', pmt((string)$ts, $T)), "\n";
  $s = sps((string)$ts); if ($s) echo "  H.264 $s\n";
  usleep(800000);
}
