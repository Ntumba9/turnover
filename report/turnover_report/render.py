"""The report as text a person reads, and the one line a quiet shift prints."""

from __future__ import annotations

from .model import Report
from .report import field_name

WEEKDAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")


def clock(moment) -> str:
    return moment.strftime("%H:%M")


def age(moment, now) -> str:
    """How long a room has been in this state, in words a manager would use."""
    seconds = (now - moment).total_seconds()
    if seconds < 60:
        return "just now"
    minutes = int(seconds // 60)
    if minutes < 60:
        return f"{minutes}m"
    hours = minutes // 60
    if hours < 24:
        return f"{hours}h"
    return f"{hours // 24}d"


MONTHS = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
]


def long_day(iso: str) -> str:
    """A date as a manager says it: 31 December."""
    year, month, day = (int(part) for part in iso.split("-"))
    return f"{day} {MONTHS[month - 1]}"


def headline(report: Report) -> str:
    """One line for the log, whatever the shift looked like."""
    waiting = len(report.conflicts) + len(report.overdue) + len(report.urgent)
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
            waited = age(room.since, report.generated_at)
            # "since 08:35 (just now)" says the same thing twice.
            how_long = "" if waited == "just now" else f" ({waited})"
            lines.append(
                f"- **{room.room}** is still dirty after checkout, assigned to {room.assignee}. "
                f"Dirty since {clock(room.since)}{how_long}."
            )
        lines.append("")

    if report.changes:
        lines.append("## What changed")
        lines.append("")
        for change in report.changes:
            field = field_name(change.field).lower()
            if change.reason in ("kept", "took"):
                # The desk settled a decision. Nobody typed this value, and a handoff
                # that says somebody did is a record that cannot be trusted.
                stands = "now stands" if change.reason == "took" else "still stands"
                lines.append(
                    f"- {clock(change.at)} · {change.room} · {change.actor} settled the {field}: "
                    f"\"{change.value}\" {stands}"
                )
                continue
            lines.append(
                f"- {clock(change.at)} · {change.room} · {field}: "
                f"\"{change.value}\" by {change.actor}"
            )
        lines.append("")

    if report.left_behind:
        for day in sorted({room.day for room in report.left_behind}):
            names = [room.room for room in report.left_behind if room.day == day]
            joined = names[0] if len(names) == 1 else ", ".join(names[:-1]) + " and " + names[-1]
            verb = "was" if len(names) == 1 else "were"
            lines.append(f"- {joined} {verb} not finished on {long_day(day)}, and still not finished.")
        lines.append("")

    if report.urgent:
        lines.append("## Urgent tickets")
        lines.append("")
        for ticket in report.urgent:
            lines.append(
                f"- **{ticket.room}** · {ticket.status.replace('_', ' ')}, assigned to {ticket.assignee}, "
                f"urgent since {clock(ticket.since)} ({age(ticket.since, report.generated_at)})"
            )
        lines.append("")

    if report.removals:
        lines.append("## Removed")
        lines.append("")
        for removal in report.removals:
            if removal.put_back_at is not None:
                lines.append(
                    f"- {clock(removal.at)} · {removal.room} removed by {removal.actor}, "
                    f"put back by {removal.put_back_actor} at {clock(removal.put_back_at)}"
                )
            else:
                lines.append(f"- {clock(removal.at)} · {removal.room} removed by {removal.actor}")
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"
