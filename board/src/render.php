<?php

declare(strict_types=1);

const BOARD_FIELD_NAMES = [
    'status' => 'status',
    'assignee' => 'assignee',
    'note' => 'note',
    'priority' => 'priority',
    'record' => 'removal',
];

/** Inside each kind the states that need work come first. */
const BOARD_STATE_ORDER = [
    'dirty' => 0,
    'cleaning' => 1,
    'ready' => 2,
    'inspected' => 3,
    'open' => 4,
    'in_progress' => 5,
    'blocked' => 6,
    'done' => 7,
];

const BOARD_STATE_LABELS = [
    'dirty' => 'Dirty',
    'cleaning' => 'Cleaning',
    'ready' => 'Ready',
    'inspected' => 'Inspected',
    'open' => 'Open',
    'in_progress' => 'In progress',
    'blocked' => 'Blocked',
    'done' => 'Done',
];

function e(?string $value): string
{
    return htmlspecialchars($value ?? '', ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
}

function board_field_label(string $field): string
{
    return BOARD_FIELD_NAMES[$field] ?? $field;
}

function board_state_label(string $state): string
{
    return BOARD_STATE_LABELS[$state] ?? $state;
}

/**
 * Which list a row is on. A room number can be on two lists at once (the room is
 * dirty and the air conditioner is broken), and a board that shows "Room 2" twice
 * with nothing to tell them apart reads as a mistake.
 */
function board_kind_label(string $kind): string
{
    if ($kind === 'maintenance') {
        return 'Maintenance';
    }
    if ($kind === 'housekeeping') {
        return 'Housekeeping';
    }

    return ucfirst($kind);
}

function board_clock(string $iso, DateTimeZone $zone): string
{
    try {
        return (new DateTimeImmutable($iso))->setTimezone($zone)->format('H:i');
    } catch (Exception) {
        return '';
    }
}

/**
 * A time placed in the day, because a shift that ended two days ago should say so
 * rather than show a clock time that reads as today.
 */
function board_moment(DateTimeImmutable $at, DateTimeZone $zone, DateTimeImmutable $now): string
{
    $at = $at->setTimezone($zone);
    $today = $now->setTimezone($zone)->format('Y-m-d');
    $yesterday = $now->setTimezone($zone)->sub(new DateInterval('P1D'))->format('Y-m-d');
    $day = $at->format('Y-m-d');
    if ($day === $today) {
        return 'today at ' . $at->format('H:i');
    }
    if ($day === $yesterday) {
        return 'yesterday at ' . $at->format('H:i');
    }

    return $at->format('j F') . ' at ' . $at->format('H:i');
}

/** Names as a person says them: one, one and two, one, two and three. */
function board_list(array $names): string
{
    $names = array_values($names);
    $count = count($names);
    if ($count === 0) {
        return '';
    }
    if ($count === 1) {
        return $names[0];
    }
    $last = array_pop($names);

    return implode(', ', $names) . ' and ' . $last;
}

/**
 * The rooms the day before ended without finishing: still dirty, still being
 * cleaned, or a ticket nobody closed. A day's list is its own, so a room nobody
 * got to does not follow itself forward; somebody has to see it and decide.
 *
 * @return list<array{room: string, state: string}>
 */
function board_left_over(array $items, string $day): array
{
    $unfinished = ['dirty', 'cleaning', 'open', 'in_progress', 'blocked'];
    $left = [];
    foreach ($items as $item) {
        if (!is_array($item) || (string) ($item['serviceDate'] ?? '') !== $day) {
            continue;
        }
        $fields = is_array($item['fields'] ?? null) ? $item['fields'] : [];
        $state = (string) ($fields['status']['value'] ?? '');
        if (!in_array($state, $unfinished, true)) {
            continue;
        }
        $left[] = ['room' => (string) ($item['room'] ?? 'Room'), 'state' => $state];
    }
    usort($left, static fn (array $a, array $b): int => strnatcmp($a['room'], $b['room']));

    return $left;
}

/**
 * A picture as a thumbnail that opens full size, or nothing when the value is not
 * a photo id. The id comes from the API and ends up in a URL, so it is checked here
 * rather than trusted.
 */
function board_photo_thumb(mixed $value, string $alt): string
{
    $id = is_string($value) ? board_photo_id($value) : null;
    if ($id === null) {
        return '';
    }
    $href = 'photo.php?id=' . e($id);

    return '<a class="shot" href="' . $href . '" target="_blank" rel="noopener">'
        . '<img src="' . $href . '" alt="' . e($alt) . '" width="56" height="56" loading="lazy">'
        . '</a>';
}

/**
 * How long a room has been in this state, in the words someone reading a board on
 * the wall would use. A clock time makes the reader subtract; "4h ago" does not.
 */
function board_age(string $iso, DateTimeZone $zone, DateTimeImmutable $now): string
{
    try {
        $at = (new DateTimeImmutable($iso))->setTimezone($zone);
    } catch (Exception) {
        return '';
    }
    $seconds = $now->setTimezone($zone)->getTimestamp() - $at->getTimestamp();
    if ($seconds < 60) {
        return 'just now';
    }
    $minutes = intdiv($seconds, 60);
    if ($minutes < 60) {
        return $minutes . 'm ago';
    }
    $hours = intdiv($minutes, 60);
    if ($hours < 24) {
        return $hours . 'h ago';
    }

    return intdiv($hours, 24) . 'd ago';
}

function board_value(mixed $value): string
{
    if ($value === null) {
        return 'nothing';
    }
    if (is_bool($value)) {
        return $value ? 'yes' : 'no';
    }
    if (is_array($value)) {
        return 'a list';
    }
    $text = (string) $value;

    return $text === '' ? 'nothing' : $text;
}

/**
 * What one conflict says, in the words a person at the desk would use. A field
 * conflict names the field and both values; a removal names what moved after the
 * phone last looked, because there is no field value to compare.
 */
function board_conflict_line(array $conflict, array $rooms, DateTimeZone $zone, DateTimeImmutable $now, ?string $day = null): string
{
    $room = $rooms[$conflict['itemId'] ?? ''] ?? null;
    $name = is_array($room) ? (string) ($room['room'] ?? 'A room') : trim((string) ($conflict['room'] ?? ''));
    if ($name === '') {
        $name = 'A room';
    }
    // A decision on a room of another day says which day, because a room number
    // alone would read as one of today's.
    $theirDay = is_array($room) ? (string) ($room['serviceDate'] ?? '') : (string) ($conflict['serviceDate'] ?? '');
    if ($day !== null && $theirDay !== '' && $theirDay !== $day) {
        $name .= ' (' . board_day_label($theirDay) . ')';
    }
    $actor = (string) ($conflict['actor'] ?? 'somebody');
    $at = (string) ($conflict['createdAt'] ?? '');
    $since = board_clock($at, $zone);
    // How long somebody has been waiting for a decision, not only when it started.
    $age = board_age($at, $zone, $now);
    $waiting = $age === '' ? $since : $since . ', ' . $age;
    $field = (string) ($conflict['field'] ?? '');

    if ($field === 'record') {
        $changed = [];
        $theirs = $conflict['theirs'] ?? [];
        if (is_array($theirs) && isset($theirs['changed']) && is_array($theirs['changed'])) {
            foreach ($theirs['changed'] as $entry) {
                if (is_array($entry) && isset($entry['field'], $entry['actor'])) {
                    $changed[] = board_field_label((string) $entry['field']) . ' by ' . (string) $entry['actor'];
                }
            }
        }
        $what = $changed === [] ? 'the room changed after that phone last synced' : implode(', ', $changed);

        return sprintf('%s was removed by %s, but %s. Waiting since %s.', $name, $actor, $what, $waiting);
    }

    return sprintf(
        '%s, %s: %s wrote "%s" and the server holds "%s". Waiting since %s.',
        $name,
        board_field_label($field),
        $actor,
        board_value($conflict['mine'] ?? null),
        board_value($conflict['theirs'] ?? null),
        $waiting,
    );
}

/**
 * The two buttons a decision gets, in the words of what they would do rather than
 * "mine" and "theirs", which mean nothing to the person reading the wall.
 *
 * @return array<string, string>
 */
function board_choices(array $conflict): array
{
    if ((string) ($conflict['field'] ?? '') === 'record') {
        return ['mine' => 'Let the room go', 'theirs' => 'Keep the room'];
    }
    // The sentence above the buttons already quotes both values in full. Repeating
    // them here, cut off to fit, read worse than naming whose version each is.
    $actor = trim((string) ($conflict['actor'] ?? ''));

    return [
        'mine' => $actor === '' ? 'Use what the phone wrote' : 'Use what ' . $actor . ' wrote',
        'theirs' => 'Keep what the room already says',
    ];
}

/**
 * Rooms by state, worst first, each group sorted by room name.
 *
 * @return array{0: list<array{state: string, rooms: list<array>}>, 1: array<string, int>}
 */
function board_group_rooms(array $items): array
{
    $groups = [];
    $counts = ['dirty' => 0, 'cleaning' => 0, 'ready' => 0, 'inspected' => 0, 'total' => 0];
    foreach ($items as $item) {
        if (!is_array($item)) {
            continue;
        }
        $fields = is_array($item['fields'] ?? null) ? $item['fields'] : [];
        $state = (string) ($fields['status']['value'] ?? '');
        $groups[$state][] = [
            'id' => (string) ($item['id'] ?? ''),
            'room' => (string) ($item['room'] ?? 'Room'),
            'kind' => (string) ($item['kind'] ?? 'housekeeping'),
            'state' => $state,
            'assignee' => (string) ($fields['assignee']['value'] ?? ''),
            'note' => (string) ($fields['note']['value'] ?? ''),
            'photo' => (string) ($fields['photo']['value'] ?? ''),
            'priority' => (string) ($fields['priority']['value'] ?? ''),
            'actor' => (string) ($fields['status']['actor'] ?? ''),
            'at' => (string) ($fields['status']['updatedAt'] ?? ''),
        ];
        $counts['total']++;
        if (isset($counts[$state])) {
            $counts[$state]++;
        }
    }

    // A room number that is on two lists needs saying so on both rows. Counted
    // across the whole board first, because the two rows sit in different groups.
    $seen = [];
    foreach ($groups as $rooms) {
        foreach ($rooms as $room) {
            $key = strtolower(trim($room['room']));
            $seen[$key] = ($seen[$key] ?? 0) + 1;
        }
    }

    foreach ($groups as $state => $rooms) {
        usort($rooms, static fn (array $left, array $right): int => strnatcmp($left['room'], $right['room']));
        foreach ($rooms as $index => $room) {
            $key = strtolower(trim($room['room']));
            $rooms[$index]['shared'] = ($seen[$key] ?? 0) > 1;
        }
        $groups[$state] = $rooms;
    }
    uksort(
        $groups,
        static fn (string $left, string $right): int => (BOARD_STATE_ORDER[$left] ?? 99) <=> (BOARD_STATE_ORDER[$right] ?? 99),
    );

    $result = [];
    foreach ($groups as $state => $rooms) {
        $result[] = ['state' => (string) $state, 'rooms' => $rooms];
    }

    return [$result, $counts];
}

function board_summary(array $counts, int $conflicts, int $removed = 0): string
{
    // A day nobody has put anything on is not a board of nought rooms: it is a
    // day the property has not started yet, and the line should say so. A day whose
    // rooms were all taken off the list is a different thing, and saying it has no
    // rooms yet reads as a board that has lost them.
    if ($counts['total'] === 0) {
        if ($removed > 0) {
            return $removed === 1
                ? '1 room has been removed from this day. The way back is under the list.'
                : $removed . ' rooms have been removed from this day. The way back is under the list.';
        }

        return 'No rooms on this day yet.';
    }

    $parts = [sprintf('%d %s', $counts['total'], $counts['total'] === 1 ? 'room' : 'rooms')];
    if ($counts['dirty'] > 0) {
        $parts[] = sprintf('%d dirty', $counts['dirty']);
    }
    if ($counts['cleaning'] > 0) {
        $parts[] = sprintf('%d being cleaned', $counts['cleaning']);
    }
    if ($conflicts > 0) {
        $parts[] = sprintf('%d %s a decision', $conflicts, $conflicts === 1 ? 'needs' : 'need');
    }

    return implode('. ', $parts) . '.';
}

/**
 * What the board says after somebody at the desk settled a decision, or tried to.
 * The page carries a code rather than the words, so the only sentences a visitor
 * can put on the board are the ones below.
 */
function board_flash(string $code): string
{
    return match ($code) {
        'settled-mine' => 'Settled. The room now says what the phone wrote.',
        'settled-theirs' => 'Settled. The room keeps what the server already had.',
        'gone' => 'That decision was already settled, so nothing changed.',
        'moved' => 'The room changed again while this page was open, so nothing was settled. This page has the newer version.',
        'illegal' => 'The rules for this room do not allow that change, so nothing was settled.',
        'down' => 'The server did not answer, so nothing was settled.',
        'stale' => 'This page was out of date, so nothing was settled. Try again from the board.',
        'created' => 'Room added. It is on the phones at their next sync.',
        'duplicate' => 'That room is already on the list for this day.',
        'refused' => 'The server would not take that room. Give it a name it can hold.',
        'empty-name' => 'A room needs a name.',
        'restored' => 'Room put back. It is on the phones at their next sync.',
        'restore-refused' => 'The server would not put that room back, so nothing changed.',
        default => '',
    };
}

/**
 * The whole page. Pure: the same state and config give the same HTML, which is
 * what the tests hold it to.
 */
function board_page(
    ?array $state,
    array $config,
    DateTimeZone $zone,
    ?string $staleAt,
    ?string $error,
    ?string $day = null,
    ?string $said = null,
    string $token = '',
): string {
    $title = (string) ($config['title'] ?? '');
    $refresh = (int) ($config['refresh'] ?? 60);
    $rooms = [];
    $conflicts = [];
    $removed = [];
    $updated = '';

    $now = new DateTimeImmutable('now', $zone);
    $today = $now->format('Y-m-d');
    $tomorrow = (new DateTimeImmutable('now', $zone))->add(new DateInterval('P1D'))->format('Y-m-d');
    $day = $day === null || $day === '' ? $today : $day;

    $allItems = [];
    if (is_array($state)) {
        foreach ($state['items'] as $item) {
            if (!is_array($item) || !isset($item['id'])) {
                continue;
            }
            $allItems[] = $item;
            // A room belongs to a day. The board shows one day, because the person
            // reading it is working that day and a list that mixes them is no use.
            $date = isset($item['serviceDate']) ? (string) $item['serviceDate'] : '';
            if ($date !== '' && $date !== $day) {
                continue;
            }
            $rooms[(string) $item['id']] = $item;
        }
        // Every open decision, not only the ones about rooms on this day: one raised
        // about Friday's rooms is still waiting on Monday, and the board is the screen
        // that is always on.
        foreach (is_array($state['conflicts'] ?? null) ? $state['conflicts'] : [] as $conflict) {
            if (is_array($conflict) && isset($conflict['id'])) {
                $conflicts[] = $conflict;
            }
        }
        // A room belongs to a day here too: the desk looking at tomorrow should not be
        // offered the way back to a room that was removed from tonight's list.
        foreach (is_array($state['removed'] ?? null) ? $state['removed'] : [] as $gone) {
            if (is_array($gone) && isset($gone['id']) && (string) ($gone['serviceDate'] ?? '') === $day) {
                $removed[] = $gone;
            }
        }
        $updated = board_clock((string) ($state['fetched_at'] ?? ''), $zone);
    }

    [$groups, $counts] = board_group_rooms(array_values($rooms));

    $html = [];
    $html[] = '<!doctype html>';
    $html[] = '<html lang="en">';
    $html[] = '<head>';
    $html[] = '<meta charset="utf-8">';
    $html[] = '<meta name="viewport" content="width=device-width, initial-scale=1">';
    if ($refresh > 0) {
        $html[] = '<meta http-equiv="refresh" content="' . $refresh . '">';
    }
    $html[] = '<title>' . e($title !== '' ? $title . ' board' : 'Turnover board') . '</title>';
    $html[] = '<link rel="stylesheet" href="styles.css">';
    $html[] = '</head>';
    $html[] = '<body>';
    $html[] = '<main class="board">';

    $html[] = '<header class="head">';
    $html[] = '<div class="brand">' . ($title !== '' ? '<p class="lodge">' . e($title) . '</p>' : '') . '<h1>Turnover</h1></div>';
    $html[] = '<p class="stamp"><a class="back" href="shift.php">The shift</a> &nbsp; <a class="back" href="shift.php?day=' . e($day) . '">The day</a> &nbsp; ' . ($updated !== '' ? 'Updated ' . e($updated) : 'Not updated yet') . '</p>';
    $html[] = '</header>';

    if ($staleAt !== null) {
        // How old the picture is, not only when it was taken: a board left on a wall
        // overnight should not read as this morning's.
        $when = board_clock($staleAt, $zone);
        $age = board_age($staleAt, $zone, $now);
        $standing = $age === '' ? 'at ' . $when : $age . ', at ' . $when;
        $html[] = '<p class="banner">The server is not answering. This is the board as it stood ' . e($standing) . '.</p>';
    } elseif ($state === null) {
        $html[] = '<p class="banner">The server is not answering and there is no earlier board to show.</p>';
        $html[] = '<p class="quiet">Nothing on this page is a guess. It fills in by itself when the server answers again.</p>';
        if (($error ?? '') !== '') {
            $html[] = '<p class="reason">' . e($error) . '</p>';
        }
        $html[] = '</main>';
        $html[] = '</body>';
        $html[] = '</html>';

        return implode("\n", $html);
    }

    $html[] = '<p class="summary">' . e(board_summary($counts, count($conflicts), count($removed))) . '</p>';

    // What the desk just did, said plainly, because a button that changes a room
    // and then says nothing leaves the person wondering whether it took.
    if ($said !== null && $said !== '') {
        $html[] = '<p class="said">' . e($said) . '</p>';
    }

    // The handover question: who is still holding rooms, and how many. Read from
    // the grouped rooms, which are the ones with a plain assignee on them.
    $flat = [];
    foreach ($groups as $group) {
        foreach ($group['rooms'] as $room) {
            $flat[] = $room;
        }
    }
    $holding = board_holding($flat);
    if ($holding !== '') {
        $html[] = '<p class="quiet holding">' . e($holding) . '</p>';
    }

    $dayLabel = $day === $today ? 'Today' : ($day === $tomorrow ? 'Tomorrow' : board_day_label($day));
    $before = (new DateTimeImmutable($day))->sub(new DateInterval('P1D'))->format('Y-m-d');
    $after = (new DateTimeImmutable($day))->add(new DateInterval('P1D'))->format('Y-m-d');
    $html[] = '<p class="quiet days">';
    $html[] = '<a class="back" href="index.php?day=' . e($before) . '">&larr; ' . e(board_day_label($before)) . '</a>';
    // On screen "Today" is enough, because the screen knows. On paper the sheet has to
    // carry its own date, or a printed board from last week looks like this morning's.
    $html[] = ' &nbsp; <span class="day-now screen-only">' . e($dayLabel) . '</span>'
        . '<span class="day-now print-only">' . e(board_day_label($day) . ' ' . (new DateTimeImmutable($day))->format('Y')) . '</span> &nbsp; ';
    $html[] = '<a class="back" href="index.php?day=' . e($after) . '">' . e(board_day_label($after)) . ' &rarr;</a>';
    if ($day !== $today) {
        $html[] = ' &nbsp; <a class="back" href="index.php?day=' . e($today) . '">Today</a>';
    }
    if ($day !== $tomorrow) {
        $html[] = ' &nbsp; <a class="back" href="index.php?day=' . e($tomorrow) . '">Tomorrow</a>';
    }
    $html[] = '</p>';

    // Walking a day at a time is right for the shift, and no use to a manager
    // planning next week. The date is the same board, asked for directly.
    $html[] = '<form class="jump" method="get" action="index.php">';
    $html[] = '<label for="jump-day">Another day</label>';
    $html[] = '<input id="jump-day" type="date" name="day" value="' . e($day) . '" required>';
    $html[] = '<button type="submit">Show</button>';
    $html[] = '</form>';

    // The desk is where a booking arrives, so the desk adds the room. It goes in
    // through the same route a phone uses, which is why the phones see it at all.
    if ($token !== '') {
        $html[] = '<form class="jump add-room" method="post" action="index.php">';
        $html[] = '<label for="new-room">Add a room for ' . e(board_day_label($day)) . '</label>';
        $html[] = '<input id="new-room" type="text" name="room" placeholder="Room 12" maxlength="24" required>';
        $html[] = '<input type="hidden" name="day" value="' . e($day) . '">';
        $html[] = '<input type="hidden" name="token" value="' . e($token) . '">';
        $html[] = '<button type="submit" name="action" value="add-room">Add room</button>';
        $html[] = '</form>';
    }

    // What the day before did not finish. A room nobody got to is the first thing
    // a manager needs to know in the morning, and it is not on this day's list.
    $leftOver = board_left_over($allItems, $before);
    if ($leftOver !== []) {
        // A room can be on both lists that day, a housekeeping one and a ticket. It was
        // not finished once, and naming it twice reads as two rooms.
        $names = array_values(array_unique(array_map(static fn (array $room): string => $room['room'], $leftOver)));
        $shown = array_slice($names, 0, 5);
        $rest = count($names) - count($shown);
        $list = $rest > 0 ? implode(', ', $shown) . ' and ' . $rest . ' more' : board_list($shown);
        $line = count($names) === 1
            ? $list . ' was not finished on ' . board_day_label($before)
            : $list . ' were not finished on ' . board_day_label($before);
        $html[] = '<p class="quiet left">' . e($line) . '. <a class="back" href="index.php?day=' . e($before) . '">Show that day</a></p>';
    }

    if ($conflicts !== []) {
        $html[] = '<section class="conflicts">';
        $html[] = '<h2>Waiting on a decision</h2>';
        $html[] = '<ul>';
        foreach ($conflicts as $conflict) {
            if (!is_array($conflict)) {
                continue;
            }
            $html[] = '<li>';
            $html[] = '<p class="what">' . e(board_conflict_line($conflict, $rooms, $zone, $now, $day)) . '</p>';
            // The two ways out, on the wall screen, because the person holding the
            // phone may have gone home and the room still needs settling.
            $id = (string) ($conflict['id'] ?? '');
            if ($token !== '' && board_photo_id($id) !== null) {
                $html[] = '<form class="settle" method="post" action="index.php">';
                $html[] = '<input type="hidden" name="day" value="' . e($day) . '">';
                $html[] = '<input type="hidden" name="conflict" value="' . e($id) . '">';
                $html[] = '<input type="hidden" name="token" value="' . e($token) . '">';
                foreach (board_choices($conflict) as $value => $label) {
                    $html[] = '<button type="submit" name="resolution" value="' . e($value) . '">' . e($label) . '</button>';
                }
                $html[] = '</form>';
            }
            $html[] = '</li>';
        }
        $html[] = '</ul>';
        $html[] = '</section>';
    }

    $html[] = '<section class="rooms">';
    foreach ($groups as $group) {
        $html[] = '<h2 class="state s-' . e($group['state']) . '">' . e(board_state_label($group['state'])) . '<span>' . count($group['rooms']) . '</span></h2>';
        $html[] = '<ul class="rows">';
        foreach ($group['rooms'] as $room) {
            $note = $room['note'];
            if (mb_strlen($note) > 150) {
                $note = mb_substr($note, 0, 147) . '...';
            }
            $html[] = '<li class="room">';
            $tag = $room['shared'] === true ? '<span class="kind">' . e(board_kind_label($room['kind'])) . '</span>' : '';
            // An urgent ticket and a routine one looked identical on the board. Normal is
            // the default, so saying nothing about it is the honest thing.
            if ($room['priority'] !== '' && $room['priority'] !== 'normal') {
                $tag .= '<span class="flag">' . e(ucfirst($room['priority'])) . '</span>';
            }
            $html[] = '<span class="name"><a href="history.php?id=' . e($room['id']) . '">' . e($room['room']) . '</a>' . $tag . '</span>';
            $html[] = '<span class="who">' . e($room['assignee'] !== '' ? $room['assignee'] : 'nobody') . '</span>';
            // A ticket with a picture of the problem carries it here.
            $html[] = '<span class="note">' . board_photo_thumb($room['photo'], 'The picture on this room') . e($note) . '</span>';
            // The age is what the reader needs; who moved it and the exact time are
            // one hover away, because the column beside it already names who has it.
            $age = board_age($room['at'], $zone, $now);
            $exact = board_moment(new DateTimeImmutable($room['at'] === '' ? 'now' : $room['at']), $zone, $now);
            $actor = trim($room['actor']);
            $title = $actor !== '' ? $actor . ', ' . $exact : $exact;
            $html[] = '<span class="when" title="' . e($title) . '">' . e($age) . '</span>';
            $html[] = '</li>';
        }
        $html[] = '</ul>';
    }
    // No "no rooms" line here: the summary above already says the day is empty,
    // and saying it twice reads like two different problems.
    $html[] = '</section>';

    if ($removed !== []) {
        $html[] = '<section class="removed">';
        $html[] = '<h2>Removed<span>' . count($removed) . '</span></h2>';
        $html[] = '<ul>';
        foreach ($removed as $gone) {
            $name = (string) ($gone['room'] ?? 'A room');
            $actor = trim((string) ($gone['actor'] ?? ''));
            $age = board_age((string) ($gone['removedAt'] ?? ''), $zone, $now);
            $line = $name . ' was removed' . ($actor !== '' ? ' by ' . $actor : '') . ($age !== '' ? ', ' . $age : '');
            $html[] = '<li>';
            $html[] = '<p class="what">' . e($line) . '.</p>';
            $id = (string) ($gone['id'] ?? '');
            if ($token !== '' && board_photo_id($id) !== null) {
                $html[] = '<form class="settle" method="post" action="index.php">';
                $html[] = '<input type="hidden" name="day" value="' . e($day) . '">';
                $html[] = '<input type="hidden" name="item" value="' . e($id) . '">';
                $html[] = '<input type="hidden" name="token" value="' . e($token) . '">';
                $html[] = '<button type="submit" name="action" value="restore-room">Put it back</button>';
                $html[] = '</form>';
            }
            $html[] = '</li>';
        }
        $html[] = '</ul>';
        $html[] = '</section>';
    }

    $html[] = '<footer class="foot">Reads the same API as the phones. A room removed on a phone leaves this board too, and the desk or a phone can put it back.</footer>';
    $html[] = '</main>';
    $html[] = '</body>';
    $html[] = '</html>';

    return implode("\n", $html);
}

/**
 * Who is holding what, in one line: the question at a handover, and the one the
 * board could not answer while it only counted states.
 */
function board_holding(array $rooms): string
{
    $counts = [];
    $tickets = 0;
    foreach ($rooms as $room) {
        if (!is_array($room)) {
            continue;
        }
        // A maintenance ticket is not a room somebody is holding, so it is counted
        // apart: the unassigned line is the one a manager chases, and a dripping tap
        // is not a room with nobody on it.
        if ((string) ($room['kind'] ?? 'housekeeping') === 'maintenance') {
            $tickets++;
            continue;
        }
        $who = trim((string) ($room['assignee'] ?? ''));
        $name = $who === '' ? 'unassigned' : $who;
        $counts[$name] = ($counts[$name] ?? 0) + 1;
    }
    if ($counts === [] && $tickets === 0) {
        return '';
    }
    // The people with the most rooms first, and the unassigned last: that is the
    // order someone reads when they are looking for what still needs a name.
    uksort($counts, static function (string $left, string $right) use ($counts): int {
        if ($left === 'unassigned') {
            return 1;
        }
        if ($right === 'unassigned') {
            return -1;
        }

        return $counts[$right] <=> $counts[$left] ?: strcmp($left, $right);
    });
    $parts = [];
    foreach ($counts as $name => $count) {
        $parts[] = $name . ' ' . $count;
    }
    if ($tickets > 0) {
        $parts[] = 'plus ' . $tickets . ' ' . ($tickets === 1 ? 'ticket' : 'tickets');
    }

    return implode(', ', $parts);
}

/** A day as a person says it, falling back to the date as given. */
function board_day_label(string $day): string
{
    try {
        return (new DateTimeImmutable($day))->format('j F');
    } catch (Exception) {
        return $day;
    }
}

/** What one change did, in the words a person would use. */
function board_change_line(array $change): string
{
    $field = (string) ($change['field'] ?? '');
    $value = $change['value'] ?? null;
    // A decision settled from the board writes a value one side already had. Saying
    // the person at the desk "wrote" it would be a lie in the record.
    $reason = (string) ($change['reason'] ?? 'edit');
    if ($reason === 'kept' || $reason === 'took') {
        $what = board_field_label($field);
        if ($field === 'note' || $field === 'assignee') {
            $said = board_value($value);
            $tail = $reason === 'took' ? ' now stands' : ' still stands';

            return 'settled the ' . $what . ': "' . $said . '"' . $tail;
        }

        return $reason === 'took'
            ? 'settled the ' . $what . ', taking the phone version'
            : 'settled the ' . $what . ', keeping what the room had';
    }
    switch ($field) {
        case 'status':
            return 'moved the status to ' . board_state_label((string) $value);
        case 'assignee':
            return $value === null || $value === '' ? 'cleared the assignee' : 'assigned it to ' . (string) $value;
        case 'note':
            return $value === null || $value === '' ? 'cleared the note' : 'wrote a note';
        case 'priority':
            return 'set the priority to ' . (string) $value;
        case 'photo':
            return $value === null || $value === '' ? 'removed the picture' : 'added a picture';
        case 'record':
            // A record change is a removal or a room coming back. Saying "removed"
            // for both made a room that was put back read as gone in the shift list
            // and in its own record.
            if (is_array($value) && ($value['deleted'] ?? null) === false) {
                return 'put the room back';
            }

            return 'removed the room';
        default:
            return 'changed the ' . $field;
    }
}

/** The history page for one room. Pure, like the board itself. */
function board_history_page(
    string $id,
    ?array $history,
    bool $hasMore,
    ?string $error,
    array $config,
    DateTimeZone $zone,
    DateTimeImmutable $now,
    ?string $roomName = null,
    string $only = 'all',
    ?array $item = null,
): string {
    $title = (string) ($config['title'] ?? '');
    $room = $roomName !== null && $roomName !== '' ? $roomName : null;
    foreach ($history ?? [] as $entry) {
        $value = $entry['value'] ?? null;
        if ($room === null && is_array($value) && isset($value['room']) && $value['room'] !== '') {
            $room = (string) $value['room'];
        }
    }

    $html = [];
    $html[] = '<!doctype html><html lang="en"><head><meta charset="utf-8">';
    $html[] = '<meta name="viewport" content="width=device-width, initial-scale=1">';
    $html[] = '<meta http-equiv="refresh" content="' . (int) ($config['refresh'] ?? 60) . '">';
    $html[] = '<title>' . e(($room ?? 'Room') . ' history') . '</title>';
    $html[] = '<link rel="stylesheet" href="styles.css"></head><body><main class="board">';
    $html[] = '<header class="head"><div class="brand">' . ($title !== '' ? '<p class="lodge">' . e($title) . '</p>' : '') . '<h1>' . e($room ?? 'Room') . '</h1></div>';
    $html[] = '<p class="stamp"><a class="back" href="index.php">Back to the board</a></p></header>';
    // Where the room stands now, before the record of how it got there. A reader who
    // opens this from the board wants the state first and the story second.
    $nowLine = '';
    $state = is_array($item) ? (string) ($item['fields']['status']['value'] ?? '') : '';
    if ($state !== '') {
        $held = trim((string) ($item['fields']['assignee']['value'] ?? ''));
        $at = (string) ($item['fields']['status']['updatedAt'] ?? '');
        $age = board_age($at, $zone, $now);
        $nowLine = board_state_label($state);
        if ($held !== '') {
            $nowLine .= ', ' . $held;
        }
        if ($age !== '') {
            $nowLine .= ', ' . $age;
        }
    }
    if ($nowLine !== '') {
        $html[] = '<p class="now">Now: ' . e($nowLine) . '.</p>';
    }
    $html[] = '<p class="quiet"><a class="back" href="history.php?id=' . e($id) . '&amp;only=all">Everything</a> &nbsp; <a class="back" href="history.php?id=' . e($id) . '&amp;only=decisions">Decisions and removals only</a></p>';

    if ($error !== null) {
        $html[] = '<p class="banner">The server is not answering, so this record cannot be read right now.</p>';
        $html[] = '<p class="reason">' . e($error) . '</p>';
        $html[] = '</main></body></html>';

        return implode("\n", $html);
    }

    if ($history === null || $history === []) {
        $html[] = '<p class="quiet">Nothing has happened to this room yet.</p>';
        $html[] = '</main></body></html>';

        return implode("\n", $html);
    }

    $html[] = '<ul class="timeline">';
    foreach ($history as $entry) {
        if (!is_array($entry)) {
            continue;
        }
        // "added a picture" says what happened; the picture says what it was.
        $shot = (string) ($entry['field'] ?? '') === 'photo'
            ? board_photo_thumb($entry['value'] ?? null, 'The picture added to this room')
            : '';
        $html[] = '<li><span class="when">' . e(board_clock((string) ($entry['at'] ?? ''), $zone)) . '</span>';
        $html[] = '<span class="what">' . e((string) ($entry['actor'] ?? 'somebody')) . ' ' . e(board_change_line($entry)) . $shot . '</span></li>';
    }
    $html[] = '</ul>';
    if ($hasMore) {
        $last = end($history);
        $html[] = '<p class="quiet"><a class="back" href="history.php?id=' . e($id) . '&amp;before=' . (int) ($last['seq'] ?? 0) . ($only === 'decisions' ? '&amp;only=decisions' : '') . '">Show earlier</a></p>';
    }
    $html[] = '</main></body></html>';

    return implode("\n", $html);
}

/** The shift page: every change in the window, with the room it belongs to. */
function board_shift_page(
    ?array $shift,
    ?string $error,
    array $config,
    DateTimeZone $zone,
    DateTimeImmutable $now,
    string $only,
    int $hours,
    ?DateTimeImmutable $to = null,
    ?string $day = null,
): string {
    $title = (string) ($config['title'] ?? '');
    $dayName = $day === null ? '' : board_day_label($day);
    $html = [];
    $html[] = '<!doctype html><html lang="en"><head><meta charset="utf-8">';
    $html[] = '<meta name="viewport" content="width=device-width, initial-scale=1">';
    $html[] = '<meta http-equiv="refresh" content="' . (int) ($config['refresh'] ?? 60) . '">';
    $html[] = '<title>' . ($day === null ? 'The shift' : e($dayName)) . '</title>';
    $html[] = '<link rel="stylesheet" href="styles.css"></head><body><main class="board">';
    $heading = $day === null ? 'The last ' . (int) $hours . ' hours' : $dayName;
    $html[] = '<header class="head"><div class="brand">' . ($title !== '' ? '<p class="lodge">' . e($title) . '</p>' : '') . '<h1>' . e($heading) . '</h1></div>';
    $html[] = '<p class="stamp"><a class="back" href="index.php">Back to the board</a></p></header>';
    $at = $to === null ? $now : $to;
    $at = $at->setTimezone($zone);
    $later = $at->add(new DateInterval('PT' . (int) $hours . 'H'));
    $earlier = $at->sub(new DateInterval('PT' . (int) $hours . 'H'));
    $link = static function (DateTimeImmutable $instant, string $only, int $hours): string {
        // A plain & here: this string is escaped once on its way into the page, and
        // writing &amp; here escaped it twice, which made the filter links do nothing.
        return 'shift.php?to=' . rawurlencode($instant->format(DATE_ATOM)) . '&hours=' . (int) $hours . '&only=' . $only;
    };
    // On a day, the filter has to stay on that day: it used to jump out to a rolling
    // window ending now, which reads as the filter having lost the day.
    $filter = static function (string $only) use ($day, $at, $hours, $link): string {
        return $day === null
            ? $link($at, $only, $hours)
            : 'shift.php?day=' . rawurlencode($day) . '&only=' . $only;
    };
    $html[] = '<p class="quiet"><a class="back" href="' . e($filter('all')) . '">Everything</a> &nbsp; <a class="back" href="' . e($filter('decisions')) . '">Decisions and removals only</a></p>';
    if ($day !== null) {
        $before = (new DateTimeImmutable($day))->sub(new DateInterval('P1D'))->format('Y-m-d');
        $after = (new DateTimeImmutable($day))->add(new DateInterval('P1D'))->format('Y-m-d');
        $html[] = '<p class="quiet days">';
        $html[] = '<a class="back" href="shift.php?day=' . e($before) . '&amp;only=' . e($only) . '">&larr; ' . e(board_day_label($before)) . '</a>';
        $html[] = ' &nbsp; <a class="back" href="shift.php?day=' . e($after) . '&amp;only=' . e($only) . '">' . e(board_day_label($after)) . ' &rarr;</a>';
        $html[] = ' &nbsp; <a class="back" href="' . e($link($now, $only, 12)) . '">The last 12 hours</a>';
        $html[] = '</p>';
    }

    if ($error !== null) {
        $html[] = '<p class="banner">The server is not answering, so the shift cannot be read right now.</p>';
        $html[] = '<p class="reason">' . e($error) . '</p>';
        $html[] = '</main></body></html>';

        return implode("\n", $html);
    }

    $changes = is_array($shift['changes'] ?? null) ? $shift['changes'] : [];
    $counts = is_array($shift['counts'] ?? null) ? $shift['counts'] : [];
    if ($changes === []) {
        // A day is a day, not a window of hours: "nothing changed in the last 24
        // hours" on the page for 30 December reads as a page about now.
        // A day that has not happened yet has no shift to be quiet. Saying "nothing
        // changed" about tomorrow reads as a board that has lost tomorrow's rooms,
        // when what it means is that the day has not started.
        $ahead = $day !== null && $day > $now->setTimezone($zone)->format('Y-m-d');
        $html[] = '<p class="quiet">' . ($day === null
            ? 'Nothing changed in the last ' . (int) $hours . ' hours.'
            : ($ahead
                ? e($dayName) . ' has not started yet. Nothing has happened on it.'
                : 'Nothing changed on ' . e($dayName) . '.')) . '</p>';
        $lastChangeAt = isset($shift['lastChangeAt']) ? (string) $shift['lastChangeAt'] : '';
        if ($lastChangeAt !== '') {
            try {
                $last = (new DateTimeImmutable($lastChangeAt))->setTimezone($zone);
                $html[] = '<p class="quiet">The last change was ' . e(board_moment($last, $zone, $now)) . '. ';
                $html[] = '<a class="back" href="' . e($link($last->add(new DateInterval('PT1M')), $only, $hours)) . '">Show that shift</a></p>';
            } catch (Exception) {
                // An unreadable timestamp is not worth a broken page.
            }
        }
        $html[] = '<p class="quiet"><a class="back" href="' . e($link($earlier, $only, $hours)) . '">The ' . (int) $hours . ' hours before</a></p>';
        $html[] = '</main></body></html>';

        return implode("\n", $html);
    }

    // The counts come from the API keyed by field, and a room coming back is a record
    // change like a removal. Saying "2 removals" for one removal and one put back is
    // the kind of number somebody repeats at a handover.
    $putBacks = 0;
    foreach ($changes as $change) {
        if (
            is_array($change)
            && (string) ($change['field'] ?? '') === 'record'
            && is_array($change['value'] ?? null)
            && ($change['value']['deleted'] ?? null) === false
        ) {
            $putBacks++;
        }
    }
    $html[] = '<p class="summary">' . e(board_shift_summary($counts, $only, $putBacks)) . '</p>';
    $html[] = '<ul class="timeline">';
    foreach ($changes as $change) {
        if (!is_array($change)) {
            continue;
        }
        $html[] = '<li><span class="when">' . e(board_clock((string) ($change['at'] ?? ''), $zone)) . '</span>';
        // The room is the subject of the line and the sentence says what happened to
        // it. With only a space between them "Room 3 Nomsa moved the status" reads as
        // one run-on sentence about a room called "Room 3 Nomsa".
        $html[] = '<span class="what"><a class="back subject" href="history.php?id=' . e((string) ($change['itemId'] ?? '')) . '">' . e((string) ($change['room'] ?? 'A room')) . '</a> ';
        $html[] = e((string) ($change['actor'] ?? 'somebody')) . ' ' . e(board_change_line($change)) . '</span></li>';
    }
    $html[] = '</ul>';
    // On a day, the day stepper at the top is the navigation; a second set of
    // window links underneath would just be a different way to say the same thing.
    if ($day === null) {
        $html[] = '<p class="quiet"><a class="back" href="' . e($link($earlier, $only, $hours)) . '">The ' . (int) $hours . ' hours before</a>';
        if ($later < $now) {
            $html[] = ' &nbsp; <a class="back" href="' . e($link($later, $only, $hours)) . '">The ' . (int) $hours . ' hours after</a>';
        }
        $html[] = '</p>';
    }
    $html[] = '</main></body></html>';

    return implode("\n", $html);
}

function board_shift_summary(array $counts, string $only, int $putBacks = 0): string
{
    $total = array_sum($counts);
    $parts = [sprintf('%d %s', $total, $total === 1 ? 'change' : 'changes')];
    if (($counts['status'] ?? 0) > 0) {
        $parts[] = sprintf('%d status %s', $counts['status'], $counts['status'] === 1 ? 'move' : 'moves');
    }
    // A room put back is a record change too, and it is not a removal.
    $removals = max(0, (int) ($counts['record'] ?? 0) - $putBacks);
    if ($removals > 0) {
        $parts[] = sprintf('%d %s', $removals, $removals === 1 ? 'removal' : 'removals');
    }
    if ($putBacks > 0) {
        $parts[] = sprintf('%d %s', $putBacks, $putBacks === 1 ? 'room put back' : 'rooms put back');
    }
    if ($only === 'decisions') {
        $parts[] = 'Decisions only';
    }

    return implode('. ', $parts) . '.';
}
