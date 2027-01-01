<?php

declare(strict_types=1);

/**
 * One picture from the board, fetched through the API and kept on disk.
 *
 * The board is read on a screen across the room; a picture of the broken thing is
 * the one part of a maintenance ticket a note cannot carry. It goes through this
 * file rather than straight at the API so the screen needs no key of its own and
 * a wall board does not pull the same photo every sixty seconds.
 */

require __DIR__ . '/src/api.php';

require __DIR__ . '/src/config.php';

$config = board_config();

$id = board_photo_id(isset($_GET['id']) ? (string) $_GET['id'] : '');
if ($id === null) {
    http_response_code(404);
    header('content-type: text/plain; charset=utf-8');
    echo 'No such picture.';
    exit;
}

$directory = board_photo_cache_dir(__DIR__);
$bytes = $directory === '' ? '' : $directory . '/' . $id;
$type = $bytes === '' ? '' : $bytes . '.type';

if ($bytes !== '' && is_file($bytes) && is_file($type)) {
    $mime = trim((string) file_get_contents($type));
    if ($mime === 'image/jpeg' || $mime === 'image/png') {
        header('content-type: ' . $mime);
        header('cache-control: private, max-age=86400');
        readfile($bytes);
        exit;
    }
}

try {
    $photo = board_photo_fetch((string) $config['api'], $id, (float) $config['timeout']);
} catch (BoardUnreachable $error) {
    http_response_code(503);
    header('content-type: text/plain; charset=utf-8');
    echo 'The server is not answering, so this picture cannot be shown.';
    exit;
}

if ($bytes !== '') {
    // Written whole or not at all, so a half picture never sits in the cache.
    $temporary = $bytes . '.' . bin2hex(random_bytes(4));
    if (@file_put_contents($temporary, $photo['bytes']) !== false && @rename($temporary, $bytes)) {
        @file_put_contents($type, $photo['mime']);
        board_photo_cache_trim($directory);
    } else {
        @unlink($temporary);
    }
}

header('content-type: ' . $photo['mime']);
header('cache-control: private, max-age=86400');
echo $photo['bytes'];
