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
 * Several reads at once. The board needs the room list and the decisions, and it
 * needs both before it can draw anything: asking for them one after the other
 * doubles the wait when the server is slow, which on a wall screen is a board that
 * updates seconds late every minute. curl_multi asks for all of them together, so
 * the wait is the slowest answer rather than the sum.
 *
 * @param list<string> $urls
 * @return list<array> the decoded bodies, in the order the urls were given
 */
function board_get_many(array $urls, float $timeout): array
{
    if ($urls === []) {
        return [];
    }
    $multi = curl_multi_init();
    $handles = [];
    foreach ($urls as $index => $url) {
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
        curl_multi_add_handle($multi, $handle);
        $handles[$index] = $handle;
    }
    do {
        $state = curl_multi_exec($multi, $running);
        if ($running > 0) {
            // Wait for something to happen rather than spinning on exec.
            curl_multi_select($multi, 1.0);
        }
    } while ($running > 0 && $state === CURLM_OK);

    $bodies = [];
    foreach ($handles as $index => $handle) {
        $body = curl_multi_getcontent($handle);
        $status = (int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE);
        $error = curl_error($handle);
        curl_multi_remove_handle($multi, $handle);
        curl_close($handle);
        if ($body === false || $body === '') {
            curl_multi_close($multi);
            throw new BoardUnreachable($error !== '' ? $error : 'no answer from the server');
        }
        if ($status !== 200) {
            curl_multi_close($multi);
            throw new BoardUnreachable("the server answered {$status}");
        }
        $decoded = json_decode((string) $body, true);
        if (!is_array($decoded)) {
            curl_multi_close($multi);
            throw new BoardUnreachable('the server did not answer with JSON');
        }
        $bodies[$index] = $decoded;
    }
    curl_multi_close($multi);

    return $bodies;
}

/**
 * The room list, for a window of days. A board that asks for every room the lodge
 * has ever had asks the database for all of them every minute; it shows three days
 * at most, so it asks for three.
 */
function board_items_url(string $base, ?string $from = null, ?string $to = null): string
{
    $url = rtrim($base, '/') . '/items';
    $query = [];
    if ($from !== null && $from !== '') {
        $query[] = 'from=' . rawurlencode($from);
    }
    if ($to !== null && $to !== '') {
        $query[] = 'to=' . rawurlencode($to);
    }

    return $query === [] ? $url : $url . '?' . implode('&', $query);
}

/** The rooms removed from the days on screen, so the desk has the same way back a phone has. */
function board_removed_url(string $base, ?string $from = null, ?string $to = null): string
{
    $url = rtrim($base, '/') . '/removed';
    $query = [];
    if ($from !== null && $from !== '') {
        $query[] = 'from=' . rawurlencode($from);
    }
    if ($to !== null && $to !== '') {
        $query[] = 'to=' . rawurlencode($to);
    }

    return $query === [] ? $url : $url . '?' . implode('&', $query);
}

/**
 * The two reads the board needs. Both have to answer, or the board is stale:
 * a room list without its conflicts would hide the thing the front desk is
 * meant to see.
 */
function board_fetch(string $base, float $timeout = 5.0, ?string $from = null, ?string $to = null): array
{
    $base = rtrim($base, '/');
    [$items, $conflicts, $removed] = board_get_many(
        [board_items_url($base, $from, $to), $base . '/conflicts', board_removed_url($base, $from, $to)],
        $timeout,
    );
    if (!isset($items['items']) || !is_array($items['items'])) {
        throw new BoardUnreachable('/items did not return a list');
    }
    if (!isset($conflicts['conflicts']) || !is_array($conflicts['conflicts'])) {
        throw new BoardUnreachable('/conflicts did not return a list');
    }
    if (!isset($removed['removed']) || !is_array($removed['removed'])) {
        throw new BoardUnreachable('/removed did not return a list');
    }

    return ['items' => $items['items'], 'conflicts' => $conflicts['conflicts'], 'removed' => $removed['removed']];
}

/** A uuid or nothing. A photo id comes from the address bar, so it never reaches the API as anything else. */
function board_photo_id(string $raw): ?string
{
    $id = strtolower(trim($raw));
    $pattern = '/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/';

    return preg_match($pattern, $id) === 1 ? $id : null;
}

/**
 * One photo's bytes, straight from the API. A picture is the one thing the board
 * has to fetch that is not JSON, so it gets its own read rather than a decode.
 *
 * @return array{mime: string, bytes: string}
 */
