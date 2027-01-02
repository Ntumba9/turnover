<?php

declare(strict_types=1);

/**
 * The board's tests, run with: php board/tests/run.php
 *
 * No framework and no dependencies, same as the board itself. Every failure is
 * printed and the script exits non-zero, so a cron job or a CI step can hold it.
 */

require __DIR__ . '/../src/api.php';
require __DIR__ . '/../src/render.php';

$failures = 0;
$checks = 0;

function check(string $what, bool $passed, string $detail = ''): void
{
    global $failures, $checks;
    $checks++;
    if ($passed) {
        echo "  ok   {$what}\n";

        return;
    }
    $failures++;
    echo "  FAIL {$what}" . ($detail !== '' ? " ({$detail})" : '') . "\n";
}

function contains(string $haystack, string $needle): bool
{
    return str_contains($haystack, $needle);
}

$zone = new DateTimeZone('Africa/Johannesburg');
$config = ['title' => 'Test Lodge', 'refresh' => 60];

function room(string $id, string $name, string $state, string $assignee = '', string $note = ''): array
{
    return [
        'id' => $id,
        'kind' => 'housekeeping',
        'room' => $name,
        'serviceDate' => '2026-12-24',
        'updatedAt' => '2026-12-24T09:00:00.000Z',
        'fields' => [
            'status' => ['value' => $state, 'rev' => 2, 'actor' => 'Nomsa', 'updatedAt' => '2026-12-24T07:15:00.000Z'],
            'assignee' => ['value' => $assignee === '' ? null : $assignee, 'rev' => 1, 'actor' => 'Nomsa', 'updatedAt' => '2026-12-24T06:00:00.000Z'],
            'note' => ['value' => $note, 'rev' => 1, 'actor' => 'Nomsa', 'updatedAt' => '2026-12-24T06:00:00.000Z'],
        ],
    ];
}

$state = [
    'fetched_at' => '2026-12-24T09:42:00+02:00',
    'items' => [
        room('a', 'Room 1', 'ready', 'Nomsa', 'Two guests, breakfast at 6.'),
        room('b', 'Room 4', 'dirty', 'Thabo', 'Bathroom floor still wet.'),
        room('c', 'Room 2', 'cleaning', '', ''),
        room('d', 'Room 6', 'dirty', 'Lerato', 'Guest checked out early.'),
    ],
    'conflicts' => [
        [
            'id' => 'c1',
            'itemId' => 'b',
            'field' => 'note',
            'mine' => 'Late checkout',
            'theirs' => 'Bathroom floor still wet.',
            'actor' => 'Thabo',
            'createdAt' => '2026-12-24T07:20:00.000Z',
        ],
    ],
];

echo "the board\n";
$page = board_page($state, $config, $zone, null, null, '2026-12-24');
check('shows the lodge name from the config', contains($page, 'Test Lodge'));
check('says when it was updated', contains($page, 'Updated 09:42'));
check('counts the rooms and the dirty ones', contains($page, '4 rooms. 2 dirty. 1 being cleaned. 1 needs a decision.'));

$emptyDay = board_page(['items' => [], 'conflicts' => []], $config, $zone, null, null, '2027-01-05');
check('a day with nothing on it says so instead of counting nought rooms', contains($emptyDay, 'No rooms on this day yet.'));
check('and does not say nought rooms', !contains($emptyDay, '0 rooms.'));
check('and says it once, not twice', substr_count($emptyDay, 'No rooms') === 1);
check('a day with rooms has no empty line at all', !contains($page, 'No rooms'));
check('names every room', contains($page, 'Room 1') && contains($page, 'Room 4') && contains($page, 'Room 6'));
check('shows who has each room', contains($page, 'Thabo') && contains($page, 'nobody'));
check('shows the note', contains($page, 'Bathroom floor still wet.'));
check('puts the conflict above the rooms', strpos($page, 'Waiting on a decision') < strpos($page, 'class="rooms"'));
check('says both values in the conflict', contains($page, 'Late checkout') && contains($page, 'the server holds'));
check('reloads itself', contains($page, 'http-equiv="refresh"'));
check('offers a date to jump to, for a day past tomorrow', contains($page, 'type="date" name="day" value="2026-12-24"'));
check('and the jump asks the board itself rather than a script', contains($page, '<form class="jump" method="get" action="index.php">'));
$withToken = board_page($state, $config, $zone, null, null, '2026-12-24', null, 'a1b2c3');
check('the desk can add a room for the day it is on', contains($withToken, 'name="room"') && contains($withToken, 'value="add-room"'));
check('and that form carries the day and the value that says it came from here', contains($withToken, 'name="day" value="2026-12-24"') && contains($withToken, 'name="token" value="a1b2c3"'));
check('a board that cannot write a token offers no room form', !contains($page, 'name="room"'));
check('asks for the stylesheet it ships with', contains($page, 'styles.css'));

echo "\norder and escaping\n";
$dirtyFirst = strpos($page, 'Room 6') < strpos($page, 'Room 1');
check('rooms that need work come first', $dirtyFirst);
$hostile = room('x', '<script>alert(1)</script>', 'dirty', '<b>Nomsa</b>', '"><img src=x onerror=alert(1)>');
$escaped = board_page(['fetched_at' => '2026-12-24T09:42:00+02:00', 'items' => [$hostile], 'conflicts' => []], $config, $zone, null, null, '2026-12-24');
check('a room name from the API cannot inject a script', !contains($escaped, '<script>alert(1)</script>'));
check('a note from the API cannot inject markup', !contains($escaped, 'onerror=alert(1)>'));
check('the escaped name is still readable', contains($escaped, '&lt;script&gt;'));

