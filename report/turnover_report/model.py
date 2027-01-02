"""The shapes the sync API returns, and the report built from them."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime


@dataclass(frozen=True)
class FieldState:
    value: object
    rev: int
    actor: str
    updated_at: datetime


@dataclass(frozen=True)
class Item:
    id: str
    kind: str
    room: str
    service_date: str
    updated_at: datetime
    fields: dict[str, FieldState]

    def value(self, name: str) -> object:
        state = self.fields.get(name)
        return state.value if state else None

    def text(self, name: str) -> str:
        value = self.value(name)
        return "" if value is None else str(value)


@dataclass(frozen=True)
class Change:
    seq: int
    item_id: str
    field: str
    value: object
    rev: int
    actor: str
    at: datetime
    #: 'edit' for somebody writing a value; 'kept' or 'took' for a decision the desk
    #: settled from the board, in favour of the room's value or the phone's.
    reason: str = "edit"


@dataclass(frozen=True)
class Conflict:
    id: str
    item_id: str
    field: str
    mine: object
    theirs: object
    actor: str
    created_at: datetime

    @property
    def is_removal(self) -> bool:
        return self.field == "record"


@dataclass(frozen=True)
class ChangeLine:
    room: str
    kind: str
    field: str
    value: str
    actor: str
    at: datetime
    reason: str = "edit"


@dataclass(frozen=True)
class RemovalLine:
    room: str
    kind: str
    actor: str
    at: datetime
    #: A room removed by mistake and put back in the same shift is not a removal
    #: to report as one: the line says who brought it back and when.
    put_back_at: datetime | None = None
    put_back_actor: str = ""


@dataclass(frozen=True)
class OverdueRoom:
    room: str
    kind: str
    status: str
    assignee: str
    since: datetime
    #: For a room an earlier day left unfinished: which day it belongs to.
    day: str = ""


@dataclass(frozen=True)
class UrgentTicket:
    """A ticket somebody called urgent that is still open at handover."""

    room: str
    status: str
    assignee: str
    since: datetime


@dataclass(frozen=True)
class OpenConflict:
    room: str
    kind: str
    field: str
    mine: str
    theirs: str
    actor: str
    since: datetime

    @property
    def is_removal(self) -> bool:
        return self.field == "record"


@dataclass(frozen=True)
class Report:
    day: str
    generated_at: datetime
    changes: list[ChangeLine] = field(default_factory=list)
    removals: list[RemovalLine] = field(default_factory=list)
    conflicts: list[OpenConflict] = field(default_factory=list)
    overdue: list[OverdueRoom] = field(default_factory=list)
    urgent: list[UrgentTicket] = field(default_factory=list)
    #: Rooms an earlier day left unfinished. Named once, with their day, rather
    #: than reported as overdue every day afterwards.
    left_behind: list[OverdueRoom] = field(default_factory=list)

    @property
    def needs_a_person(self) -> bool:
        return bool(self.conflicts or self.overdue or self.urgent)

    @property
    def is_quiet(self) -> bool:
        """Nothing happened and nothing is waiting."""
        return not (self.changes or self.removals or self.conflicts or self.overdue or self.urgent or self.left_behind)
