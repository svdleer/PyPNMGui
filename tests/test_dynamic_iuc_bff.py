"""BFF tests for the Dynamic IUC route and its role gate. No database or PyPNM API is contacted."""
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

URL = "http://pypnm.test/api/admin/dynamic-iuc/modem"
ROUTE = "/api/admin/dynamic-iuc/modem"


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


def test_admin_is_allowed_and_request_is_proxied(env) -> None:
    client, calls, _ = env
    response = client("admin").post(ROUTE, json={"mac_address": "d4:50:39:f4:1c:07", "render": True, "include_raw": True, "x": 1})
    assert response.status_code == 200
    # only the two supported fields reach the API; raw diagnostics cannot be requested from the browser
    assert calls == [{"method": "POST", "url": URL, "json": {"mac_address": "d4:50:39:f4:1c:07", "render": True}, "timeout": 150}]


def test_user_role_is_allowed_once_an_admin_enables_it(env) -> None:
    client, calls, state = env
    assert client("user").post(ROUTE, json={"mac_address": "d4:50:39:f4:1c:07"}).status_code == 403
    state["users_enabled"] = True
    assert client("user").post(ROUTE, json={"mac_address": "d4:50:39:f4:1c:07"}).status_code == 200
    assert len(calls) == 1
    # a viewer never gets in, whatever the switch says
    assert client("viewer").post(ROUTE, json={"mac_address": "d4:50:39:f4:1c:07"}).status_code == 403


@pytest.mark.parametrize("mac", ["", "nonsense", "d4:50:39:f4:1c", "d4:50:39:f4:1c:07; DROP", "../../etc"])
def test_invalid_mac_is_rejected_before_any_upstream_call(env, mac) -> None:
    client, calls, _ = env
    assert client("admin").post(ROUTE, json={"mac_address": mac}).status_code == 400
    assert calls == []


@pytest.mark.parametrize("mac", ["d4:50:39:f4:1c:07", "D4-50-39-F4-1C-07", "d450.39f4.1c07", "d45039f41c07"])
def test_mac_formats_are_accepted(env, mac) -> None:
    client, calls, _ = env
    assert client("admin").post(ROUTE, json={"mac_address": mac}).status_code == 200
    assert calls[0]["json"]["mac_address"] == mac


def test_api_errors_pass_through_with_their_status(env) -> None:
    client, _, state = env
    state["response"] = FakeResponse({"success": False, "error": "Dynamic IUC is only available on Casa CMTS"}, 400)
    response = client("admin").post(ROUTE, json={"mac_address": "d4:50:39:f4:1c:07"})
    assert response.status_code == 400 and "Casa" in response.get_json()["error"]


@pytest.mark.parametrize("role,enabled,expected", [
    ("admin", False, True), ("admin", True, True), ("user", False, False), ("user", True, True),
    ("viewer", True, False), (None, True, False),
])
def test_allowed_for_role_matrix(monkeypatch, role, enabled, expected) -> None:
    monkeypatch.setattr(feature_flags, "is_dynamic_iuc_users_enabled", lambda: enabled)
    assert feature_flags.dynamic_iuc_allowed_for(role) is expected
