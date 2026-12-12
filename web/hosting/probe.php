<?php
// Diagnóstico temporal: formatos de «programas anteriores» del proveedor.
if (($_GET['k'] ?? '') !== '18ec41f1d8303239c633edf1') { http_response_code(404); exit; }
header('Content-Type: text/plain; charset=utf-8');
set_time_limit(90);
function get($u, $max = 2000) {
  $c = curl_init($u); $buf = '';
  curl_setopt_array($c, [CURLOPT_FOLLOWLOCATION => true, CURLOPT_TIMEOUT => 15, CURLOPT_USERAGENT => 'Mozilla/5.0 Safari/605.1.15',
    CURLOPT_WRITEFUNCTION => function ($ch, $d) use (&$buf, $max) { $buf .= $d; return strlen($buf) >= $max ? 0 : strlen($d); }]);
  curl_exec($c);
  $r = [curl_getinfo($c, CURLINFO_HTTP_CODE), curl_getinfo($c, CURLINFO_CONTENT_TYPE), preg_replace('#//[^/]+/#', '//HOST/', curl_getinfo($c, CURLINFO_EFFECTIVE_URL)), $buf];
  curl_close($c); return $r;
}
$b = $_GET['b']; $u = $_GET['u']; $p = $_GET['p']; $id = $_GET['id']; $dur = $_GET['dur'];
foreach (explode(',', $_GET['starts']) as $st) {
  foreach (["$b/timeshift/$u/$p/$dur/$st/$id.m3u8", "$b/timeshift/$u/$p/$dur/$st/$id.ts", "$b/streaming/timeshift.php?username=$u&password=$p&stream=$id&start=$st&duration=$dur"] as $url) {
    [$code, $ct, $eff, $body] = get($url, 200000);
    $kind = str_starts_with($body, '#EXTM3U') ? 'M3U8' : (strlen($body) && $body[0] === "\x47" ? 'TS' : substr(preg_replace('/\s+/', ' ', $body), 0, 80));
    echo str_replace([$u, $p], ['U', 'P'], preg_replace('#^https?://[^/]+#', '', $url)), "\n   => $code $ct $kind\n";
    if ($kind === 'M3U8') echo '      ', str_replace("\n", "\n      ", substr($body, 0, 200) . " … segs=" . substr_count($body, "#EXTINF")), "\n";
    usleep(700000);
  }
}