function board_photo_fetch(string $base, string $id, float $timeout = 5.0): array
{
    $handle = curl_init(rtrim($base, '/') . '/photos/' . $id);
    if ($handle === false) {
        throw new BoardUnreachable('could not start the request');
    }
    curl_setopt_array($handle, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT_MS => (int) round($timeout * 1000),
        CURLOPT_CONNECTTIMEOUT_MS => (int) round(min($timeout, 3.0) * 1000),
        CURLOPT_FOLLOWLOCATION => true,
        CURLOPT_MAXREDIRS => 3,
        CURLOPT_HTTPHEADER => ['accept: image/jpeg, image/png'],
    ]);
    $body = curl_exec($handle);
    $status = (int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE);
    $type = (string) curl_getinfo($handle, CURLINFO_CONTENT_TYPE);
    $error = curl_error($handle);
    curl_close($handle);

    if ($body === false || $body === '') {
        throw new BoardUnreachable($error !== '' ? $error : 'no answer from the server');
    }
    if ($status !== 200) {
        throw new BoardUnreachable("the server answered {$status}");
    }
    $mime = strtolower(trim(explode(';', $type)[0]));
    if ($mime !== 'image/jpeg' && $mime !== 'image/png') {
        throw new BoardUnreachable('the server did not answer with a picture');
    }

    return ['mime' => $mime, 'bytes' => (string) $body];
}

/** A photo kept on disk, so a board left on a wall is not fetching the same picture every minute. */
function board_photo_cache_dir(string $root): string
{
    $directory = rtrim($root, '/') . '/cache/photos';
    if (!is_dir($directory) && !@mkdir($directory, 0775, true) && !is_dir($directory)) {
        return '';
    }

    return $directory;
}

/**
 * Keeps the photo cache from filling the disk a board is sitting on. A lodge takes
 * a picture a day at most, but the directory is on whatever box runs the board, and
 * nothing else was ever going to empty it.
 */
function board_photo_cache_trim(string $directory, int $keep = 200): int
{
    if ($directory === '' || !is_dir($directory) || $keep < 0) {
        return 0;
    }
    $files = [];
    foreach (scandir($directory) ?: [] as $name) {
        if ($name === '.' || $name === '..' || str_ends_with($name, '.type')) {
            continue;
        }
        $path = $directory . '/' . $name;
        if (!is_file($path)) {
            continue;
        }
        $files[] = ['path' => $path, 'at' => (int) filemtime($path)];
    }
    if (count($files) <= $keep) {
        return 0;
    }
    // Oldest first, so what goes is what nobody has looked at for longest.
    usort($files, static fn (array $left, array $right): int => $left['at'] <=> $right['at']);
    $removed = 0;
    foreach (array_slice($files, 0, count($files) - $keep) as $file) {
        if (@unlink($file['path'])) {
            @unlink($file['path'] . '.type');
            $removed++;
        }
    }

    return $removed;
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

/**
 * The board's one write. The front desk can settle a decision without walking to a
 * phone, because the decision is on the wall in front of them and the person who
 * made it may have gone home.
 *
 * The answer is a short code rather than a sentence: the page it lands on says the
 * sentence, and a code cannot be talked into saying something else.
 */
function board_resolve(
    string $base,
    float $timeout,
    string $conflictId,
    string $resolution,
    string $actor,
    string $deviceId,
): string {
    if (board_photo_id($conflictId) === null || ($resolution !== 'mine' && $resolution !== 'theirs')) {
        return 'stale';
    }
    $handle = curl_init(rtrim($base, '/') . '/conflicts/' . $conflictId . '/resolve');
    if ($handle === false) {
        return 'down';
    }
    $payload = json_encode(['resolution' => $resolution, 'actor' => $actor, 'deviceId' => $deviceId]);
    curl_setopt_array($handle, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_POST => true,
        CURLOPT_POSTFIELDS => $payload === false ? '{}' : $payload,
        CURLOPT_TIMEOUT_MS => (int) round($timeout * 1000),
        CURLOPT_CONNECTTIMEOUT_MS => (int) round(min($timeout, 3.0) * 1000),
        CURLOPT_HTTPHEADER => ['content-type: application/json', 'accept: application/json'],
    ]);
    $body = curl_exec($handle);
    $status = (int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE);
    $error = curl_error($handle);
    curl_close($handle);

    if ($body === false) {
        return 'down';
    }
    if ($status === 200) {
        return $resolution === 'mine' ? 'settled-mine' : 'settled-theirs';
    }
    if ($status === 404) {
        return 'gone';
    }
    if ($status === 409) {
        // Two refusals share the code: the room moved again under the page, or the
        // change is one the rules for that room do not allow. The API's own words
        // are the only thing that tells them apart.
        $said = json_decode((string) $body, true);
        $reason = is_array($said) && isset($said['error']) ? (string) $said['error'] : '';

        return str_contains($reason, 'changed again') ? 'moved' : 'illegal';
    }

    return $error === '' ? 'down' : 'down';
}

/**
 * The value that says a posted form came from a page this board rendered. It is
 * not a login: it stops another site, or a stray refresh of an old tab, from
 * settling a decision nobody at the desk asked to settle.
 */
