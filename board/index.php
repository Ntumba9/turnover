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
$token = board_token(__DIR__ . '/cache');

// Settling a decision is the one thing this page does that changes anything. It
// answers with a redirect, so a refresh of the page it lands on does not settle
// the same decision twice.
if (($_SERVER['REQUEST_METHOD'] ?? 'GET') === 'POST') {
    $posted = isset($_POST['day']) ? (string) $_POST['day'] : '';
    $day = preg_match('/^\d{4}-\d{2}-\d{2}$/', $posted) === 1 ? $posted : $day;
    $said = 'stale';
    $given = isset($_POST['token']) ? (string) $_POST['token'] : '';
    if ($token !== '' && hash_equals($token, $given)) {
        if ((string) ($_POST['action'] ?? '') === 'add-room') {
            $room = trim((string) ($_POST['room'] ?? ''));
            $said = $room === '' ? 'empty-name' : board_create_room(
                (string) $config['api'],
                (float) $config['timeout'],
                $room,
                $day,
                (string) ($config['desk'] ?? 'Front desk'),
                'board',
            );
            header('location: index.php?' . http_build_query(['day' => $day, 'said' => $said]), true, 303);
            exit;
        }
        if ((string) ($_POST['action'] ?? '') === 'restore-room') {
            $said = board_restore_room(
                (string) $config['api'],
                (float) $config['timeout'],
                (string) ($_POST['item'] ?? ''),
                (string) ($config['desk'] ?? 'Front desk'),
                'board',
            );
            header('location: index.php?' . http_build_query(['day' => $day, 'said' => $said]), true, 303);
            exit;
        }
        $said = board_resolve(
            (string) $config['api'],
            (float) $config['timeout'],
            (string) ($_POST['conflict'] ?? ''),
            (string) ($_POST['resolution'] ?? ''),
            (string) ($config['desk'] ?? 'Front desk'),
            'board',
        );
    }
    header('location: index.php?' . http_build_query(['day' => $day, 'said' => $said]), true, 303);
    exit;
}

// A code from the redirect above, said in words this page owns.
$said = isset($_GET['said']) ? board_flash((string) $_GET['said']) : '';

try {
    // The day on screen, plus the day before it for what was left unfinished, and the
    // day after so stepping forward once does not wait on another read.
    $window = [
        (new DateTimeImmutable($day))->sub(new DateInterval('P1D'))->format('Y-m-d'),
        (new DateTimeImmutable($day))->add(new DateInterval('P1D'))->format('Y-m-d'),
    ];
    $state = board_fetch((string) $config['api'], (float) $config['timeout'], $window[0], $window[1]);
    $state['fetched_at'] = $now->format(DATE_ATOM);
    board_cache_write($cacheFile, $state);
    http_response_code(200);
    $html = board_page($state, $config, $zone, null, null, $day, $said, $token);
} catch (BoardUnreachable $error) {
    $cached = board_cache_read($cacheFile);
    if ($cached !== null) {
        // The last board that was true, said to be old rather than passed off as current.
        http_response_code(200);
        $html = board_page($cached, $config, $zone, (string) ($cached['fetched_at'] ?? ''), $error->getMessage(), $day, $said, $token);
    } else {
        http_response_code(503);
        $html = board_page(null, $config, $zone, null, $error->getMessage(), $day, $said, $token);
    }
}

header('content-type: text/html; charset=utf-8');
header('cache-control: no-store');
echo $html;