echo "\nremoval conflicts\n";
$removal = [
    'id' => 'c2',
    'itemId' => 'gone',
    'field' => 'record',
    'mine' => ['delete' => true],
    'theirs' => ['changed' => [['field' => 'note', 'actor' => 'Thabo']]],
    'actor' => 'Nomsa',
    'createdAt' => '2026-12-24T07:20:00.000Z',
];
$line = board_conflict_line($removal, [], $zone, new DateTimeImmutable('2026-12-24T12:00:00+02:00'));
check('a removal reads as a removal', contains($line, 'was removed by Nomsa'));
check('and says what moved after it', contains($line, 'note by Thabo'));
check('a removal waiting for a decision says how long it has waited', contains($line, 'Waiting since 09:20, 2h ago'));

echo "\nthe history of one room\n";
$entries = [
    ['seq' => 9, 'field' => 'status', 'value' => 'cleaning', 'actor' => 'Nomsa', 'at' => '2026-12-29T07:10:00.000Z'],
    ['seq' => 8, 'field' => 'note', 'value' => 'Carpet needs the vacuum.', 'actor' => 'Thabo', 'at' => '2026-12-29T07:05:00.000Z'],
    ['seq' => 7, 'field' => 'record', 'value' => ['deleted' => true, 'room' => 'Room 6'], 'actor' => 'Thabo', 'at' => '2026-12-29T07:00:00.000Z'],
];
$historyPage = board_history_page('11111111-1111-4111-8111-111111111104', $entries, false, null, $config, $zone, new DateTimeImmutable('now'));
check('the history page names the room it is about', contains($historyPage, 'Room 6'));
check('it says what each change did', contains($historyPage, 'Nomsa moved the status to Cleaning'));
check('and who wrote the note', contains($historyPage, 'Thabo wrote a note'));
check('a removal reads as a removal', contains($historyPage, 'Thabo removed the room'));
check('it links back to the board', contains($historyPage, 'Back to the board'));

$withItem = board_history_page('11111111-1111-4111-8111-111111111104', $entries, false, null, $config, $zone, new DateTimeImmutable('2026-12-29T09:00:00+02:00'), 'Room 6', 'all', room('11111111-1111-4111-8111-111111111104', 'Room 6', 'ready', 'Nomsa'));
check('the record says where the room stands now', contains($withItem, 'Now: Ready, Nomsa'));
check('and how long it has stood there', contains($withItem, 'Now: Ready, Nomsa, '));
check('a record with no room to ask about says nothing about now', !contains($historyPage, 'Now:'));
check('a page with more behind it offers the way back', contains(board_history_page('11111111-1111-4111-8111-111111111104', $entries, true, null, $config, $zone, new DateTimeImmutable('now')), 'Show earlier'));
check('an unreachable server says so on this page too', contains(board_history_page('11111111-1111-4111-8111-111111111104', null, false, 'connection refused', $config, $zone, new DateTimeImmutable('now')), 'cannot be read right now'));

echo "\nthe shift\n";
$shift = [
    'changes' => [
        ['seq' => 12, 'itemId' => 'a', 'room' => 'Room 4', 'field' => 'status', 'value' => 'cleaning', 'actor' => 'Nomsa', 'at' => '2026-12-30T07:20:00.000Z'],
        ['seq' => 11, 'itemId' => 'b', 'room' => 'Room 6', 'field' => 'record', 'value' => ['deleted' => true, 'room' => 'Room 6'], 'actor' => 'Thabo', 'at' => '2026-12-30T07:10:00.000Z'],
    ],
    'counts' => ['status' => 1, 'record' => 1],
];
$shiftPage = board_shift_page($shift, null, $config, $zone, new DateTimeImmutable('now'), 'all', 12);
check('the shift page lists what changed, with the room', contains($shiftPage, 'Room 4') && contains($shiftPage, 'Nomsa moved the status to Cleaning'));
check('it says how much happened', contains($shiftPage, '2 changes. 1 status move. 1 removal.'));
check('a removal is on the shift too', contains($shiftPage, 'Thabo removed the room'));
check('a room on the shift links to its record', contains($shiftPage, 'history.php?id=a'));
check('the room and the sentence about it are set apart', contains($shiftPage, 'class="back subject"'));

