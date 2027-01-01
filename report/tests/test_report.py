from __future__ import annotations

import sys
import unittest
from datetime import date, datetime, time
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from turnover_report.model import Change, Conflict, FieldState, Item  # noqa: E402
from turnover_report.report import build_report  # noqa: E402

TZ = ZoneInfo("Africa/Johannesburg")


def at(hour: int, minute: int = 0) -> datetime:
    return datetime(2026, 12, 24, hour, minute, tzinfo=TZ)


def item(room: str, status: str = "dirty", kind: str = "housekeeping", assignee: str | None = None) -> Item:
    return Item(
        id=f"id-{room}",
        kind=kind,
        room=room,
        service_date="2026-12-24",
        updated_at=at(6),
        fields={
            "status": FieldState(value=status, rev=1, actor="Nomsa", updated_at=at(6)),
            "assignee": FieldState(value=assignee, rev=1, actor="Nomsa", updated_at=at(6)),
            "note": FieldState(value="", rev=1, actor="Nomsa", updated_at=at(6)),
        },
    )


def change(room_id: str, field: str, value: object, hour: int, actor: str = "Nomsa") -> Change:
    return Change(seq=hour, item_id=room_id, field=field, value=value, rev=2, actor=actor, at=at(hour))


class BuildReportTest(unittest.TestCase):
    def build(self, **overrides):
        settings = dict(
            items=[item("Room 4")],
            changes=[],
            conflicts=[],
            day=date(2026, 12, 24),
            now=at(18),
            tz=TZ,
            checkout=time(11, 0),
        )
        settings.update(overrides)
        return build_report(**settings)

    def test_a_quiet_shift_says_nothing_and_needs_nobody(self):
        report = self.build(items=[item("Room 4", status="inspected")], now=at(9))
        self.assertTrue(report.is_quiet)
        self.assertFalse(report.needs_a_person)

    def test_only_todays_changes_are_in_todays_report(self):
        yesterday = Change(seq=1, item_id="id-Room 4", field="note", value="old", rev=2, actor="Nomsa",
                           at=datetime(2026, 12, 23, 20, 0, tzinfo=TZ))
        report = self.build(changes=[yesterday, change("id-Room 4", "note", "Wet floor", 9)])
        self.assertEqual([line.value for line in report.changes], ["Wet floor"])

    def test_an_open_conflict_needs_a_person(self):
        conflict = Conflict(id="c1", item_id="id-Room 4", field="note", mine="Mine", theirs="Theirs",
                            actor="Thabo", created_at=at(10))
        report = self.build(conflicts=[conflict])
        self.assertTrue(report.needs_a_person)
        self.assertEqual(report.conflicts[0].room, "Room 4")
        self.assertEqual(report.conflicts[0].mine, "Mine")

    def test_a_removal_conflict_reads_as_a_removal(self):
        conflict = Conflict(
            id="c2",
            item_id="id-Room 4",
            field="record",
            mine={"delete": True},
            theirs={"changed": [{"field": "note", "actor": "Thabo"}]},
            actor="Nomsa",
            created_at=at(10),
        )
        report = self.build(conflicts=[conflict])
        self.assertTrue(report.conflicts[0].is_removal)
        self.assertIn("Note changed by Thabo", report.conflicts[0].theirs)

    def test_a_dirty_room_is_overdue_only_after_checkout(self):
        early = self.build(items=[item("Room 4")], now=at(9))
        self.assertEqual(early.overdue, [])
        late = self.build(items=[item("Room 4")], now=at(15))
        self.assertEqual([room.room for room in late.overdue], ["Room 4"])
        self.assertEqual(late.overdue[0].assignee, "nobody")
        # When it went dirty, so the report can say how long it has been sitting.
        self.assertEqual(late.overdue[0].since, at(6))

    def test_a_cleaned_room_is_not_overdue_and_neither_is_a_ticket(self):
        report = self.build(
            items=[item("Room 4", status="ready"), item("Room 2", status="open", kind="maintenance")],
            now=at(15),
        )
        self.assertEqual(report.overdue, [])

    def test_a_tombstone_becomes_a_removal_line_and_its_old_writes_are_dropped(self):
        removed = item("Room 6")
        tombstone = Change(seq=9, item_id="id-Room 6", field="record", value={"deleted": True}, rev=0,
                           actor="Thabo", at=at(12))
        stray = change("id-Room 6", "note", "Late note", 13, actor="Nomas")
        report = self.build(items=[item("Room 4")], changes=[tombstone, stray], item_lookup={"id-Room 6": removed})
        self.assertEqual([line.room for line in report.removals], ["Room 6"])
        self.assertEqual(report.changes, [])

    def test_a_room_an_earlier_day_left_unfinished_is_named_once_with_its_day(self):
        yesterday = Item(
            id="id-Room 11",
            kind="housekeeping",
            room="Room 11",
            service_date="2026-12-23",
            updated_at=at(6),
            fields={
                "status": FieldState(value="dirty", rev=1, actor="Nomsa", updated_at=at(9)),
                "assignee": FieldState(value="Nomsa", rev=1, actor="Nomsa", updated_at=at(9)),
                "note": FieldState(value="", rev=1, actor="Nomsa", updated_at=at(9)),
            },
        )
        today = item("Room 4", status="dirty")
        report = self.build(items=[yesterday, today], changes=[])
        self.assertEqual([room.room for room in report.overdue], ["Room 4"], "today's rooms are the shift's work")
        self.assertEqual([room.room for room in report.left_behind], ["Room 11"])

        from turnover_report.render import render

        text = render(report)
        self.assertIn("Room 11 was not finished on 23 December", text)
        self.assertIn("Room 4", text)

    def test_an_urgent_ticket_still_open_is_named_at_handover(self):
        urgent = Item(
            id="id-Room 2",
            kind="maintenance",
            room="Room 2",
            service_date="2026-12-24",
            updated_at=at(6),
            fields={
                "status": FieldState(value="open", rev=1, actor="Nomsa", updated_at=at(9)),
                "assignee": FieldState(value=None, rev=1, actor="Nomsa", updated_at=at(9)),
                "priority": FieldState(value="urgent", rev=1, actor="Nomsa", updated_at=at(9)),
                "note": FieldState(value="Ceiling coming down.", rev=1, actor="Nomsa", updated_at=at(9)),
            },
        )
        finished = Item(
            id="id-Room 3",
            kind="maintenance",
            room="Room 3",
            service_date="2026-12-24",
            updated_at=at(6),
            fields={
                "status": FieldState(value="done", rev=2, actor="Nomsa", updated_at=at(11)),
                "priority": FieldState(value="urgent", rev=1, actor="Nomsa", updated_at=at(9)),
                "note": FieldState(value="Fixed.", rev=1, actor="Nomsa", updated_at=at(9)),
            },
        )
        report = self.build(items=[urgent, finished], changes=[])
        self.assertEqual([ticket.room for ticket in report.urgent], ["Room 2"], "a finished urgent ticket is not waiting for anybody")
        self.assertTrue(report.needs_a_person)

        from turnover_report.render import render

        text = render(report)
        self.assertIn("## Urgent tickets", text)
        self.assertIn("Room 2", text)
        self.assertIn("urgent since 09:00", text)
        self.assertNotIn("Room 3", text)

        from turnover_report.render import headline

        self.assertIn("1 thing needs a person", headline(report), "an urgent ticket counts as something needing a person")

    def test_a_room_removed_and_put_back_in_the_same_shift_is_not_reported_as_gone(self):
        back = item("Room 6")
        tombstone = Change(
            seq=9,
            item_id="id-Room 6",
            field="record",
            value={"deleted": True, "room": "Room 6", "kind": "housekeeping"},
            rev=0,
            actor="Thabo",
            at=at(12),
        )
        restore = Change(
            seq=12,
            item_id="id-Room 6",
            field="record",
            value={"deleted": False, "room": "Room 6", "kind": "housekeeping"},
            rev=0,
            actor="Nomsa",
            at=at(13),
        )
        report = self.build(items=[item("Room 4"), back], changes=[tombstone, restore], item_lookup={"id-Room 6": back})
        self.assertEqual(len(report.removals), 1)
        self.assertEqual(report.removals[0].put_back_at, at(13))
        self.assertEqual(report.removals[0].put_back_actor, "Nomsa")

        from turnover_report.render import render

        text = render(report)
        self.assertIn("Room 6 removed by Thabo", text)
        self.assertIn("put back by Nomsa at 13:00", text)

    def test_a_tombstone_names_the_room_it_removed(self):
        tombstone = Change(
            seq=9,
            item_id="id-Room 6",
            field="record",
            value={"deleted": True, "room": "Room 6", "kind": "housekeeping"},
            rev=0,
            actor="Thabo",
            at=at(12),
        )
        report = self.build(items=[item("Room 4")], changes=[tombstone])
        self.assertEqual([line.room for line in report.removals], ["Room 6"])

    def test_removals_and_changes_are_ordered_by_time(self):
        report = self.build(
            changes=[change("id-Room 4", "note", "Second", 14), change("id-Room 4", "status", "cleaning", 9)],
        )
        self.assertEqual([line.field for line in report.changes], ["status", "note"])


if __name__ == "__main__":
    unittest.main()
