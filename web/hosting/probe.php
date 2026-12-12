<?php
// Diagnóstico temporal: ¿responde FilmAffinity desde este hosting?
if (($_GET['k'] ?? '') !== '00c23dc6892b9b9fe73a4a2a') { http_response_code(404); exit; }
header('Content-Type: text/plain; charset=utf-8');
$urls = [
  'https://www.filmaffinity.com/es/search.php?stext=' . urlencode($_GET['q'] ?? 'el exorcista'),
  'https://www.filmaffinity.com/es/film695552.html',
];
foreach ($urls as $u) {
  $c = curl_init($u);
  curl_setopt_array($c, [CURLOPT_RETURNTRANSFER => true, CURLOPT_FOLLOWLOCATION => true, CURLOPT_TIMEOUT => 20,
    CURLOPT_USERAGENT => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
    CURLOPT_HTTPHEADER => ['Accept-Language: es-ES,es;q=0.9', 'Accept: text/html']]);
  $t = microtime(true); $b = curl_exec($c);
  echo $u, "\n  code=", curl_getinfo($c, CURLINFO_HTTP_CODE), " final=", curl_getinfo($c, CURLINFO_EFFECTIVE_URL), " bytes=", strlen((string)$b), " ms=", round((microtime(true)-$t)*1000), "\n";
  if (preg_match('/<title>([^<]*)/', (string)$b, $m)) echo "  title=", trim($m[1]), "\n";
  if (preg_match('/id="movie-rat-avg"[^>]*>\s*([\d,]+)/', (string)$b, $m)) echo "  nota=", $m[1], "\n";
  if (preg_match_all('/class="avgrat-box">([\d,]+)</', (string)$b, $m)) echo "  notas busqueda=", implode(' ', array_slice($m[1], 0, 5)), "\n";
}
