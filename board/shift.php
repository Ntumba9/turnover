<?php

declare(strict_types=1);

/**
 * The whole property for a window of time: what changed this shift, newest first.
 * The manager's question is rarely about one room, so this page answers the shift.
 */

require __DIR__ . '/src/api.php';
require __DIR__ . '/src/render.php';
require __DIR__ . '/src/config.php';

$config = board_config();
$zone = new DateTimeZone((string) $config['timezone']);
$now = new DateTimeImmutable('now', $zone);
$only = ($_GET['only'] ?? '') === 'decisions' ? 'decisions' : 'all';
$hours = max(1, min(48, (int) ($_GET['hours'] ?? 12)));

$to = $now;
if (isset($_GET['to']) && $_GET['to'] !== '') {
    try {
        $asked = new DateTimeImmutable((string) $_GET['to'], $zone);
        // A window that starts in the future has nothing to show, so it is not offered.
        $to = $asked > $now ? $now : $asked;
    } catch (Exception) {
        $to = $now;
    }
}
$from = $to->sub(new DateInterval('PT' . $hours . 'H'));
$query = '?from=' . rawurlencode($from->format(DATE_ATOM)) . '&to=' . rawurlencode($to->format(DATE_ATOM));
if ($only === 'decisions') {
    $query .= '&fields=status,record';
}

$error = null;
$shift = null;
try {
    $shift = board_get(rtrim((string) $config['api'], '/') . '/shift' . $query, (float) $config['timeout']);
} catch (BoardUnreachable $caught) {
    $error = $caught->getMessage();
}

header('content-type: text/html; charset=utf-8');
header('cache-control: no-store');
echo board_shift_page($shift, $error, $config, $zone, $now, $only, $hours, $to);
