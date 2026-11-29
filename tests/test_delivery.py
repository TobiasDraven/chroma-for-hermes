"""P3b: delivery — the pending record, the event, and the ack (plan §5).

Every test drives the REAL handler against a temp ``HERMES_HOME`` and a fake
context that records what delivery asked it to do.

* the event is the BARE ``skins.changed``; the host prefixes it to
  ``plugin.chroma.skins.changed`` (``hermes_cli/plugin_events.py:55-68``), so a
  test pins the bare name — the one a wrongly-prefixed caller would get wrong;
* the pending record is written FIRST and survives every delivery outcome;
* no session id, a refused emit, and no context at all are three different
  words, and `applied` is none of them (a socket is not a repaint);
* the record is keyed by profile, so two profiles never overwrite each other;
* an ack is idempotent and a corrupt sidecar is read as empty, never fatal;
* the two routes are thin: GET reports the record, POST acks it once, 404s for
  a name that is not pending.

Run with: unset PYTHONPATH && python -m pytest tests/test_delivery.py -q
"""

from __future__ import annotations

import importlib.util
import json
import re
import sys
from pathlib import Path

import pytest

import chroma
from chroma import chroma_delivery
from chroma.chroma_skin_files import ack_pending, read_pending, write_pending
from chroma.chroma_tools import chroma_theme

API_PATH = Path(__file__).resolve().parents[1] / "chroma" / "dashboard" / "plugin_api.py"


