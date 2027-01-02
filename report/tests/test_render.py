from __future__ import annotations

import sys
import unittest
from datetime import date, datetime, time
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from turnover_report.model import FieldState, Item, OverdueRoom, Report  # noqa: E402
from turnover_report.render import age, render  # noqa: E402
from turnover_report.report import build_report  # noqa: E402

TZ = ZoneInfo("Africa/Johannesburg")


def at(hour: int, minute: int = 0) -> datetime:
    return datetime(2026, 12, 24, hour, minute, tzinfo=TZ)


def dirty_since(hour: int, minute: int = 0) -> Item:
    return Item(
        id="id-Room 6",
        kind="housekeeping",
        room="Room 6",
        service_date="2026-12-24",
        updated_at=at(6),
        fields={
            "status": FieldState(value="dirty", rev=1, actor="Nomsa", updated_at=at(hour, minute)),
            "assignee": FieldState(value="Nomsa", rev=1, actor="Nomsa", updated_at=at(6)),
        },
    )


class RenderTest(unittest.TestCase):
    def test_an_overdue_room_says_how_long_it_has_been_dirty(self):
        report = build_report(
            items=[dirty_since(7, 15)],
            changes=[],
            conflicts=[],
            day=date(2026, 12, 24),
            now=at(15, 30),
            tz=TZ,
            checkout=time(11),
        )
        text = render(report)
        self.assertIn("Room 6", text)
        self.assertIn("Dirty since 07:15 (8h)", text)
        self.assertIn("assigned to Nomsa", text)

    def test_a_room_dirty_for_less_than_an_hour_says_minutes(self):
        report = Report(
            day="2026-12-24",
            generated_at=at(15, 30),
            overdue=[OverdueRoom(room="Room 6", kind="housekeeping", status="dirty", assignee="nobody", since=at(15, 5))],
        )
        self.assertIn("Dirty since 15:05 (25m)", render(report))

    def test_a_room_dirty_over_a_day_says_days(self):
        self.assertEqual(age(at(9), datetime(2026, 12, 25, 12, 0, tzinfo=TZ)), "1d")

    def test_a_room_dirty_a_moment_ago_says_just_now(self):
        self.assertEqual(age(datetime(2026, 12, 24, 15, 29, 30, tzinfo=TZ), at(15, 30)), "just now")

    def test_a_room_dirty_a_moment_ago_does_not_say_it_twice(self):
        report = Report(
            day="2026-12-24",
            generated_at=at(15, 30),
            overdue=[OverdueRoom(room="Room 6", kind="housekeeping", status="dirty", assignee="nobody", since=at(15, 30))],
        )
        text = render(report)
        self.assertIn("Dirty since 15:30.", text)
        self.assertNotIn("just now", text)


if __name__ == "__main__":
    unittest.main()


class SettledDecisionTest(unittest.TestCase):
    def test_a_settled_decision_does_not_read_as_somebody_writing_it(self):
        from turnover_report.model import Change

        room = Item(
            id="id-Room 6",
            kind="housekeeping",
            room="Room 6",
            service_date="2026-12-24",
            updated_at=at(9),
            fields={"status": FieldState(value="dirty", rev=2, actor="Nomsa", updated_at=at(6))},
        )
        kept = Change(
            seq=1,
            item_id="id-Room 6",
            field="note",
            value="Guest checked out early.",
            rev=3,
            actor="Front desk",
            at=at(9),
            reason="kept",
        )
        took = Change(
            seq=2,
            item_id="id-Room 6",
            field="note",
            value="Guest left a bag.",
            rev=4,
            actor="Front desk",
            at=at(10),
            reason="took",
        )
        report = build_report(
            items=[room],
            changes=[kept, took],
            conflicts=[],
            day=date(2026, 12, 24),
            now=at(15, 30),
            tz=TZ,
            checkout=time(11),
        )
        text = render(report)
        self.assertIn('Front desk settled the note: "Guest checked out early." still stands', text)
        self.assertIn('Front desk settled the note: "Guest left a bag." now stands', text)
        self.assertNotIn('"Guest left a bag." by Front desk', text)