function board_token(string $cacheDir): string
{
    $directory = rtrim($cacheDir, '/');
    if (!is_dir($directory) && !@mkdir($directory, 0775, true) && !is_dir($directory)) {
        return '';
    }
    $file = $directory . '/token';
    $existing = @file_get_contents($file);
    if (is_string($existing) && preg_match('/^[0-9a-f]{32}$/', $existing) === 1) {
        return $existing;
    }
    $token = bin2hex(random_bytes(16));
    if (@file_put_contents($file, $token) === false) {
        return '';
    }
    @chmod($file, 0640);

    return $token;
}

/**
 * A room the desk knows about but no phone has been told: tomorrow's booking, a
 * unit that has just come back into use. It goes through the same sync route the
 * phones use, so the record says who put it there and every phone picks it up on
 * its next pull.
 *
 * The answer is a code, like the decision route, and for the same reason: the page
 * it lands on says the words.
 */
function board_create_room(
    string $base,
    float $timeout,
    string $room,
    string $day,
    string $actor,
    string $deviceId,
): string {
    $name = trim($room);
    if ($name === '' || mb_strlen($name) > 24 || preg_match('/^\d{4}-\d{2}-\d{2}$/', $day) !== 1) {
        return 'stale';
    }
    $handle = curl_init(rtrim($base, '/') . '/sync');
    if ($handle === false) {
        return 'down';
    }
    $payload = json_encode([
        'deviceId' => $deviceId,
        'actor' => $actor,
        'cursor' => 0,
        'ops' => [[
            'type' => 'create',
            'opId' => board_uuid(),
            'itemId' => board_uuid(),
            'kind' => 'housekeeping',
            'room' => $name,
            'serviceDate' => $day,
            'fields' => ['status' => 'dirty'],
            'clientTs' => gmdate('Y-m-d\TH:i:s.000\Z'),
        ]],
    ]);
    curl_setopt_array($handle, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_POST => true,
        CURLOPT_POSTFIELDS => $payload === false ? '{}' : $payload,
        CURLOPT_TIMEOUT_MS => (int) round($timeout * 1000),
        CURLOPT_CONNECTTIMEOUT_MS => (int) round(min($timeout, 3.0) * 1000),
        CURLOPT_HTTPHEADER => ['content-type: application/json', 'accept: application/json'],
    ]);
    $body = curl_exec($handle);
    $status = (int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE);
    curl_close($handle);

    if ($body === false || $status !== 200) {
        return 'down';
    }
    $answer = json_decode((string) $body, true);
    $result = is_array($answer) && isset($answer['results'][0]) && is_array($answer['results'][0])
        ? $answer['results'][0]
        : [];
    if (($result['status'] ?? '') === 'applied') {
        return 'created';
    }
    $reason = (string) ($result['reason'] ?? '');

    return str_contains($reason, 'already on the list') ? 'duplicate' : 'refused';
}

/**
 * Putting a room back from the desk. The removal kept the row, so this asks for the
 * same room with its notes and its history, through the same sync route the phones
 * use: the record says the desk put it back, and every phone picks it up on its next
 * pull. The desk is where a wrongly removed room is noticed first, and until now the
 * only way back was a phone that happened to still hold the removal.
 */
function board_restore_room(string $base, float $timeout, string $itemId, string $actor, string $deviceId): string
{
    if (board_photo_id($itemId) === null) {
        return 'stale';
    }
    $handle = curl_init(rtrim($base, '/') . '/sync');
    if ($handle === false) {
        return 'down';
    }
    $payload = json_encode([
        'deviceId' => $deviceId,
        'actor' => $actor,
        'cursor' => 0,
        'ops' => [[
            'type' => 'restore',
            'opId' => board_uuid(),
            'itemId' => board_photo_id($itemId),
            'clientTs' => gmdate('Y-m-d\TH:i:s.000\Z'),
        ]],
    ]);
    curl_setopt_array($handle, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_POST => true,
        CURLOPT_POSTFIELDS => $payload === false ? '{}' : $payload,
        CURLOPT_TIMEOUT_MS => (int) round($timeout * 1000),
        CURLOPT_CONNECTTIMEOUT_MS => (int) round(min($timeout, 3.0) * 1000),
        CURLOPT_HTTPHEADER => ['content-type: application/json', 'accept: application/json'],
    ]);
    $body = curl_exec($handle);
    $status = (int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE);
    curl_close($handle);

    if ($body === false || $status !== 200) {
        return 'down';
    }
    $answer = json_decode((string) $body, true);
    $result = is_array($answer) && isset($answer['results'][0]) && is_array($answer['results'][0])
        ? $answer['results'][0]
        : [];
    $outcome = (string) ($result['status'] ?? '');
    if ($outcome === 'restored') {
        return 'restored';
    }
    if ($outcome === 'rejected') {
        return 'refused';
    }

    return 'down';
}

/** A uuid made here, for the two the create route needs. */
function board_uuid(): string
{
    $bytes = random_bytes(16);
    $bytes[6] = chr((ord($bytes[6]) & 0x0f) | 0x40);
    $bytes[8] = chr((ord($bytes[8]) & 0x3f) | 0x80);

    return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($bytes), 4));
}