// A decision settled from the board writes a value one side already had. The record
// must not say the person at the desk wrote it.
$settledMine = board_change_line(['field' => 'note', 'value' => 'Guest left a bag.', 'actor' => 'Front desk', 'reason' => 'took']);
check('a decision settled the phone way says the value now stands', $settledMine === 'settled the note: "Guest left a bag." now stands');
$settledTheirs = board_change_line(['field' => 'assignee', 'value' => 'Nomsa', 'actor' => 'Front desk', 'reason' => 'kept']);
check('a decision settled the room way says the value still stands', $settledTheirs === 'settled the assignee: "Nomsa" still stands');
$settledStatus = board_change_line(['field' => 'status', 'value' => 'ready', 'actor' => 'Front desk', 'reason' => 'took']);
check('a settled status says so without quoting a value', contains($settledStatus, 'settled the status'));
check('an ordinary write still reads as a write', board_change_line(['field' => 'note', 'value' => 'x', 'reason' => 'edit']) === 'wrote a note');
check('a room removed reads as a removal', board_change_line(['field' => 'record', 'value' => ['deleted' => true, 'room' => 'Room 6'], 'reason' => 'edit']) === 'removed the room');
check('a room put back does not read as a removal', board_change_line(['field' => 'record', 'value' => ['deleted' => false, 'room' => 'Room 6'], 'reason' => 'edit']) === 'put the room back');
check('a shift with one removal and one put back does not say two removals', board_shift_summary(['record' => 2, 'status' => 1], 'all', 1) === '3 changes. 1 status move. 1 removal. 1 room put back.');
check('a shift with only removals still says removals', board_shift_summary(['record' => 2], 'all') === '2 changes. 2 removals.');
check('two rooms put back are counted in the plural', board_shift_summary(['record' => 3], 'all', 2) === '3 changes. 1 removal. 2 rooms put back.');
check('an empty shift says so plainly', contains(board_shift_page(['changes' => [], 'counts' => []], null, $config, $zone, new DateTimeImmutable('now'), 'all', 12), 'Nothing changed in the last 12 hours.'));
check('an empty day names the day rather than a window of hours', contains(board_shift_page(['changes' => [], 'counts' => []], null, $config, $zone, new DateTimeImmutable('2026-12-30T09:00:00+02:00'), 'all', 24, null, '2026-12-30'), 'Nothing changed on 30 December.'));
check('a day that has not started says that instead of nothing changed', contains(board_shift_page(['changes' => [], 'counts' => []], null, $config, $zone, new DateTimeImmutable('2026-12-30T09:00:00+02:00'), 'all', 24, null, '2026-12-31'), '31 December has not started yet. Nothing has happened on it.'));
check('a day that has been and gone still says nothing changed', contains(board_shift_page(['changes' => [], 'counts' => []], null, $config, $zone, new DateTimeImmutable('2026-12-30T09:00:00+02:00'), 'all', 24, null, '2026-12-28'), 'Nothing changed on 28 December.') && !contains(board_shift_page(['changes' => [], 'counts' => []], null, $config, $zone, new DateTimeImmutable('2026-12-30T09:00:00+02:00'), 'all', 24, null, '2026-12-28'), 'has not started yet'));
$dayPage = board_shift_page($shift, null, $config, $zone, new DateTimeImmutable('2026-12-30T09:00:00+02:00'), 'all', 24, null, '2026-12-30');
check('a day of the record says which day it is', contains($dayPage, '<h1>30 December</h1>'));
check('a day steps to the days either side', contains($dayPage, 'shift.php?day=2026-12-29') && contains($dayPage, 'shift.php?day=2026-12-31'));
check('and offers the rolling window back', contains($dayPage, 'The last 12 hours'));
check('the rolling window is still the default', contains(board_shift_page($shift, null, $config, $zone, new DateTimeImmutable('now'), 'all', 12), 'The last 12 hours'));
check('the filter keeps the day it was on', contains($dayPage, 'shift.php?day=2026-12-30&amp;only=decisions'));
check('and the rolling window still filters by the window', contains($shiftPage, 'shift.php?to=') && contains($shiftPage, '&amp;only=decisions'));
check('a link is escaped once, not twice', !contains($shiftPage, '&amp;amp;') && !contains($dayPage, '&amp;amp;'));

check('an unreachable server says so on the shift page', contains(board_shift_page(null, 'connection refused', $config, $zone, new DateTimeImmutable('now'), 'all', 12), 'the shift cannot be read right now'));

$quiet = board_shift_page(
    ['changes' => [], 'counts' => [], 'lastChangeAt' => '2026-12-28T10:38:00.000Z'],
    null,
    $config,
    $zone,
    new DateTimeImmutable('2026-12-30T09:00:00+02:00'),
    'all',
    12,
);
check('a quiet shift says when the property was last touched', contains($quiet, 'The last change was 28 December at 12:38'));
check('and offers to show that shift', contains($quiet, 'Show that shift'));
check('the shift can be walked back a window at a time', contains($shiftPage, 'The 12 hours before'));
check('a window that ended in the past offers the one after it', contains(board_shift_page($shift, null, $config, $zone, new DateTimeImmutable('2026-12-30T09:00:00+02:00'), 'all', 12, new DateTimeImmutable('2026-12-29T12:00:00+02:00')), 'The 12 hours after'));
check('the filter keeps the window it was on', contains(board_shift_page($shift, null, $config, $zone, new DateTimeImmutable('2026-12-30T09:00:00+02:00'), 'decisions', 12, new DateTimeImmutable('2026-12-29T12:00:00+02:00')), 'only=decisions'));

echo "\nwho is holding what\n";
$holding = [
    'items' => [
        room('h1', 'Room 1', 'dirty', 'Nomsa', ''),
        room('h2', 'Room 2', 'dirty', 'Nomsa', ''),
        room('h3', 'Room 3', 'ready', 'Lerato', ''),
        room('h4', 'Room 4', 'dirty', '', ''),
    ],
    'conflicts' => [],
];
$holdingPage = board_page($holding, $config, $zone, null, null, '2026-12-24');
check('the board says who is holding rooms', contains($holdingPage, 'Nomsa 2, Lerato 1, unassigned 1'));
check('the person with the most rooms comes first', strpos($holdingPage, 'Nomsa 2') < strpos($holdingPage, 'Lerato 1'));
check('unassigned comes last', strpos($holdingPage, 'Lerato 1') < strpos($holdingPage, 'unassigned 1'));
$withTicket = [
    'items' => [
        room('t1', 'Room 1', 'dirty', 'Nomsa', ''),
        room('t2', 'Room 2', 'dirty', 'Nomsa', ''),
    ],
    'conflicts' => [],
];
$ticket = room('t3', 'Room 2', 'open', '', 'Air conditioner rattles at night.');
$ticket['kind'] = 'maintenance';
$withTicket['items'][] = $ticket;
$ticketPage = board_page($withTicket, $config, $zone, null, null, '2026-12-24');
check('a ticket is counted apart from the rooms somebody is holding', contains($ticketPage, 'Nomsa 2, plus 1 ticket'));
check('and the rooms it counts are only rooms', !contains($ticketPage, 'Nomsa 3'));
$ticketsOnly = ['items' => [$ticket], 'conflicts' => []];
check('a board of nothing but tickets says only that', contains(board_page($ticketsOnly, $config, $zone, null, null, '2026-12-24'), 'plus 1 ticket') && !contains(board_page($ticketsOnly, $config, $zone, null, null, '2026-12-24'), 'unassigned 1'));
check('a board with no rooms says nothing about who has them', !contains(board_page(['items' => [], 'conflicts' => []], $config, $zone, null, null, '2026-12-24'), 'unassigned 0'));

