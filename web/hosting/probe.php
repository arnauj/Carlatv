<?php
// Diagnóstico temporal: cabecera de un vídeo (para ver sus pistas).
if (($_GET['k'] ?? '') !== '6ab2f7109fe4c34d27c721a0') { http_response_code(404); exit; }
set_time_limit(60);
$c = curl_init($_GET['url']); $buf = '';
curl_setopt_array($c, [CURLOPT_FOLLOWLOCATION => true, CURLOPT_TIMEOUT => 40, CURLOPT_USERAGENT => 'VLC/3.0.20 LibVLC/3.0.20', CURLOPT_HTTPHEADER => ['Range: bytes=0-3000000'],
  CURLOPT_WRITEFUNCTION => function ($ch, $d) use (&$buf) { $buf .= $d; return strlen($buf) >= 3000000 ? 0 : strlen($d); }]);
curl_exec($c); header('Content-Type: application/octet-stream'); header('X-Code: ' . curl_getinfo($c, CURLINFO_HTTP_CODE)); echo $buf;
