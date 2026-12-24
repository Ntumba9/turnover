<?php

declare(strict_types=1);

/** The API did not answer, so the board has nothing new to show. */
final class BoardUnreachable extends RuntimeException
{
}

/**
 * One GET, decoded. Anything other than a 200 with JSON is a reason to say the
 * server is not answering, not a reason to show half a board.
 */
function board_get(string $url, float $timeout): array
{
    $handle = curl_init($url);
    if ($handle === false) {
        throw new BoardUnreachable('could not start the request');
    }
    curl_setopt_array($handle, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT_MS => (int) round($timeout * 1000),
        CURLOPT_CONNECTTIMEOUT_MS => (int) round(min($timeout, 3.0) * 1000),
        CURLOPT_FOLLOWLOCATION => true,
        CURLOPT_MAXREDIRS => 3,
        CURLOPT_HTTPHEADER => ['accept: application/json'],
    ]);
    $body = curl_exec($handle);
    $status = (int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE);
    $error = curl_error($handle);
    curl_close($handle);

    if ($body === false || $body === '') {
        throw new BoardUnreachable($error !== '' ? $error : 'no answer from the server');
    }
    if ($status !== 200) {
        throw new BoardUnreachable("the server answered {$status}");
    }
    $decoded = json_decode((string) $body, true);
    if (!is_array($decoded)) {
        throw new BoardUnreachable('the server did not answer with JSON');
    }

    return $decoded;
}

/**
 * The two reads the board needs. Both have to answer, or the board is stale:
 * a room list without its conflicts would hide the thing the front desk is
 * meant to see.
 */
function board_fetch(string $base, float $timeout = 5.0): array
{
    $base = rtrim($base, '/');
    $items = board_get($base . '/items', $timeout);
    $conflicts = board_get($base . '/conflicts', $timeout);
    if (!isset($items['items']) || !is_array($items['items'])) {
        throw new BoardUnreachable('/items did not return a list');
    }
    if (!isset($conflicts['conflicts']) || !is_array($conflicts['conflicts'])) {
        throw new BoardUnreachable('/conflicts did not return a list');
    }

    return ['items' => $items['items'], 'conflicts' => $conflicts['conflicts']];
}

/** The last good board, so a screen on a wall is not blank while the server is down. */
function board_cache_write(string $file, array $state): void
{
    $directory = dirname($file);
    if (!is_dir($directory) && !@mkdir($directory, 0775, true) && !is_dir($directory)) {
        return;
    }
    $temporary = $file . '.' . bin2hex(random_bytes(4));
    $encoded = json_encode($state, JSON_UNESCAPED_SLASHES);
    if ($encoded === false) {
        return;
    }
    if (@file_put_contents($temporary, $encoded) === false) {
        return;
    }
    @rename($temporary, $file);
}

function board_cache_read(string $file): ?array
{
    if (!is_file($file)) {
        return null;
    }
    $raw = @file_get_contents($file);
    if ($raw === false) {
        return null;
    }
    $decoded = json_decode($raw, true);

    return is_array($decoded) && isset($decoded['items']) ? $decoded : null;
}