echo "\na room number on two lists\n";
$ticket = room('t1', 'Room 2', 'open', '', 'Air conditioner rattles at night.');
$ticket['kind'] = 'maintenance';
$both = [
    'items' => [
        room('d1', 'Room 2', 'dirty', 'Lerato', ''),
        room('d2', 'Room 4', 'dirty', 'Nomsa', ''),
        $ticket,
    ],
    'conflicts' => [],
];
$bothPage = board_page($both, $config, $zone, null, null, '2026-12-24');
check('a room that is on two lists is labelled on both rows', substr_count($bothPage, 'class="kind"') === 2);
check('the room row says which list it is on', contains($bothPage, 'Room 2</a><span class="kind">Housekeeping</span>'));
check('the ticket row says which list it is on', contains($bothPage, 'Room 2</a><span class="kind">Maintenance</span>'));
check('a room number on one list only is not labelled', !contains($bothPage, 'Room 4</a><span class="kind">'));
check('an ordinary board carries no list labels at all', !contains($holdingPage, 'class="kind"'));
check('the two lists are still counted as two rooms', contains($bothPage, '3 rooms.'));

echo "\nthe day on the board\n";
$tomorrowRoom = $state['items'][0];
$tomorrowRoom['id'] = 'tomorrow-room';
$tomorrowRoom['room'] = 'Room 8';
$tomorrowRoom['serviceDate'] = '2026-12-25';
$twoDays = $state;
$twoDays['items'] = array_merge($state['items'], [$tomorrowRoom]);
$dayPage = board_page($twoDays, $config, $zone, null, null, '2026-12-24');
check('the board shows the day it was asked for', contains($dayPage, 'Room 4') && !contains($dayPage, 'Room 8'));
check('and says which day that is', contains($dayPage, '24 December'));
$nextDay = board_page($twoDays, $config, $zone, null, null, '2026-12-25');
check('another day shows that day instead', contains($nextDay, 'Room 8') && substr_count($nextDay, '<li class="room">') === 1);
check('a room from another day does not count towards the summary', contains($nextDay, '1 room.'));
check('the board offers both days', contains($dayPage, 'index.php?day=') && contains($dayPage, 'Tomorrow'));
check('a printed board carries its own date', contains($dayPage, 'print-only">24 December 2026'));
check('and the screen keeps the short label', contains($dayPage, 'screen-only">24 December'));
check('the board links to the shift and to the day', contains($dayPage, 'shift.php') && contains($dayPage, 'shift.php?day=2026-12-24'));
check('the board steps a day either way', contains($dayPage, 'index.php?day=2026-12-23') && contains($dayPage, 'index.php?day=2026-12-25'));

echo "\nwhat yesterday did not finish\n";
$yesterday = [
    'items' => [
        room('y1', 'Room 6', 'dirty', 'Nomsa', ''),
        room('y2', 'Room 1', 'ready', 'Nomsa', ''),
        room('y3', 'Room 2', 'inspected', 'Lerato', ''),
    ],
    'conflicts' => [],
];
$yesterday['items'][0]['serviceDate'] = '2026-12-23';
$yesterday['items'][1]['serviceDate'] = '2026-12-23';
$yesterday['items'][2]['serviceDate'] = '2026-12-23';
$yesterday['items'][] = room('t1', 'Room 7', 'dirty', 'Lerato', '');
$leftPage = board_page($yesterday, $config, $zone, null, null, '2026-12-24');
check('a room nobody finished yesterday is named on today', contains($leftPage, 'Room 6 was not finished on 23 December'));
check('a room that was finished is not named', !contains($leftPage, 'Room 1 was not finished'));
check('and the line links to that day', contains($leftPage, 'index.php?day=2026-12-23'));
$cleanBefore = $yesterday;
$cleanBefore['items'] = [room('t1', 'Room 7', 'dirty', 'Lerato', '')];
check('a day with nothing left over says nothing', !contains(board_page($cleanBefore, $config, $zone, null, null, '2026-12-24'), 'not finished'));
$many = ['items' => [], 'conflicts' => []];
foreach (range(1, 7) as $n) {
    $manyItem = room('m' . $n, 'Room ' . $n, 'dirty', 'Nomsa', '');
    $manyItem['serviceDate'] = '2026-12-23';
    $many['items'][] = $manyItem;
}
$manyPage = board_page($many, $config, $zone, null, null, '2026-12-24');
check('more than five left over are counted rather than listed', contains($manyPage, 'Room 1, Room 2, Room 3, Room 4, Room 5 and 2 more were not finished on 23 December'));
$two = ['items' => [], 'conflicts' => []];
foreach ([1, 2] as $n) {
    $twoItem = room('w' . $n, 'Room ' . $n, 'dirty', 'Nomsa', '');
    $twoItem['serviceDate'] = '2026-12-23';
    $two['items'][] = $twoItem;
}
$twice = [
    'fetched_at' => '2026-12-24T09:42:00+02:00',
    'items' => [
        room('a', 'Room 1', 'ready', 'Nomsa'),
        ['id' => 'b', 'kind' => 'maintenance', 'room' => 'Room 2', 'serviceDate' => '2026-12-23', 'updatedAt' => '2026-12-23T09:00:00.000Z', 'fields' => ['status' => ['value' => 'reported', 'rev' => 1, 'actor' => 'Thabo', 'updatedAt' => '2026-12-23T07:15:00.000Z']]],
        ['id' => 'c', 'kind' => 'housekeeping', 'room' => 'Room 2', 'serviceDate' => '2026-12-23', 'updatedAt' => '2026-12-23T09:00:00.000Z', 'fields' => ['status' => ['value' => 'dirty', 'rev' => 1, 'actor' => 'Nomsa', 'updatedAt' => '2026-12-23T07:15:00.000Z']]],
    ],
    'conflicts' => [],
];
check('a room on both lists that day is named once in what was left over', substr_count(board_page($twice, $config, $zone, null, null, '2026-12-24'), 'Room 2') === 1);

