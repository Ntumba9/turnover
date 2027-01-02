"""A small client for the Turnover sync API, with the shapes it returns."""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from datetime import datetime
from typing import Any, Iterable

from .model import Change, Conflict, FieldState, Item


class ApiUnreachable(Exception):
    """The API did not answer. The report cannot be built from a guess."""


class ApiError(Exception):
    """The API answered with something other than a successful status."""


def _parse_time(value: object) -> datetime:
    if not isinstance(value, str):
        raise ApiError(f"expected a timestamp, got {value!r}")
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


class Client:
    def __init__(self, base_url: str, timeout: float = 10.0) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout

    def _get(self, path: str) -> dict[str, Any]:
        request = urllib.request.Request(f"{self.base_url}{path}", headers={"accept": "application/json"})
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                payload = response.read()
        except urllib.error.HTTPError as error:
            raise ApiError(f"{path} answered {error.code}") from error
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            raise ApiUnreachable(f"{self.base_url}{path}: {error}") from error
        try:
            body = json.loads(payload)
        except json.JSONDecodeError as error:
            raise ApiError(f"{path} did not return JSON") from error
        if not isinstance(body, dict):
            raise ApiError(f"{path} did not return an object")
        return body

    def items(self) -> list[Item]:
        body = self._get("/items")
        items = body.get("items")
        if not isinstance(items, list):
            raise ApiError("/items did not return a list")
        return [self._item(entry) for entry in items]

    def item(self, item_id: str) -> Item | None:
        try:
            body = self._get(f"/items/{item_id}")
        except ApiError:
            return None
        entry = body.get("item")
        return self._item(entry) if isinstance(entry, dict) else None

    @staticmethod
    def _item(entry: dict[str, Any]) -> Item:
        fields: dict[str, FieldState] = {}
        for name, state in (entry.get("fields") or {}).items():
            if not isinstance(state, dict):
                continue
            fields[name] = FieldState(
                value=state.get("value"),
                rev=int(state.get("rev", 0)),
                actor=str(state.get("actor", "")),
                updated_at=_parse_time(state.get("updatedAt")),
            )
        return Item(
            id=str(entry.get("id")),
            kind=str(entry.get("kind")),
            room=str(entry.get("room")),
            service_date=str(entry.get("serviceDate")),
            updated_at=_parse_time(entry.get("updatedAt")),
            fields=fields,
        )

    def conflicts(self, open_only: bool = True) -> list[Conflict]:
        suffix = "" if open_only else "?open=false"
        body = self._get(f"/conflicts{suffix}")
        entries = body.get("conflicts")
        if not isinstance(entries, list):
            raise ApiError("/conflicts did not return a list")
        conflicts: list[Conflict] = []
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            if entry.get("resolvedAt"):
                continue
            conflicts.append(
                Conflict(
                    id=str(entry.get("id")),
                    item_id=str(entry.get("itemId")),
                    field=str(entry.get("field")),
                    mine=entry.get("mine"),
                    theirs=entry.get("theirs"),
                    actor=str(entry.get("actor", "")),
                    created_at=_parse_time(entry.get("createdAt")),
                )
            )
        return conflicts

    def changes(self, page_size: int = 200, limit: int | None = None) -> Iterable[Change]:
        """Every change on the server, oldest first, page by page."""
        cursor = 0
        seen = 0
        while True:
            body = self._get(f"/changes?cursor={cursor}&limit={page_size}")
            entries = body.get("changes")
            if not isinstance(entries, list):
                raise ApiError("/changes did not return a list")
            for entry in entries:
                yield Change(
                    seq=int(entry.get("seq", 0)),
                    item_id=str(entry.get("itemId")),
                    field=str(entry.get("field")),
                    value=entry.get("value"),
                    rev=int(entry.get("rev", 0)),
                    actor=str(entry.get("actor", "")),
                    at=_parse_time(entry.get("at")),
                    reason=str(entry.get("reason", "edit")),
                )
                seen += 1
                if limit is not None and seen >= limit:
                    return
            cursor = int(body.get("cursor", cursor))
            if not body.get("hasMore") or not entries:
                return
