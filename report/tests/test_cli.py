from __future__ import annotations

import io
import json
import sys
import tempfile
import threading
import unittest
from contextlib import redirect_stderr, redirect_stdout
from datetime import date
from email.message import EmailMessage
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from turnover_report.cli import EXIT_FAILED, EXIT_NEEDS_A_PERSON, EXIT_OK, run  # noqa: E402

ITEMS = {
    "items": [
        {
            "id": "room-4",
            "kind": "housekeeping",
            "room": "Room 4",
            "serviceDate": "2026-12-24",
            "updatedAt": "2026-12-24T06:00:00.000Z",
            "fields": {
                "status": {"value": "dirty", "rev": 1, "actor": "Nomsa", "updatedAt": "2026-12-24T06:00:00.000Z"},
                "assignee": {"value": None, "rev": 1, "actor": "Nomsa", "updatedAt": "2026-12-24T06:00:00.000Z"},
                "note": {"value": "", "rev": 1, "actor": "Nomsa", "updatedAt": "2026-12-24T06:00:00.000Z"},
            },
        }
    ]
}

CHANGES = {
    "changes": [
        {
            "seq": 4,
            "itemId": "room-4",
            "field": "note",
            "value": "Bathroom floor still wet",
            "rev": 2,
            "actor": "Nomsa",
            "deviceId": "phone-housekeeping",
            "at": "2026-12-24T07:15:00.000Z",
        }
    ],
    "cursor": 4,
    "hasMore": False,
}

CONFLICT = {
    "conflicts": [
        {
            "id": "c1",
            "itemId": "room-4",
            "field": "note",
            "mine": "Late checkout",
            "theirs": "Bathroom floor still wet",
            "baseRev": 1,
            "currentRev": 2,
            "actor": "Thabo",
            "deviceId": "phone-front-desk",
            "createdAt": "2026-12-24T07:20:00.000Z",
            "resolvedAt": None,
            "resolution": None,
        }
    ]
}


class FakeApi(BaseHTTPRequestHandler):
    payloads: dict = {}

    def do_GET(self):  # noqa: N802 - the base class names it
        path = self.path.split("?")[0]
        body = self.payloads.get(path)
        if body is None:
            self.send_response(404)
            self.end_headers()
            self.wfile.write(b'{"error":"no such route"}')
            return
        encoded = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def log_message(self, *args):
        return


class FakeSmtp:
    def __init__(self):
        self.sent = []

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return None

    def starttls(self):
        return None

    def login(self, user, password):
        return None

    def send_message(self, message):
        self.sent.append(message)


class CliTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)
        FakeApi.payloads = {"/items": ITEMS, "/conflicts": {"conflicts": []}, "/changes": CHANGES}
        self.server = HTTPServer(("127.0.0.1", 0), FakeApi)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.api = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.out = self.root / "out" / "shift.md"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.directory.cleanup()

    def config(self, **overrides):
        body = {
            "api": self.api,
            "timezone": "Africa/Johannesburg",
            "checkout": "00:00",
            "out": str(self.out),
            "email": {"enabled": False},
        }
        body.update(overrides)
        path = self.root / "config.json"
        path.write_text(json.dumps(body), encoding="utf-8")
        return path

    def call(self, *argv, sender=None):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = run(["--config", str(self.config()), "--date", date(2026, 12, 24).isoformat()] + list(argv), sender=sender)
        return code, out.getvalue(), err.getvalue()

    def test_a_shift_with_changes_writes_the_handoff_and_exits_zero(self):
        FakeApi.payloads["/items"] = {
            "items": [
                {
                    **ITEMS["items"][0],
                    "fields": {
                        **ITEMS["items"][0]["fields"],
                        "status": {"value": "ready", "rev": 3, "actor": "Nomsa", "updatedAt": "2026-12-24T07:30:00.000Z"},
                    },
                }
            ]
        }
        code, out, _ = self.call()
        self.assertEqual(code, EXIT_OK)
        self.assertTrue(self.out.exists())
        body = self.out.read_text(encoding="utf-8")
        self.assertIn("Bathroom floor still wet", body)
        self.assertIn("by Nomsa", body)
        self.assertNotIn("Needs a person", body)
        self.assertIn("written to", out)

    def test_an_open_conflict_makes_the_job_exit_one(self):
        FakeApi.payloads["/conflicts"] = CONFLICT
        code, out, _ = self.call()
        self.assertEqual(code, EXIT_NEEDS_A_PERSON)
        body = self.out.read_text(encoding="utf-8")
        self.assertIn("Needs a person", body)
        self.assertIn("Thabo has", body)
        self.assertIn("need a person", out)

    def test_nothing_changed_and_nothing_waiting_writes_no_file(self):
        FakeApi.payloads["/changes"] = {"changes": [], "cursor": 0, "hasMore": False}
        FakeApi.payloads["/items"] = {
            "items": [
                {
                    **ITEMS["items"][0],
                    "fields": {
                        **ITEMS["items"][0]["fields"],
                        "status": {"value": "inspected", "rev": 3, "actor": "Nomsa", "updatedAt": "2026-12-24T07:30:00.000Z"},
                    },
                }
            ]
        }
        code, out, _ = self.call()
        self.assertEqual(code, EXIT_OK)
        self.assertFalse(self.out.exists(), "a quiet shift leaves no file behind")
        self.assertIn("nothing changed", out)

    def test_an_unreachable_api_exits_two_and_writes_nothing(self):
        code, _, err = self.call("--api", "http://127.0.0.1:9")
        self.assertEqual(code, EXIT_FAILED)
        self.assertFalse(self.out.exists())
        self.assertIn("no report", err)

    def test_a_missing_config_exits_two(self):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = run(["--config", str(self.root / "absent.json")])
        self.assertEqual(code, EXIT_FAILED)
        self.assertIn("no config", err.getvalue())

    def test_sending_is_off_by_default_and_says_so(self):
        FakeApi.payloads["/conflicts"] = CONFLICT
        sender = FakeSmtp()
        code, out, _ = self.call("--send", sender=sender)
        self.assertEqual(code, EXIT_NEEDS_A_PERSON)
        self.assertIn("sending is off", out)
        self.assertEqual(sender.sent, [])

    def test_sending_when_switched_on_sends_the_handoff(self):
        FakeApi.payloads["/conflicts"] = CONFLICT
        sender = FakeSmtp()
        out, err = io.StringIO(), io.StringIO()
        path = self.config(
            email={"enabled": True, "to": ["manager@example.test"], "from": "turnover@example.test", "host": "example.test"}
        )
        with redirect_stdout(out), redirect_stderr(err):
            code = run(["--config", str(path), "--date", "2026-12-24", "--send"], sender=sender)
        self.assertEqual(code, EXIT_NEEDS_A_PERSON)
        self.assertEqual(len(sender.sent), 1)
        self.assertEqual(sender.sent[0]["To"], "manager@example.test")
        self.assertIn("need a person", sender.sent[0]["Subject"])
        self.assertIn("Needs a person", sender.sent[0].get_content())


if __name__ == "__main__":
    unittest.main()