check('two rooms are joined with and', contains(board_page($two, $config, $zone, null, null, '2026-12-24'), 'Room 1 and Room 2 were not finished on 23 December'));

echo "\na picture in the record\n";
$photoId = '3f1b8c4e-9a2d-4b71-8f6a-2c5d7e9b1a30';
$historyWithPhoto = [
    ['seq' => 3, 'field' => 'photo', 'value' => $photoId, 'actor' => 'Thabo', 'at' => '2026-12-24T08:30:00.000Z'],
    ['seq' => 2, 'field' => 'note', 'value' => 'Tap is leaking.', 'actor' => 'Thabo', 'at' => '2026-12-24T08:00:00.000Z'],
];
$recordPage = board_history_page('p1', $historyWithPhoto, false, null, $config, $zone, new DateTimeImmutable('2026-12-24T09:00:00+02:00'), 'Room 7');
check('the record shows the picture a change was about', contains($recordPage, 'photo.php?id=' . $photoId));
check('and still says what the change was', contains($recordPage, 'added a picture'));
check('a note change carries no picture', substr_count($recordPage, 'class="shot"') === 1);
check('a picture that is not a uuid is not put on the record', board_photo_thumb('../x', 'a') === '' && board_photo_thumb(null, 'a') === '');

echo "\nhow urgent a ticket is\n";
$urgent = room('u1', 'Room 9', 'open', '', 'No hot water on the top floor.');
$urgent['kind'] = 'maintenance';
$urgent['fields']['priority'] = ['value' => 'urgent', 'rev' => 1, 'actor' => 'Thabo', 'updatedAt' => '2026-12-24T08:00:00.000Z'];
$routine = room('u2', 'Room 10', 'open', '', 'Loose towel rail.');
$routine['kind'] = 'maintenance';
$routine['fields']['priority'] = ['value' => 'normal', 'rev' => 1, 'actor' => 'Thabo', 'updatedAt' => '2026-12-24T08:00:00.000Z'];
$urgencyPage = board_page(['items' => [$urgent, $routine], 'conflicts' => []], $config, $zone, null, null, '2026-12-24');
check('an urgent ticket says so on the board', contains($urgencyPage, '<span class="flag">Urgent</span>'));
check('a routine ticket says nothing, because normal is the default', !contains($urgencyPage, '<span class="flag">Normal</span>'));
check('only the urgent row is flagged', substr_count($urgencyPage, 'class="flag"') === 1);
check('a housekeeping room is never flagged for priority', !contains($holdingPage, 'class="flag"'));

echo "\na ticket with a picture\n";
$photoId = '3f1b8c4e-9a2d-4b71-8f6a-2c5d7e9b1a30';
$pictured = room('p1', 'Room 7', 'open', '', 'Tap is leaking under the basin.');
$pictured['kind'] = 'maintenance';
$pictured['fields']['photo'] = ['value' => $photoId, 'rev' => 1, 'actor' => 'Thabo', 'updatedAt' => '2026-12-24T08:00:00.000Z'];
$picturedPage = board_page(['items' => [$pictured], 'conflicts' => []], $config, $zone, null, null, '2026-12-24');
check('a ticket with a picture shows it', contains($picturedPage, 'photo.php?id=' . $photoId));
check('the picture is a thumbnail that opens bigger', contains($picturedPage, '<img src="photo.php?id=' . $photoId . '"') && contains($picturedPage, 'target="_blank"'));
check('the picture is described for someone who cannot see it', contains($picturedPage, 'alt="The picture on this room"'));
$bogus = $pictured;
$bogus['fields']['photo']['value'] = '../../config.php';
$bogusPage = board_page(['items' => [$bogus], 'conflicts' => []], $config, $zone, null, null, '2026-12-24');
check('a photo id that is not a uuid never reaches the page', !contains($bogusPage, 'photo.php?id='));
check('and the note is still shown', contains($bogusPage, 'Tap is leaking under the basin.'));
check('a room with no picture shows no picture', !contains($holdingPage, 'photo.php?id='));
check('a photo id is read only as a uuid', board_photo_id($photoId) === $photoId && board_photo_id('../../etc/passwd') === null && board_photo_id('') === null);
check('a photo id in capitals is the same photo', board_photo_id(strtoupper($photoId)) === $photoId);

