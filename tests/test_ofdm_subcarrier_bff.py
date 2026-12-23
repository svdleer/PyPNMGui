"""BFF tests for the DS OFDM subcarrier route and its role gate. No database or PyPNM API is contacted."""
from __future__ import annotations

import os
import sys
from pathlib import Path
from typing import Any

import pytest

os.environ.setdefault("AUTH_DB_HOST", "127.0.0.1")
os.environ.setdefault("AUTH_DB_USER", "test")
os.environ.setdefault("AUTH_DB_PASSWORD", "test")
os.environ.setdefault("AUTH_DB_NAME", "test")
os.environ["PYPNM_API_BASE"] = "http://pypnm.test/api"
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

from flask import Flask  # noqa: E402

from app.core import feature_flags  # noqa: E402
from app.routes import data_routes  # noqa: E402

URL = "http://pypnm.test/api/admin/ofdm-subcarrier/modem"
ROUTE = "/api/admin/ofdm-subcarrier/modem"


class FakeResponse:
    def __init__(self, body: Any = None, status: int = 200) -> None:
        self._body = {"success": True} if body is None else body
        self.status_code = status
        self.content = b"x"

    def json(self) -> Any:
        return self._body


@pytest.fixture
def env(monkeypatch: pytest.MonkeyPatch):
    app = Flask(__name__)
    app.secret_key = "test"
    app.register_blueprint(data_routes.api_bp, url_prefix="/api")
    calls: list[dict[str, Any]] = []
    state = {"users_enabled": False, "response": FakeResponse()}

    def fake_request(method, url, json=None, params=None, **kwargs):
        calls.append({"method": method, "url": url, "json": json, "timeout": kwargs.get("timeout")})
        return state["response"]

    monkeypatch.setattr(data_routes.requests, "request", fake_request)
    monkeypatch.setattr(feature_flags, "is_dynamic_iuc_users_enabled", lambda: state["users_enabled"])

    def client(role: str | None):
        test_client = app.test_client()
        if role:
            with test_client.session_transaction() as session:
                session["role"] = role
        return test_client
    return client, calls, state


@pytest.mark.parametrize("role", [None, "viewer", "user"])
def test_only_admin_by_default(env, role) -> None:
    client, calls, _ = env
    assert client(role).post(ROUTE, json={"mac_address": "aa:bb:cc:dd:ee:ff"}).status_code == 403
    assert calls == []


def test_user_allowed_when_toggle_on_viewer_never(env) -> None:
    client, calls, state = env
    state["users_enabled"] = True
    assert client("user").post(ROUTE, json={"mac_address": "d4:50:39:f4:1c:07"}).status_code == 200
    assert client("viewer").post(ROUTE, json={"mac_address": "d4:50:39:f4:1c:07"}).status_code == 403
    assert len(calls) == 1


@pytest.mark.parametrize("mac", ["", "nope", "d4:50:39:f4:1c", "d4:50:39:f4:1c:07;ls"])
def test_invalid_mac_rejected(env, mac) -> None:
    client, calls, _ = env
    assert client("admin").post(ROUTE, json={"mac_address": mac}).status_code == 400
    assert calls == []


def test_payload_is_sanitised_and_forwarded(env) -> None:
    client, calls, _ = env
    body = {"mac_address": "d4:50:39:f4:1c:07", "render": 1, "include_raw": True,
            "current_profiles": {"33": 2, "x": 1, "300": 1, "34": "bad", "35": 999, "36": "0"}}
    assert client("admin").post(ROUTE, json=body).status_code == 200
    assert calls == [{"method": "POST", "url": URL, "timeout": 150,
                      "json": {"mac_address": "d4:50:39:f4:1c:07", "render": True,
                               "current_profiles": {33: 2, 36: 0}}}]
