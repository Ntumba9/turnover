<?php

declare(strict_types=1);

/**
 * One room's record: who changed what, newest first, with a way back to the board.
 * Works for a room that has been removed, because that is when the question gets asked.
 */

require __DIR__ . '/src/api.php';
require __DIR__ . '/src/render.php';
require __DIR__ . '/src/config.php';

$config = board_config();
$zone = new DateTimeZone((string) $config['timezone']);
$now = new DateTimeImmutable('now', $zone);
$id = (string) ($_GET['id'] ?? '');
$before = isset($_GET['before']) ? (int) $_GET['before'] : null;
$only = ($_GET['only'] ?? '') === 'decisions' ? 'decisions' : 'all';
$query = [];
if ($before) {
    $query['before'] = (string) $before;
}
if ($only === 'decisions') {
    $query['fields'] = 'status,record';
}
$suffix = $query === [] ? '' : '?' . http_build_query($query);

if (!preg_match('/^[0-9a-f-]{36}$/i', $id)) {
    http_response_code(400);
    header('content-type: text/html; charset=utf-8');
    echo board_page(null, $config, $zone, null, 'That is not a room id.');
    exit;
}

$error = null;
$history = null;
$room = null;
$item = null;
try {
    $found = board_get(rtrim((string) $config['api'], '/') . '/items/' . $id, (float) $config['timeout']);
    $item = is_array($found['item'] ?? null) ? $found['item'] : null;
    $room = is_array($item) ? (string) ($item['room'] ?? '') : null;
} catch (BoardUnreachable) {
    // A removed room has no entry in the item list; its name comes from the removal row.
}
try {
    $answer = board_get(rtrim((string) $config['api'], '/') . '/items/' . $id . '/history' . $suffix, (float) $config['timeout']);
    $history = is_array($answer['history'] ?? null) ? $answer['history'] : [];
    $hasMore = (bool) ($answer['hasMore'] ?? false);
} catch (BoardUnreachable $caught) {
    $error = $caught->getMessage();
}

header('content-type: text/html; charset=utf-8');
header('cache-control: no-store');
echo board_history_page($id, $history, $hasMore ?? false, $error, $config, $zone, $now, $room, $only, $item);