echo "\nthe photo cache\n";
$cacheDir = sys_get_temp_dir() . '/board-photos-' . bin2hex(random_bytes(4));
mkdir($cacheDir, 0775, true);
for ($n = 1; $n <= 5; $n++) {
    $path = $cacheDir . '/photo-' . $n;
    file_put_contents($path, 'bytes');
    file_put_contents($path . '.type', 'image/jpeg');
    touch($path, 1000000 + $n);
}
check('the photo cache keeps what it is told to keep', board_photo_cache_trim($cacheDir, 3) === 2);
$left = array_values(array_diff(scandir($cacheDir), ['.', '..']));
sort($left);
check('and it keeps the newest pictures', $left === ['photo-3', 'photo-3.type', 'photo-4', 'photo-4.type', 'photo-5', 'photo-5.type']);
check('a cache under the limit is left alone', board_photo_cache_trim($cacheDir, 10) === 0);
check('a directory that is not there is not an error', board_photo_cache_trim($cacheDir . '/missing', 3) === 0);
array_map('unlink', glob($cacheDir . '/*') ?: []);
rmdir($cacheDir);

echo "\nhow long a room has been waiting\n";
$now = new DateTimeImmutable('2026-12-24T20:00:00+02:00');
check('a change from a moment ago reads as just now', board_age('2026-12-24T19:59:40+02:00', $zone, $now) === 'just now');
check('minutes are minutes', board_age('2026-12-24T19:40:00+02:00', $zone, $now) === '20m ago');
check('hours are hours', board_age('2026-12-24T16:00:00+02:00', $zone, $now) === '4h ago');
check('a room left dirty overnight says days', board_age('2026-12-23T18:00:00+02:00', $zone, $now) === '1d ago');
check('a time the board cannot read says nothing rather than a guess', board_age('not a time', $zone, $now) === '');
$aged = board_page($state, $config, $zone, null, null, '2026-12-24');
check('a row says how long the room has been in that state', preg_match('/class="when" title="[^"]*">\d+d ago</', $aged) === 1);
check('and keeps who moved it and the exact time one hover away', contains($aged, 'title="Nomsa, 24 December at 09:15"'));
check('the age column does not repeat the assignee beside it', !contains($aged, '>Nomsa, '));

echo "\nthe room list the board asks for\n";
check('the board asks for a window of days', board_items_url('http://x', '2026-12-23', '2026-12-25') === 'http://x/items?from=2026-12-23&to=2026-12-25');
check('and asks for everything when it has no window', board_items_url('http://x/') === 'http://x/items');
check('a trailing slash does not double up', board_items_url('http://x/', '2026-12-23', '2026-12-25') === 'http://x/items?from=2026-12-23&to=2026-12-25');

echo "\nwhen the server is down\n";
$stale = board_page($state, $config, $zone, '2026-12-24T08:15:00+02:00', 'connection refused', '2026-12-24');
check('says the server is not answering', contains($stale, 'The server is not answering'));
check('says when the board was captured', contains($stale, 'as it stood') && contains($stale, ', at 08:15'));
check('and how long ago that was, so a board left overnight cannot pass for this morning', preg_match('/as it stood \d+d ago, at 08:15/', $stale) === 1);
check('still shows the last good board', contains($stale, 'Room 4'));

$dead = board_page(null, $config, $zone, null, 'connection refused');
check('with no earlier board it says so plainly', contains($dead, 'no earlier board'));
check('and shows no room names it does not have', !contains($dead, 'Room '));
check('and promises nothing it cannot keep', contains($dead, 'Nothing on this page is a guess'));
check('the page is still a whole page', contains($dead, '</html>'));

echo "\ntalking to the API\n";
$unreachable = false;
try {
    board_fetch('http://127.0.0.1:9', 1.0);
} catch (BoardUnreachable $error) {
    $unreachable = true;
}
check('a dead server raises BoardUnreachable rather than returning junk', $unreachable);

$live = getenv('TURNOVER_BOARD_LIVE') ?: 'https://turnover-alpha.vercel.app';
try {
    $fetched = board_fetch($live, 10.0);
    check('the deployed API answers with rooms', count($fetched['items']) > 0);
    check('and with a conflicts list', is_array($fetched['conflicts']));
} catch (BoardUnreachable $error) {
    echo '  skip the live read: ' . $error->getMessage() . "\n";
}

// Two reads, one wait. The board needs the rooms and the decisions before it can
// draw anything, and asking for them in turn doubles the wait when the API is slow.
try {
    $pair = board_get_many([rtrim($live, '/') . '/items', rtrim($live, '/') . '/conflicts'], 10.0);
    check('two reads at once come back in the order they were asked for', isset($pair[0]['items']) && isset($pair[1]['conflicts']));
} catch (BoardUnreachable $error) {
    echo '  skip the two-at-once read: ' . $error->getMessage() . "\n";
}
try {
    board_get_many(['http://127.0.0.1:9/items', 'http://127.0.0.1:9/conflicts'], 0.3);
    check('a dead server raises BoardUnreachable for two reads as well', false);
} catch (BoardUnreachable) {
    check('a dead server raises BoardUnreachable for two reads as well', true);
}
check('no urls is no requests', board_get_many([], 1.0) === []);

echo "\ncache\n";
$cacheFile = sys_get_temp_dir() . '/turnover-board-test-' . bin2hex(random_bytes(4)) . '/board.json';
board_cache_write($cacheFile, $state);
$read = board_cache_read($cacheFile);
check('the last good board survives a write and a read', is_array($read) && count($read['items']) === 4);
@unlink($cacheFile);
@rmdir(dirname($cacheFile));
check('a missing cache reads as nothing rather than an error', board_cache_read($cacheFile) === null);


