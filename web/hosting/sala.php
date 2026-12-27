<?php
// Enlace móvil → televisor de CarlaTV (relé mínimo en ficheros).
//
// La tele abre CarlaTV en su navegador y crea una «sala» con un código de 6
// cifras. El móvil, con ese código, le envía órdenes (qué ver, pausa, saltos)
// y lee el estado que publica la tele (posición, duración, pausa).
// No guarda nada más; las salas sin uso se borran a las 12 horas.
//
//   sala.php?a=ping                         → {"ok":true,"sala":1}
//   sala.php?a=new            (POST)        → {code, token}     (tele)
//   sala.php?a=poll&c=&k=&after=n           → {msgs:[...], last} (tele)
//   sala.php?a=status&c=&k=   (POST json)   → guarda el estado   (tele)
//   sala.php?a=send&c=        (POST json)   → {seq}              (móvil)
//   sala.php?a=state&c=                     → {online, status}   (móvil)

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
header('Access-Control-Allow-Origin: *');
header('Access-Control-Allow-Headers: Content-Type');
if (($_SERVER['REQUEST_METHOD'] ?? '') === 'OPTIONS') exit;

function out($data, int $code = 200): void
{
    http_response_code($code);
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function dir_salas(): string
{
    foreach ([sys_get_temp_dir() . '/carlatv-salas', __DIR__ . '/.salas'] as $d) {
        if ((is_dir($d) || @mkdir($d, 0700, true)) && is_writable($d)) return $d;
    }
    out(['error' => 'Sin carpeta temporal'], 500);
}
$DIR = dir_salas();

function path_for(string $code): string
{
    global $DIR;
    if (!preg_match('/^\d{6}$/', $code)) out(['error' => 'Código no válido'], 400);
    return "$DIR/$code.json";
}

function load(string $code): ?array
{
    $f = path_for($code);
    $h = is_file($f) ? @fopen($f, 'r') : false;
    if (!$h) return null;
    // con bloqueo: sin él se podía leer a medio escribir y dar la sala por caducada
    flock($h, LOCK_SH);
    $j = json_decode((string) stream_get_contents($h), true);
    fclose($h);
    return is_array($j) ? $j : null;
}

/** Abre la sala con bloqueo, deja modificarla y la guarda. */
function update(string $code, callable $fn)
{
    $f = path_for($code);
    if (!is_file($f)) out(['error' => 'No hay ninguna tele con ese código. Comprueba el número en la pantalla de la tele.'], 404);
    $h = fopen($f, 'c+');
    flock($h, LOCK_EX);
    $room = json_decode((string) stream_get_contents($h), true) ?: [];
    $res = $fn($room);
    ftruncate($h, 0);
    rewind($h);
    fwrite($h, json_encode($room, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
    fflush($h);
    flock($h, LOCK_UN);
    fclose($h);
    return $res;
}

function body(): array
{
    $raw = (string) file_get_contents('php://input');
    if (strlen($raw) > 64000) out(['error' => 'Mensaje demasiado grande'], 413);
    $j = json_decode($raw, true);
    return is_array($j) ? $j : [];
}

function cleanup(): void
{
    global $DIR;
    if (random_int(0, 20) !== 0) return;
    foreach (glob("$DIR/*.json") ?: [] as $f) {
        if (time() - (@filemtime($f) ?: 0) > 12 * 3600) @unlink($f);
    }
}

$a = $_GET['a'] ?? '';
$code = (string) ($_GET['c'] ?? '');

switch ($a) {
    case 'ping':
        out(['ok' => true, 'sala' => 1]);

    case 'new':
        cleanup();
        for ($i = 0; $i < 20; $i++) {
            $c = str_pad((string) random_int(0, 999999), 6, '0', STR_PAD_LEFT);
            if (!is_file(path_for($c))) break;
        }
        $token = bin2hex(random_bytes(16));
        $name = substr(trim((string) (body()['name'] ?? 'Televisor')), 0, 40) ?: 'Televisor';
        file_put_contents(path_for($c), json_encode(['token' => $token, 'name' => $name, 'seq' => 0, 'msgs' => [], 'status' => null, 'seen' => time()]));
        out(['code' => $c, 'token' => $token]);

    case 'poll':
        // la tele espera órdenes (hasta ~20 s si no hay ninguna)
        $after = (int) ($_GET['after'] ?? 0);
        $k = (string) ($_GET['k'] ?? '');
        $deadline = microtime(true) + 20;
        @set_time_limit(40);
        do {
            $r = load($code);
            if (!$r || !hash_equals($r['token'] ?? '', $k)) out(['error' => 'Sala caducada'], 404);
            $new = array_values(array_filter($r['msgs'], fn($m) => $m['seq'] > $after));
            if ($new || microtime(true) > $deadline) break;
            if (time() - ($r['seen'] ?? 0) > 5) update($code, function (&$room) { $room['seen'] = time(); });
            usleep(400000);
            clearstatcache();
        } while (true);
        // ya entregados: los datos de la lista (credenciales) no se quedan guardados
        update($code, function (&$room) use ($new) {
            $room['seen'] = time();
            $ids = array_map(fn($m) => $m['seq'], array_filter($new, fn($m) => ($m['type'] ?? '') === 'pair'));
            if ($ids) $room['msgs'] = array_values(array_filter($room['msgs'], fn($m) => !in_array($m['seq'], $ids, true)));
        });
        out(['msgs' => $new, 'last' => $r['seq']]);

    case 'status':
        $k = (string) ($_GET['k'] ?? '');
        $st = body();
        update($code, function (&$room) use ($k, $st) {
            if (!hash_equals($room['token'] ?? '', $k)) out(['error' => 'Sala caducada'], 404);
            $room['status'] = $st + ['at' => time()];
            $room['seen'] = time();
        });
        out(['ok' => true]);

    case 'send':
        $m = body();
        if (!isset($m['type'])) out(['error' => 'Mensaje sin tipo'], 400);
        $seq = update($code, function (&$room) use ($m) {
            $room['seq'] = ($room['seq'] ?? 0) + 1;
            $m['seq'] = $room['seq'];
            $m['at'] = time();
            $room['msgs'][] = $m;
            // solo las últimas órdenes
            $room['msgs'] = array_slice($room['msgs'], -20);
            return $room['seq'];
        });
        out(['seq' => $seq]);

    case 'state':
        $r = load($code);
        if (!$r) out(['error' => 'No hay ninguna tele con ese código. Comprueba el número en la pantalla de la tele.'], 404);
        out(['name' => $r['name'] ?? 'Televisor', 'online' => time() - ($r['seen'] ?? 0) < 45, 'status' => $r['status'] ?? null]);

    default:
        out(['error' => 'Acción desconocida'], 400);
}
