<?php
/**
 * FalaAí — backend em PHP para a hospedagem da Oba Rádios.
 *
 * MESMA API do backend Node (server.js), para o mesmo frontend:
 *   POST /api/register  {name, email, password} -> 201 {token, user, progress}
 *   POST /api/login     {email, password}       -> 200 {token, user, progress}
 *   POST /api/logout    (Bearer)                -> 200 {ok:true}
 *   GET  /api/me        (Bearer)                -> 200 {user, progress}
 *   POST /api/progress  (Bearer) {progress}     -> 200 {progress}
 *   GET  /api/ranking                          -> 200 {ranking:[{name,xp,level}]}
 *
 * Banco: MySQL se as variáveis de ambiente DB_HOST/DB_NAME/DB_USER/DB_PASS
 * estiverem definidas (ou em config.php, ver abaixo); senão usa SQLite
 * num ficheiro data/falaai.sqlite — sem precisar de criar base de dados
 * no painel. Senhas com password_hash() (bcrypt), nunca em texto puro.
 * Token de sessão aleatório, válido por 30 dias.
 *
 * Instalação no painel da Oba Rádios: copia public/index.html, public/api.php
 * e public/.htaccess para a pasta do site (ex.: public_html/falaai/).
 * O .htaccess reescreve /api/* para api.php. Ver README.md.
 *
 * ATENÇÃO: este ficheiro NÃO foi executado nesta máquina (não há PHP aqui).
 * Depois de subir para a hospedagem, testa com os comandos do README.md
 * antes de apontar o APK para ele.
 */
header('Content-Type: application/json; charset=utf-8');

// ---- Configuração: variáveis de ambiente, ou config.php (não versionado) ----
if (file_exists(__DIR__ . '/config.php')) { require __DIR__ . '/config.php'; }
function envv($k, $d = null) {
    if (isset($GLOBALS['FALAAI_CONFIG'][$k])) return $GLOBALS['FALAAI_CONFIG'][$k];
    $v = getenv($k);
    return $v === false ? $d : $v;
}
define('TOKEN_TTL', 30 * 24 * 60 * 60);

function fail($code, $msg) { http_response_code($code); echo json_encode(['error' => $msg]); exit; }