echo "\nsettling a decision from the board\n";
$decision = [
    'id' => '3f1c8a52-4b6d-4f0e-9a1c-2d5b7e8f9a01',
    'itemId' => 'b',
    'field' => 'note',
    'mine' => 'Late checkout',
    'theirs' => 'Bathroom floor still wet.',
    'actor' => 'Thabo',
    'createdAt' => '2026-12-24T07:20:00.000Z',
];
$withDecision = ['fetched_at' => '2026-12-24T09:42:00+02:00', 'items' => [room('b', 'Room 4', 'dirty', 'Thabo', 'Bathroom floor still wet.')], 'conflicts' => [$decision]];
$withButtons = board_page($withDecision, $config, $zone, null, null, '2026-12-24', null, 'a1b2c3');
check('a decision carries the two ways to settle it', contains($withButtons, 'name="resolution" value="mine"') && contains($withButtons, 'name="resolution" value="theirs"'));
check('the buttons say what they would do, not "mine" and "theirs"', contains($withButtons, 'Use what Thabo wrote'));
check('and the other one is the value the room already has', contains($withButtons, 'Keep what the room already says'));
check('the sentence above the buttons still quotes both values in full', contains($withButtons, 'the server holds &quot;Bathroom floor still wet.&quot;'));
$nameless = board_choices(['field' => 'note', 'mine' => 'a', 'theirs' => 'b']);
check('a decision with no name on it says the phone rather than nobody', $nameless['mine'] === 'Use what the phone wrote');
check('the form posts back to the board', contains($withButtons, 'method="post" action="index.php"'));
check('it carries the decision and the day', contains($withButtons, 'name="conflict" value="3f1c8a52-4b6d-4f0e-9a1c-2d5b7e8f9a01"') && contains($withButtons, 'name="day" value="2026-12-24"'));
check('and the value that says the form came from this board', contains($withButtons, 'name="token" value="a1b2c3"'));

$noToken = board_page($withDecision, $config, $zone, null, null, '2026-12-24');
check('a board that cannot write a token offers no button that would fail', !contains($noToken, 'name="resolution"'));

// A decision raised about another day's room. The board is the screen that is
// always on, so it says so rather than waiting for somebody to open that day.
$elsewhere = [
    'id' => '9a7b6c5d-4e3f-4a2b-8c1d-0e9f8a7b6c5d',
    'itemId' => 'not-on-this-page',
    'room' => 'Room 9',
    'serviceDate' => '2026-12-30',
    'field' => 'note',
    'mine' => 'Cot needed.',
    'theirs' => 'No cot.',
    'actor' => 'Lerato',
    'createdAt' => '2026-12-24T07:20:00.000Z',
];
$otherDay = board_page(['fetched_at' => '2026-12-24T09:42:00+02:00', 'items' => [room('b', 'Room 4', 'dirty', 'Thabo', '')], 'conflicts' => [$elsewhere]], $config, $zone, null, null, '2026-12-24', null, 'a1b2c3');
check('a decision about another day is still on the board', contains($otherDay, 'Room 9'));
check('and says which day that room is from', contains($otherDay, 'Room 9 (30 December)'));
check('and can be settled from here too', contains($otherDay, 'name="conflict" value="9a7b6c5d-4e3f-4a2b-8c1d-0e9f8a7b6c5d"'));
$unknownRoom = board_conflict_line(['id' => 'x', 'itemId' => 'gone', 'field' => 'note', 'mine' => 'a', 'theirs' => 'b', 'actor' => 'Nomsa', 'createdAt' => '2026-12-24T07:20:00.000Z'], [], $zone, new DateTimeImmutable('2026-12-24T12:00:00+02:00'));
check('a decision with no room name says a room rather than nothing', contains($unknownRoom, 'A room, note:'));

$removalButtons = board_choices($removal);
check('a removal offers letting the room go or keeping it', $removalButtons === ['mine' => 'Let the room go', 'theirs' => 'Keep the room']);

check('a settled decision says the phone version won', board_flash('settled-mine') === 'Settled. The room now says what the phone wrote.');
check('the other way says the server version stands', board_flash('settled-theirs') === 'Settled. The room keeps what the server already had.');
check('a decision somebody else settled first says so', contains(board_flash('gone'), 'already settled'));
check('a room that moved again says nothing was settled', contains(board_flash('moved'), 'nothing was settled'));
check('a refused change says nothing was settled', contains(board_flash('illegal'), 'nothing was settled'));
check('an unreachable server says nothing was settled', contains(board_flash('down'), 'nothing was settled'));
check('a stale form says nothing was settled', contains(board_flash('stale'), 'nothing was settled'));
check('a code nobody wrote says nothing at all', board_flash('something-else') === '');

$after = board_page($state, $config, $zone, null, null, '2026-12-24', board_flash('settled-mine'), 'a1b2c3');
check('what the desk just did is said under the count', contains($after, 'class="said">Settled. The room now says what the phone wrote.'));
check('a page with nothing to say carries no line', !contains($page, 'class="said"'));

$hostileSaid = board_page($state, $config, $zone, null, null, '2026-12-24', '<script>alert(1)</script>', 'a1b2c3');
check('a line passed in from outside cannot inject markup', !contains($hostileSaid, '<script>alert(1)</script>'));