def _load_api():
    """Load the backend by PATH, the way tests/test_plugin_api.py:load_api does.

    `chroma/dashboard/` is a plain directory with no `__init__.py`, so an import
    statement names a module that does not exist — the quality gate calls that a
    hallucinated import, and it is right: nothing but a path load resolves it.
    """
    spec = importlib.util.spec_from_file_location("chroma_plugin_api_delivery", API_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


plugin_api = _load_api()


def _decode(raw: str, what: str):
    """Parse a JSON body this test produced, and show the body when it is not JSON."""
    try:
        return json.loads(raw)
    except ValueError as exc:
        raise AssertionError(f"{what} is not JSON: {raw[:400]!r}") from exc


SEEDS = {"background": "#f2f6fa", "accent": "#3a6ea5"}
CREATED_RE = re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")


class RecordingCtx:
    """The emit door, recording HOW it was called; `result` is the host's answer."""

    def __init__(self, result: bool = True) -> None:
        self.result = result
        self.calls: list[tuple[str, str, dict]] = []

    def emit_to_session(self, session_id: str, event: str, payload: dict | None = None) -> bool:
        self.calls.append((session_id, event, payload or {}))
        return self.result


class RegistrationCtx(RecordingCtx):
    """The same door plus the registrars `chroma.register(ctx)` calls."""

    def __init__(self, result: bool = True) -> None:
        super().__init__(result)
        self.tools: list[dict] = []

    def register_tool(self, *args, **kwargs):
        assert args == (), "register_tool takes keywords only"
        self.tools.append(kwargs)

    def register_skill(self, *_args, **_kwargs):
        pass


@pytest.fixture(autouse=True)
def _fresh_seam():
    """No test inherits a context another test registered."""
    chroma_delivery.register_ctx(None)
    yield
    chroma_delivery.register_ctx(None)


def _home(tmp_path: Path, monkeypatch) -> Path:
    home = tmp_path / "home"
    (home / "skins").mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.delenv("HERMES_PROFILE_NAME", raising=False)
    monkeypatch.delenv("HERMES_PROFILE", raising=False)
    return home


def _pending_file(home: Path) -> Path:
    return home / "skins" / ".chroma" / "pending.json"


def _pending(home: Path) -> dict:
    return _decode(_pending_file(home).read_text(encoding="utf-8"), "pending.json")


def _client():
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    app = FastAPI()
    app.include_router(plugin_api.router)
    return TestClient(app, raise_server_exceptions=False)


# --- the event name ---------------------------------------------------------

def test_the_event_is_the_bare_name_the_host_prefixes(tmp_path, monkeypatch):
    """`emit_to_session` takes `skins.changed` and the HOST makes it `plugin.chroma.*`.

    Pinned because the other spelling is silently wrong: the host builds the wire
    name with `plugin_event_name` -> `f"plugin.{plugin_id}.{event}"`
    (`hermes_cli/plugin_events.py:55-68`, reached from `plugin_rpc.py:28-35`), so
    a caller passing the prefixed name would emit `plugin.chroma.plugin.chroma...`
    and the pane would never hear it.
    """
    home = _home(tmp_path, monkeypatch)
    ctx = RecordingCtx()
    chroma_delivery.register_ctx(ctx)

    assert chroma_delivery.EVENT == "skins.changed"
    chroma_theme({"name": "Alpine Morning", **SEEDS}, session_id="sess-1")

    [(session, event, payload)] = ctx.calls
    assert session == "sess-1"
    assert event == chroma_delivery.EVENT
    # JSON-safe, which is what the host will enforce with allow_nan=False.
    assert _decode(json.dumps(payload, allow_nan=False), "the event payload") == payload
    assert payload["name"] == "alpine-morning"
    assert payload["pending"] is True


# --- the pending record -----------------------------------------------------

def test_apply_with_a_session_records_the_skin_and_emits_once(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)
    ctx = RecordingCtx(result=True)
    chroma_delivery.register_ctx(ctx)

    result = chroma_theme({"name": "Alpine Morning", **SEEDS}, session_id="sess-1")

    assert result["ok"] is True, result
    assert result["delivery"] == "emitted"
    # A viewer took the frame; nothing says it painted anything.
    assert result["applied"] is False
    assert result["pending"] is True

    assert len(ctx.calls) == 1, f"emit called {len(ctx.calls)} times"
    document = _pending(home)
    assert document["version"] == 1
    record = document["profiles"]["default"]
    assert record["name"] == "alpine-morning"
    assert record["label"] == "Alpine Morning"
    assert record["base"] == ""
    assert record["transport"] == ["alpine-morning-light", "alpine-morning-dark"]
    assert record["acked"] is False
    assert CREATED_RE.match(record["created"]), record["created"]


def test_apply_without_a_session_records_without_emitting(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)
    ctx = RecordingCtx()
    chroma_delivery.register_ctx(ctx)

    result = chroma_theme({"name": "Alpine Morning", **SEEDS})

    assert result["ok"] is True
    assert result["delivery"] == "pending"
    assert result["pending"] is True
    assert ctx.calls == [], "an emit with no session id has no target"
    assert _pending(home)["profiles"]["default"]["name"] == "alpine-morning"


def test_an_emit_the_host_refused_leaves_the_delivery_pending(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)
    ctx = RecordingCtx(result=False)      # no live viewer, or a foreign-profile id
    chroma_delivery.register_ctx(ctx)

    result = chroma_theme({"name": "Alpine Morning", **SEEDS}, session_id="sess-1")

    assert len(ctx.calls) == 1
    assert result["ok"] is True
    assert result["delivery"] == "pending"
    assert result["applied"] is False
    assert _pending(home)["profiles"]["default"]["name"] == "alpine-morning"


def test_delivery_outside_a_registered_plugin_says_no_session(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)     # no ctx registered at all

    result = chroma_theme({"name": "Alpine Morning", **SEEDS}, session_id="sess-1")

    assert result["ok"] is True
    assert result["delivery"] == "no_session"
    # The record is still written: the sidecar is the badge, not the socket.
    assert _pending(home)["profiles"]["default"]["name"] == "alpine-morning"


def test_registration_captures_the_context_for_the_handler(tmp_path, monkeypatch):
    """`register(ctx)` is the ONLY place the handler can get a ctx: a tool handler
    receives kwargs, never the context, so a registration that forgets to stash it
    is a delivery that can never emit (the defect §1 exists to prevent)."""
    home = _home(tmp_path, monkeypatch)
    ctx = RegistrationCtx(result=True)

    chroma.register(ctx)
    handler = next(tool["handler"] for tool in ctx.tools if tool["name"] == "chroma_theme")
    payload = _decode(handler({"name": "Alpine Morning", **SEEDS}, session_id="sess-9"), "the handler")

    assert payload["delivery"] == "emitted", payload
    assert [call[0] for call in ctx.calls] == ["sess-9"]
    assert _pending(home)["profiles"]["default"]["name"] == "alpine-morning"


def test_two_profiles_keep_both_pending_records(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)

    monkeypatch.setenv("HERMES_PROFILE_NAME", "a")
    first = chroma_theme({"name": "Alpha", **SEEDS})
    assert first["ok"] is True

    monkeypatch.setenv("HERMES_PROFILE_NAME", "b")
    second = chroma_theme({"name": "Bravo", **SEEDS})
    assert second["ok"] is True

    profiles = _pending(home)["profiles"]
    assert set(profiles) == {"a", "b"}, profiles
    assert profiles["a"]["name"] == "alpha"
    assert profiles["b"]["name"] == "bravo"
    assert profiles["a"]["acked"] is False

    # Acking one profile must leave the other's record exactly as it was.
    assert ack_pending(home / "skins", "a", "alpha") is True
    after = _pending(home)["profiles"]
    assert after["a"]["acked"] is True
    assert after["b"]["acked"] is False and after["b"]["name"] == "bravo"


def test_the_newest_apply_replaces_that_profiles_record_only(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)
    monkeypatch.setenv("HERMES_PROFILE_NAME", "a")
    chroma_theme({"name": "Alpha", **SEEDS})
    chroma_theme({"name": "Beta", **SEEDS})          # a fork: beta
    monkeypatch.setenv("HERMES_PROFILE_NAME", "b")
    chroma_theme({"name": "Bravo", **SEEDS})

    profiles = _pending(home)["profiles"]
    assert profiles["a"]["name"] == "beta"
    assert profiles["b"]["name"] == "bravo"


# --- the ack ----------------------------------------------------------------

def test_ack_is_idempotent_and_marks_the_record(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)
    skins = home / "skins"
    chroma_theme({"name": "Alpine Morning", **SEEDS})

    assert read_pending(skins, "default")["acked"] is False
    assert ack_pending(skins, "default", "alpine-morning") is True
    assert _pending(home)["profiles"]["default"]["acked"] is True
    # Second window, same frame: nothing left to change, and it is told so.
    assert ack_pending(skins, "default", "alpine-morning") is False
    assert _pending(home)["profiles"]["default"]["acked"] is True


def test_ack_does_nothing_for_an_unknown_name_or_profile(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)
    skins = home / "skins"
    chroma_theme({"name": "Alpine Morning", **SEEDS})

    assert ack_pending(skins, "default", "another-skin") is False
    assert ack_pending(skins, "someone-else", "alpine-morning") is False
    assert _pending(home)["profiles"]["default"]["acked"] is False


def test_read_pending_is_none_when_nothing_was_delivered(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)

    assert read_pending(home / "skins", "default") is None


# --- corruption is bookkeeping rot, not data loss ---------------------------

def test_a_corrupt_pending_file_reads_as_empty_and_is_reported(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)
    sidecar = home / "skins" / ".chroma"
    sidecar.mkdir(parents=True, exist_ok=True)
    (sidecar / "pending.json").write_text("{ this is not json", encoding="utf-8")
    ctx = RecordingCtx()
    chroma_delivery.register_ctx(ctx)

    result = chroma_theme({"name": "Alpine Morning", **SEEDS}, session_id="sess-1")

    assert result["ok"] is True, result
    assert result["pending_corrupt"] is True
    assert result["delivery"] == "emitted"
    # The skin is on disk, and the rotted file was replaced by a readable one.
    assert (home / "skins" / "alpine-morning.yaml").is_file()
    repaired = _pending(home)
    assert repaired["version"] == 1
    assert repaired["profiles"]["default"]["name"] == "alpine-morning"


def test_a_healthy_file_is_not_reported_as_corrupt(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)

    result = chroma_theme({"name": "Alpine Morning", **SEEDS})

    assert result["pending_corrupt"] is False
    assert _pending(home)["profiles"]["default"]["acked"] is False


# --- the routes -------------------------------------------------------------

def test_get_pending_returns_this_profiles_record(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)
    monkeypatch.setattr(plugin_api, "HERMES_HOME", home)
    write_pending(home / "skins", "default", {
        "name": "alpine-morning", "label": "Alpine Morning", "base": "",
        "transport": ["alpine-morning-light", "alpine-morning-dark"],
        "created": "2026-11-29T10:00:00Z", "acked": False,
    })

    response = _client().get("/pending")

    assert response.status_code == 200
    assert response.json() == {
        "ok": True, "profile": "default", "corrupt": False,
        "pending": {
            "name": "alpine-morning", "label": "Alpine Morning", "base": "",
            "transport": ["alpine-morning-light", "alpine-morning-dark"],
            "created": "2026-11-29T10:00:00Z", "acked": False,
        },
    }


def test_get_pending_is_null_and_not_corrupt_before_any_delivery(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)
    monkeypatch.setattr(plugin_api, "HERMES_HOME", home)

    body = _client().get("/pending").json()

    assert body == {"ok": True, "profile": "default", "pending": None, "corrupt": False}


def test_get_pending_reports_a_corrupt_file_without_failing(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)
    monkeypatch.setattr(plugin_api, "HERMES_HOME", home)
    sidecar = home / "skins" / ".chroma"
    sidecar.mkdir(parents=True, exist_ok=True)
    (sidecar / "pending.json").write_text("[]", encoding="utf-8")

    response = _client().get("/pending")

    assert response.status_code == 200
    assert response.json() == {"ok": True, "profile": "default", "pending": None, "corrupt": True}


def test_the_ack_route_is_idempotent_and_404s_when_nothing_matches(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)
    monkeypatch.setattr(plugin_api, "HERMES_HOME", home)
    chroma_theme({"name": "Alpine Morning", **SEEDS})
    client = _client()

    first = client.post("/pending/ack", json={"profile": "default", "name": "alpine-morning"})
    assert first.status_code == 200
    assert first.json() == {"ok": True, "acked": True}

    second = client.post("/pending/ack", json={"profile": "default", "name": "alpine-morning"})
    assert second.status_code == 200
    assert second.json() == {"ok": True, "acked": False}

    missing = client.post("/pending/ack", json={"profile": "default", "name": "no-such-skin"})
    assert missing.status_code == 404
    assert "detail" in missing.json()


def test_the_ack_route_refuses_to_target_another_profile(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)
    monkeypatch.setattr(plugin_api, "HERMES_HOME", home)
    chroma_theme({"name": "Alpine Morning", **SEEDS})

    response = _client().post("/pending/ack", json={"profile": "other", "name": "alpine-morning"})

    assert response.status_code == 404
    assert _pending(home)["profiles"]["default"]["acked"] is False
