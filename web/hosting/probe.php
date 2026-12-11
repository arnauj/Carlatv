<?php
// Diagnóstico temporal de CarlaTV (se borrará). Comprueba qué permite el hosting.
if (($_GET['k'] ?? '') !== 'f508776cbc8bdf034def4dda') { http_response_code(404); exit; }
header('Content-Type: text/plain; charset=utf-8');
echo "php ", PHP_VERSION, "\n";
echo "sapi ", php_sapi_name(), "\n";
echo "max_execution_time ", ini_get('max_execution_time'), "\n";
echo "memory_limit ", ini_get('memory_limit'), "\n";
echo "curl ", function_exists('curl_init') ? 'yes' : 'no', "\n";
echo "allow_url_fopen ", ini_get('allow_url_fopen'), "\n";
$dis = ini_get('disable_functions');
echo "disable_functions ", $dis, "\n";
foreach (['shell_exec','exec','proc_open','popen','passthru'] as $f) echo "fn $f ", function_exists($f) && stripos($dis, $f) === false ? 'yes' : 'no', "\n";
if (function_exists('shell_exec') && stripos($dis, 'shell_exec') === false) {
  echo "ffmpeg ", trim((string) @shell_exec('command -v ffmpeg 2>/dev/null; ls /usr/bin/ffmpeg /usr/local/bin/ffmpeg 2>/dev/null')), "\n";
  echo "uname ", trim((string) @shell_exec('uname -m')), "\n";
}
echo "set_time_limit ", @set_time_limit(0) ? 'ok' : 'no', "\n";
echo "ignore_user_abort ", function_exists('ignore_user_abort') ? 'yes' : 'no', "\n";
if (!empty($_GET['u']) && function_exists('curl_init')) {
  $c = curl_init($_GET['u']);
  curl_setopt_array($c, [CURLOPT_RETURNTRANSFER => true, CURLOPT_HEADER => true, CURLOPT_NOBODY => false, CURLOPT_FOLLOWLOCATION => false,
    CURLOPT_RANGE => '0-99', CURLOPT_TIMEOUT => 20, CURLOPT_USERAGENT => 'VLC/3.0.20 LibVLC/3.0.20']);
  $r = curl_exec($c);
  echo "fetch status ", curl_getinfo($c, CURLINFO_RESPONSE_CODE), " err ", curl_error($c), "\n";
  echo "redirect ", preg_replace('#/[A-Za-z0-9=]{40,}/#', '/<token>/', (string) curl_getinfo($c, CURLINFO_REDIRECT_URL)), "\n";
  echo "ip ", curl_getinfo($c, CURLINFO_LOCAL_IP), "\n";
}
