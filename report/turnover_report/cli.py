"""The job itself: read the API, write the handoff, say what it found.

Exit status is the contract for a scheduler:
    0  the report was written, or there was nothing to say
    1  the report was written and something in it needs a person
    2  no report could be built (bad config, or the API did not answer)
"""

from __future__ import annotations

import argparse
import json
import os
import smtplib
import sys
import tempfile
from dataclasses import dataclass
from datetime import date, datetime, time
from email.message import EmailMessage
from pathlib import Path
from typing import Any, Sequence
from zoneinfo import ZoneInfo

from .api import ApiError, ApiUnreachable, Client
from .model import Item, Report
from .render import headline, render
from .report import build_report

EXIT_OK = 0
EXIT_NEEDS_A_PERSON = 1
EXIT_FAILED = 2


@dataclass(frozen=True)
class Config:
    api: str
    timezone: str
    checkout: time
    out: Path
    email_enabled: bool
    email: dict[str, Any]


class ConfigError(Exception):
    pass


def load_config(path: Path) -> Config:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as error:
        raise ConfigError(f"no config at {path}") from error
    except json.JSONDecodeError as error:
        raise ConfigError(f"{path} is not valid JSON: {error}") from error
    if not isinstance(raw, dict):
        raise ConfigError(f"{path} must hold a JSON object")

    api = raw.get("api", "http://localhost:4000")
    if not isinstance(api, str) or not api.startswith(("http://", "https://")):
        raise ConfigError("api must be an http or https URL")

    timezone = raw.get("timezone", "Africa/Johannesburg")
    try:
        ZoneInfo(timezone)
    except Exception as error:  # noqa: BLE001 - the message is the point
        raise ConfigError(f"unknown timezone {timezone!r}") from error

    checkout_raw = raw.get("checkout", "11:00")
    try:
        hours, minutes = (int(part) for part in str(checkout_raw).split(":", 1))
        checkout = time(hour=hours, minute=minutes)
    except (ValueError, TypeError) as error:
        raise ConfigError(f"checkout must look like 11:00, got {checkout_raw!r}") from error

    out = Path(str(raw.get("out", "report/out/shift.md")))
    email = raw.get("email") or {}
    if not isinstance(email, dict):
        raise ConfigError("email must be an object")
    return Config(
        api=api,
        timezone=timezone,
        checkout=checkout,
        out=out,
        email_enabled=bool(email.get("enabled", False)),
        email=email,
    )


def write_atomically(path: Path, body: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    handle, temporary = tempfile.mkstemp(dir=str(path.parent), prefix=".shift-", suffix=".tmp")
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as stream:
            stream.write(body)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def send_email(config: Config, report: Report, body: str, sender: smtplib.SMTP | None = None) -> str:
    """Sends the handoff, but only when the config says so. Off by default."""
    if not config.email_enabled:
        return "sending is off (email.enabled is false); nothing was sent"
    recipients = config.email.get("to") or []
    if not recipients:
        raise ConfigError("email.enabled is true but email.to is empty")
    message = EmailMessage()
    message["Subject"] = headline(report)
    message["From"] = str(config.email.get("from", ""))
    message["To"] = ", ".join(str(address) for address in recipients)
    message.set_content(body)

    client = sender or smtplib.SMTP(
        host=str(config.email.get("host", "localhost")),
        port=int(config.email.get("port", 587)),
        timeout=20,
    )
    with client as connection:
        if config.email.get("starttls", True) and hasattr(connection, "starttls"):
            connection.starttls()
        username_env = str(config.email.get("username_env", ""))
        password_env = str(config.email.get("password_env", ""))
        if username_env and password_env:
            connection.login(os.environ.get(username_env, ""), os.environ.get(password_env, ""))
        connection.send_message(message)
    return f"sent to {', '.join(str(address) for address in recipients)}"


def run(argv: Sequence[str] | None = None, *, sender: smtplib.SMTP | None = None) -> int:
    parser = argparse.ArgumentParser(prog="turnover-report", description="End-of-shift handoff from the Turnover API.")
    parser.add_argument("--config", type=Path, default=Path("report/config.json"), help="path to the JSON config")
    parser.add_argument("--date", help="the shift's day, YYYY-MM-DD (default: today where the lodge is)")
    parser.add_argument("--out", type=Path, help="override the report path")
    parser.add_argument("--api", help="override the API base URL")
    parser.add_argument("--send", action="store_true", help="send the handoff by email if the config allows it")
    parser.add_argument("--quiet", action="store_true", help="print nothing unless something needs a person")
    args = parser.parse_args(argv)

    try:
        config = load_config(args.config)
    except ConfigError as error:
        print(f"turnover-report: {error}", file=sys.stderr)
        return EXIT_FAILED

    zone = ZoneInfo(config.timezone)
    now = datetime.now(tz=zone)
    day = date.fromisoformat(args.date) if args.date else now.date()
    client = Client(args.api or config.api)

    try:
        items = client.items()
        conflicts = client.conflicts(open_only=True)
        changes = list(client.changes())
        removed: dict[str, Item] = {}
        for conflict in conflicts:
            if conflict.item_id in {item.id for item in items}:
                continue
            found = client.item(conflict.item_id)
            if found is not None:
                removed[found.id] = found
        report = build_report(
            items=items,
            changes=changes,
            conflicts=conflicts,
            day=day,
            now=now,
            tz=zone,
            checkout=config.checkout,
            item_lookup=removed,
        )
    except ApiUnreachable as error:
        print(f"turnover-report: the API did not answer, so there is no report: {error}", file=sys.stderr)
        return EXIT_FAILED
    except ApiError as error:
        print(f"turnover-report: the API answered badly, so there is no report: {error}", file=sys.stderr)
        return EXIT_FAILED

    if report.is_quiet:
        if not args.quiet:
            print(headline(report))
        return EXIT_OK

    body = render(report)
    destination = args.out or config.out
    write_atomically(destination, body)

    if args.send:
        try:
            print(send_email(config, report, body, sender=sender))
        except (ConfigError, OSError, smtplib.SMTPException) as error:
            print(f"turnover-report: could not send: {error}", file=sys.stderr)
            return EXIT_FAILED

    if not args.quiet or report.needs_a_person:
        print(headline(report))
        print(f"written to {destination}")
    return EXIT_NEEDS_A_PERSON if report.needs_a_person else EXIT_OK


def main() -> None:
    raise SystemExit(run())


if __name__ == "__main__":
    main()