function db() {
    static $pdo = null;
    if ($pdo) return $pdo;
    $host = envv('DB_HOST'); $name = envv('DB_NAME');
    $user = envv('DB_USER'); $pass = envv('DB_PASS');
    try {
        if ($host && $name) {
            $pdo = new PDO("mysql:host=$host;dbname=$name;charset=utf8mb4", $user, $pass,
                [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
        } else {
            $dir = __DIR__ . '/data';
            if (!is_dir($dir)) mkdir($dir, 0755, true);
            $pdo = new PDO('sqlite:' . $dir . '/falaai.sqlite',
                null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
        }
    } catch (Exception $e) { fail(500, 'Não consegui ligar ao banco de dados.'); }
    $driver = $pdo->getAttribute(PDO::ATTR_DRIVER_NAME);
    $ai = $driver === 'mysql' ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
    $pdo->exec("CREATE TABLE IF NOT EXISTS users (
        email VARCHAR(255) PRIMARY KEY, name VARCHAR(255) NOT NULL,
        salt VARCHAR(64) NOT NULL, hash VARCHAR(255) NOT NULL,
        created_at VARCHAR(32) NOT NULL)");
    $pdo->exec("CREATE TABLE IF NOT EXISTS sessions (
        token VARCHAR(128) PRIMARY KEY, email VARCHAR(255) NOT NULL,
        created_at BIGINT NOT NULL)");
    $pdo->exec("CREATE TABLE IF NOT EXISTS progress (
        email VARCHAR(255) PRIMARY KEY, xp INT NOT NULL DEFAULT 0,
        coins INT NOT NULL DEFAULT 0, level VARCHAR(16) NULL,
        language VARCHAR(5) NOT NULL DEFAULT 'en', minutes INT NOT NULL DEFAULT 0,
        quiz_done INT NOT NULL DEFAULT 0, lesson_done INT NOT NULL DEFAULT 0,
        swear INT NOT NULL DEFAULT 1, luna_pt INT NOT NULL DEFAULT 1,
        extra TEXT NULL,
        updated_at VARCHAR(32) NOT NULL)");
    // Migração (só SQLite): tabelas criadas antes da v3.0 não têm a coluna extra.
    if ($driver === 'sqlite') {
        try {
            $cols = $pdo->query("PRAGMA table_info(progress)")->fetchAll(PDO::FETCH_ASSOC);
            $hasExtra = false;
            foreach ($cols as $c) { if (($c['name'] ?? '') === 'extra') $hasExtra = true; }
            if (!$hasExtra) $pdo->exec("ALTER TABLE progress ADD COLUMN extra TEXT NULL");
        } catch (Exception $e) {}
    }
    return $pdo;
}

function body() {
    $raw = file_get_contents('php://input');
    if (!$raw) return [];
    $j = json_decode($raw, true);
    return is_array($j) ? $j : [];
}
function public_user($u) { return ['name' => $u['name'], 'email' => $u['email'], 'createdAt' => $u['created_at']]; }
function clean_progress($row) {
    if (!$row) $row = [];
    // Campos extras da v3.0 (estrelas, perguntas respondidas, voz, plano):
    // vêm no JSON da coluna `extra` ou já no array (quando o frontend manda).
    $extra = [];
    if (!empty($row['extra']) && is_string($row['extra'])) {
        $d = json_decode($row['extra'], true);
        if (is_array($d)) $extra = $d;
    }
    $src = array_merge($extra, $row);
    if (!isset($src['language']) && isset($src['lang'])) $src['language'] = $src['lang'];
    $stars = ['quiz' => 0, 'lesson' => 0, 'game' => 0];
    if (is_array($src['stars'] ?? null)) {
        foreach (['quiz', 'lesson', 'game'] as $k) $stars[$k] = max(0, min(3, (int)($src['stars'][$k] ?? 0)));
    }
    $answered = ['en' => [], 'es' => [], 'fr' => [], 'it' => []];
    if (is_array($src['answered'] ?? null)) {
        foreach (['en', 'es', 'fr', 'it'] as $l) {
            if (is_array($src['answered'][$l] ?? null)) {
                $answered[$l] = array_values(array_slice(array_filter($src['answered'][$l], 'is_string'), 0, 500));
            }
        }
    }
    return [
        'xp' => max(0, (int)($row['xp'] ?? 0)),
        'coins' => max(0, (int)($row['coins'] ?? 0)),
        'level' => $row['level'] ?? null,
        'language' => in_array($src['language'] ?? 'en', ['en','es','fr','it']) ? $src['language'] : 'en',
        'lang' => in_array($src['language'] ?? 'en', ['en','es','fr','it']) ? $src['language'] : 'en',
        'minutes' => max(0, (int)($row['minutes'] ?? 0)),
        'quizDone' => !empty($row['quiz_done']),
        'lessonDone' => !empty($row['lesson_done']),
        'swear' => ($row['swear'] ?? 1) != 0,
        'lunaPT' => ($row['luna_pt'] ?? 1) != 0,
        'stars' => $stars,
        'answered' => $answered,
        'voicePersona' => ($src['voicePersona'] ?? 'luna') === 'leo' ? 'leo' : 'luna',
        'bestCombo' => max(0, (int)($src['bestCombo'] ?? 0)),
        'talkDone' => max(0, (int)($src['talkDone'] ?? 0)),
        'onboarding' => (isset($src['onboarding']) && is_array($src['onboarding'])) ? $src['onboarding'] : null,
    ];
}
function password_valid($pw) {
    return is_string($pw) && strlen($pw) >= 8
        && preg_match('/[A-ZÀ-Þ]/u', $pw) && preg_match('/[a-zà-ÿ]/u', $pw)
        && preg_match('/[0-9]/', $pw);
}
function auth_email() {
    $h = $_SERVER['HTTP_AUTHORIZATION'] ?? '';
    if (!preg_match('/^Bearer\s+(\S+)$/', $h, $m)) return null;
    $pdo = db();
    $st = $pdo->prepare('SELECT email, created_at FROM sessions WHERE token = ?');
    $st->execute([$m[1]]);
    $s = $st->fetch(PDO::FETCH_ASSOC);
    if (!$s) return null;
    if (time() - (int)$s['created_at'] > TOKEN_TTL) {
        $pdo->prepare('DELETE FROM sessions WHERE token = ?')->execute([$m[1]]);
        return null;
    }
    return $s['email'];
}

// ---- Rota: /api/register -> route=register (via .htaccess) ou path ----
$route = $_GET['route'] ?? '';
if (!$route) {
    $path = parse_url($_SERVER['REQUEST_URI'] ?? '', PHP_URL_PATH);
    $route = trim(preg_replace('#^.*/api/#', '', $path), '/');
}
$route = explode('/', $route)[0];
$method = $_SERVER['REQUEST_METHOD'];
$pdo = db();

if ($method === 'GET' && $route === 'ranking') {
    $st = $pdo->query('SELECT p.email, p.xp, p.coins, p.level, p.extra, u.name FROM progress p LEFT JOIN users u ON u.email = p.email ORDER BY p.xp DESC LIMIT 10');
    $out = [];
    foreach ($st->fetchAll(PDO::FETCH_ASSOC) as $r) {
        $first = explode(' ', trim($r['name'] ?? $r['email']))[0];
        $cp = clean_progress($r);
        $out[] = ['name' => $first, 'xp' => (int)$r['xp'], 'coins' => (int)$r['coins'],
            'stars' => ($cp['stars']['quiz'] + $cp['stars']['lesson'] + $cp['stars']['game']), 'level' => $r['level']];
    }
    echo json_encode(['ranking' => $out]); exit;
}

if ($method === 'POST' && $route === 'register') {
    $b = body();
    $name = trim($b['name'] ?? '');
    $email = strtolower(trim($b['email'] ?? ''));
    $pw = $b['password'] ?? '';
    if (mb_strlen($name) < 2) fail(400, 'Digite seu nome (pelo menos 2 letras).');
    if (!filter_var($email, FILTER_VALIDATE_EMAIL)) fail(400, 'Digite um e-mail válido.');
    if (!password_valid($pw)) fail(400, 'A senha precisa de pelo menos 8 caracteres, com maiúscula, minúscula e número.');
    $st = $pdo->prepare('SELECT email FROM users WHERE email = ?'); $st->execute([$email]);
    if ($st->fetch()) fail(409, 'Este e-mail já tem uma conta. Tente entrar.');
    $now = gmdate('c');
    $pdo->prepare('INSERT INTO users (email, name, salt, hash, created_at) VALUES (?,?,?,?,?)')
        ->execute([$email, $name, '', password_hash($pw, PASSWORD_DEFAULT), $now]);
    $pdo->prepare('INSERT INTO progress (email, updated_at) VALUES (?,?)')->execute([$email, $now]);
    $token = bin2hex(random_bytes(32));
    $pdo->prepare('INSERT INTO sessions (token, email, created_at) VALUES (?,?,?)')->execute([$token, $email, time()]);
    http_response_code(201);
    echo json_encode(['token' => $token, 'user' => public_user(['name' => $name, 'email' => $email, 'created_at' => $now]),
        'progress' => clean_progress(null)]);
    exit;
}

if ($method === 'POST' && $route === 'login') {
    $b = body();
    $email = strtolower(trim($b['email'] ?? ''));
    $pw = $b['password'] ?? '';
    $st = $pdo->prepare('SELECT * FROM users WHERE email = ?'); $st->execute([$email]);
    $u = $st->fetch(PDO::FETCH_ASSOC);
    if (!$u || !is_string($pw) || !password_verify($pw, $u['hash'])) {
        fail(401, 'E-mail ou senha incorretos. Confira e tente de novo.');
    }
    $token = bin2hex(random_bytes(32));
    $pdo->prepare('INSERT INTO sessions (token, email, created_at) VALUES (?,?,?)')->execute([$token, $email, time()]);
    $st = $pdo->prepare('SELECT * FROM progress WHERE email = ?'); $st->execute([$email]);
    echo json_encode(['token' => $token, 'user' => public_user($u), 'progress' => clean_progress($st->fetch(PDO::FETCH_ASSOC))]);
    exit;
}

$email = auth_email();
if (!$email) fail(401, 'Faça login para continuar.');

if ($method === 'POST' && $route === 'logout') {
    $h = $_SERVER['HTTP_AUTHORIZATION'] ?? '';
    preg_match('/^Bearer\s+(\S+)$/', $h, $m);
    if (!empty($m[1])) $pdo->prepare('DELETE FROM sessions WHERE token = ?')->execute([$m[1]]);
    echo json_encode(['ok' => true]); exit;
}
if ($method === 'GET' && $route === 'me') {
    $st = $pdo->prepare('SELECT * FROM users WHERE email = ?'); $st->execute([$email]);
    $u = $st->fetch(PDO::FETCH_ASSOC);
    $st = $pdo->prepare('SELECT * FROM progress WHERE email = ?'); $st->execute([$email]);
    echo json_encode(['user' => public_user($u), 'progress' => clean_progress($st->fetch(PDO::FETCH_ASSOC))]);
    exit;
}
if ($method === 'POST' && $route === 'progress') {
    $b = body();
    $p = clean_progress($b['progress'] ?? $b);
    $now = gmdate('c');
    $extraJson = json_encode(['stars' => $p['stars'], 'answered' => $p['answered'],
        'voicePersona' => $p['voicePersona'], 'bestCombo' => $p['bestCombo'],
        'talkDone' => $p['talkDone'], 'onboarding' => $p['onboarding']]);
    $pdo->prepare('UPDATE progress SET xp=?, coins=?, level=?, language=?, minutes=?, quiz_done=?, lesson_done=?, swear=?, luna_pt=?, extra=?, updated_at=? WHERE email=?')
        ->execute([$p['xp'], $p['coins'], $p['level'], $p['language'], $p['minutes'],
            $p['quizDone'] ? 1 : 0, $p['lessonDone'] ? 1 : 0, $p['swear'] ? 1 : 0, $p['lunaPT'] ? 1 : 0, $extraJson, $now, $email]);
    echo json_encode(['progress' => $p]); exit;
}
fail(404, 'Rota não encontrada.');
