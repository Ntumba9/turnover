<?php

declare(strict_types=1);

/**
 * The back office board. One entry file, no framework, no build step: drop this
 * directory on any host with PHP 8 and point it at the API.
 */

require __DIR__ . '/src/api.php';
require __DIR__ . '/src/render.php';

require __DIR__ . '/src/config.php';

$config = board_config();

$zone = new DateTimeZone((string) $config['timezone']);
$now = new DateTimeImmutable('now', $zone);

// One day at a time. Anything that is not a date is the day the board is on.
$asked = isset($_GET['day']) ? (string) $_GET['day'] : '';
$day = preg_match('/^\d{4}-\d{2}-\d{2}$/', $asked) === 1 ? $asked : $now->format('Y-m-d');
$cacheFile = __DIR__ . '/cache/board.json';

try {
    $state = board_fetch((string) $config['api'], (float) $config['timeout']);
    $state['fetched_at'] = $now->format(DATE_ATOM);
    board_cache_write($cacheFile, $state);
    http_response_code(200);
    $html = board_page($state, $config, $zone, null, null, $day);
} catch (BoardUnreachable $error) {
    $cached = board_cache_read($cacheFile);
    if ($cached !== null) {
        // The last board that was true, said to be old rather than passed off as current.
        http_response_code(200);
        $html = board_page($cached, $config, $zone, (string) ($cached['fetched_at'] ?? ''), $error->getMessage(), $day);
    } else {
        http_response_code(503);
        $html = board_page(null, $config, $zone, null, $error->getMessage(), $day);
    }
}

header('content-type: text/html; charset=utf-8');
header('cache-control: no-store');
echo $html;