echo "\nthe board's other write\n";
check('a room with no name never reaches the API', board_create_room('http://127.0.0.1:9', 0.2, '   ', '2026-12-24', 'Front desk', 'board') === 'stale');
check('a room with a name longer than a door sign is refused here', board_create_room('http://127.0.0.1:9', 0.2, str_repeat('x', 25), '2026-12-24', 'Front desk', 'board') === 'stale');
check('a day that is not a day is refused here', board_create_room('http://127.0.0.1:9', 0.2, 'Room 12', 'tomorrow', 'Front desk', 'board') === 'stale');
check('a server that is not there is said to be down', board_create_room('http://127.0.0.1:9', 0.2, 'Room 12', '2026-12-24', 'Front desk', 'board') === 'down');
$uuid = board_uuid();
check('the ids it makes are uuids the API will take', preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/', $uuid) === 1);
check('and no two are the same', $uuid !== board_uuid());
check('a room that was added says so', contains(board_flash('created'), 'Room added'));
check('a room already on the list says so', contains(board_flash('duplicate'), 'already on the list'));
check('a room the server would not take says so', contains(board_flash('refused'), 'would not take'));
check('a room with no name says so', contains(board_flash('empty-name'), 'needs a name'));

echo "\nthe board's one write\n";
check('a decision id that is not a uuid never reaches the API', board_resolve('http://127.0.0.1:9', 0.2, 'c1', 'mine', 'Front desk', 'board') === 'stale');
check('a resolution that is neither way is refused', board_resolve('http://127.0.0.1:9', 0.2, '3f1c8a52-4b6d-4f0e-9a1c-2d5b7e8f9a01', 'both', 'Front desk', 'board') === 'stale');
check('a server that is not there is said to be down', board_resolve('http://127.0.0.1:9', 0.2, '3f1c8a52-4b6d-4f0e-9a1c-2d5b7e8f9a01', 'mine', 'Front desk', 'board') === 'down');
echo "\nthe rooms somebody removed\n";
$removedState = [
    'fetched_at' => '2026-12-24T09:42:00+02:00',
    'items' => [room('a', 'Room 1', 'ready', 'Nomsa')],
    'conflicts' => [],
    'removed' => [
        [
            'id' => '3f1c8a52-4b6d-4f0e-9a1c-2d5b7e8f9a01',
            'kind' => 'housekeeping',
            'room' => 'Room 6',
            'serviceDate' => '2026-12-24',
            'removedAt' => '2026-12-24T07:10:00.000Z',
            'actor' => 'Thabo',
        ],
        [
            'id' => '3f1c8a52-4b6d-4f0e-9a1c-2d5b7e8f9a02',
            'kind' => 'housekeeping',
            'room' => 'Room 7',
            'serviceDate' => '2026-12-25',
            'removedAt' => '2026-12-24T07:12:00.000Z',
            'actor' => 'Thabo',
        ],
    ],
];
$removedPage = board_page($removedState, $config, $zone, null, null, '2026-12-24', null, 'a1b2c3');
check('a removed room is on the board with a way back', contains($removedPage, 'Room 6 was removed by Thabo') && contains($removedPage, 'Put it back'));
check('and the way back posts the room it belongs to', contains($removedPage, 'name="item" value="3f1c8a52-4b6d-4f0e-9a1c-2d5b7e8f9a01"'));
check('a removal from another day is not on this day', !contains($removedPage, 'Room 7 was removed'));
check('another day shows its own removal', contains(board_page($removedState, $config, $zone, null, null, '2026-12-25', null, 'a1b2c3'), 'Room 7 was removed'));
check('a board with no removals carries no section', !contains($page, 'class="removed"'));
check('a board from before the API answered this draws without the section', !contains(board_page(['items' => [room('a', 'Room 1', 'ready', 'Nomsa')], 'conflicts' => []], $config, $zone, null, null, '2026-12-24'), 'class="removed"'));
check('the section counts what it lists', contains($removedPage, '<h2>Removed<span>1</span></h2>'));
$onlyRemoved = $removedState;
$onlyRemoved['items'] = [];
check('a day whose only room was removed says so, not that it has no rooms yet', contains(board_page($onlyRemoved, $config, $zone, null, null, '2026-12-24', null, 'a1b2c3'), '1 room has been removed from this day'));
check('a day with nothing on it at all still says it has not started', contains($emptyDay, 'No rooms on this day yet.'));
$twoRemoved = $removedState;
$twoRemoved['removed'][] = [
    'id' => '3f1c8a52-4b6d-4f0e-9a1c-2d5b7e8f9a03',
    'kind' => 'maintenance',
    'room' => 'Room 8',
    'serviceDate' => '2026-12-24',
    'removedAt' => '2026-12-24T07:20:00.000Z',
    'actor' => 'Thabo',
];
$twoRemoved['items'] = [];
check('two removals are counted in the plural', contains(board_page($twoRemoved, $config, $zone, null, null, '2026-12-24', null, 'a1b2c3'), '2 rooms have been removed from this day'));
check('a removed room is not offered a way back without the form value', !contains(board_page($removedState, $config, $zone, null, null, '2026-12-24'), 'Put it back'));
check('a room that was put back says so', contains(board_flash('restored'), 'put back'));
check('a room the server would not put back says so', contains(board_flash('restore-refused'), 'would not put that room back'));
check('an id that is not a uuid never reaches the API', board_restore_room('http://127.0.0.1:9', 0.2, 'nope', 'Front desk', 'board') === 'stale');
check('a server that is not there is said to be down', board_restore_room('http://127.0.0.1:9', 0.2, '3f1c8a52-4b6d-4f0e-9a1c-2d5b7e8f9a01', 'Front desk', 'board') === 'down');
check('the removed rooms are asked for by day', board_removed_url('http://x', '2026-12-24', '2026-12-26') === 'http://x/removed?from=2026-12-24&to=2026-12-26');

echo "\n{$checks} checks, {$failures} failed\n";
exit($failures === 0 ? 0 : 1);
