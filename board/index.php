<?php

declare(strict_types=1);

/**
 * The back office board. One entry file, no framework, no build step: drop this
 * directory on any host with PHP 8 and point it at the API.
 */

require __DIR__ . '/src/api.php';
require __DIR__ . '/src/render.php';

$config = [
    'api' => getenv('TURNOVER_API') ?: 'https://turnover-alpha.vercel.app',
    'title' => '',
    'refresh' => 60,
    'timeout' => 5.0,
    'timezone' => 'Africa/Johannesburg',
];
$configFile = __DIR__ . '/config.php';
if (is_file($configFile)) {
    $loaded = require $configFile;
    if (is_array($loaded)) {
        $config = array_merge($config, $loaded);
    }
}

$zone = new DateTimeZone((string) $config['timezone']);
$now = new DateTimeImmutable('now', $zone);
$cacheFile = __DIR__ . '/cache/board.json';

try {
    $state = board_fetch((string) $config['api'], (float) $config['timeout']);
    $state['fetched_at'] = $now->format(DATE_ATOM);
    board_cache_write($cacheFile, $state);
    http_response_code(200);
    $html = board_page($state, $config, $zone, null, null);
} catch (BoardUnreachable $error) {
    $cached = board_cache_read($cacheFile);
    if ($cached !== null) {
        // The last board that was true, said to be old rather than passed off as current.
        http_response_code(200);
        $html = board_page($cached, $config, $zone, (string) ($cached['fetched_at'] ?? ''), $error->getMessage());
    } else {
        http_response_code(503);
        $html = board_page(null, $config, $zone, null, $error->getMessage());
    }
}

header('content-type: text/html; charset=utf-8');
header('cache-control: no-store');
echo $html;
