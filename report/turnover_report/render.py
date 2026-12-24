"""The report as text a person reads, and the one line a quiet shift prints."""

from __future__ import annotations

from .model import Report
from .report import field_name

WEEKDAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")


def clock(moment) -> str:
    return moment.strftime("%H:%M")


def headline(report: Report) -> str:
    """One line for the log, whatever the shift looked like."""
    waiting = len(report.conflicts) + len(report.overdue)
    if report.is_quiet:
        return f"Turnover {report.day}: nothing changed, nothing waiting."
    if waiting == 0:
        count = len(report.changes)
        return f"Turnover {report.day}: {count} {'change' if count == 1 else 'changes'}, nothing waiting."
    return f"Turnover {report.day}: {waiting} {'thing needs' if waiting == 1 else 'things need'} a person."


def render(report: Report) -> str:
    """The full report. Only called when there is something to say."""
    day = report.generated_at.strftime("%Y-%m-%d")
    weekday = WEEKDAYS[report.generated_at.weekday()]
    lines = [f"# Shift handoff, {weekday} {day}", ""]
    lines.append(headline(report))
    lines.append("")

    if report.conflicts or report.overdue:
        lines.append("## Needs a person")
        lines.append("")
        for conflict in report.conflicts:
            if conflict.is_removal:
                lines.append(
                    f"- **{conflict.room}** was removed by {conflict.actor}, but {conflict.theirs}. "
                    f"Waiting since {clock(conflict.since)}."
                )
            else:
                lines.append(
                    f"- **{conflict.room}**, {field_name(conflict.field).lower()}: "
                    f"{conflict.actor} has \"{conflict.mine}\", the server has \"{conflict.theirs}\". "
                    f"Waiting since {clock(conflict.since)}."
                )
        for room in report.overdue:
            lines.append(f"- **{room.room}** is still dirty after checkout, assigned to {room.assignee}.")
        lines.append("")

    if report.changes:
        lines.append("## What changed")
        lines.append("")
        for change in report.changes:
            lines.append(
                f"- {clock(change.at)} · {change.room} · {field_name(change.field).lower()}: "
                f"\"{change.value}\" by {change.actor}"
            )
        lines.append("")

    if report.removals:
        lines.append("## Removed")
        lines.append("")
        for removal in report.removals:
            lines.append(f"- {clock(removal.at)} · {removal.room} removed by {removal.actor}")
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"
