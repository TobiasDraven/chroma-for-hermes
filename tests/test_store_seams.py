"""P0 seams: the store extraction, and the one agent-side tool registered on it.

Four checks, one per behaviour, no network and no real Hermes home:

* the tool is registered with KEYWORD arguments only — a positional
  ``description`` binds to ``check_fn`` and a positional ``emoji`` to
  ``requires_env``, silently (``hermes_cli/plugins_context.py:272-276``);
* the handler returns JSON for success AND for failure, and never raises
  (``/docs/developer-guide/plugins``);
* ``chroma/chroma_store.py`` imports in an interpreter where FastAPI, pydantic
  and the Hermes packages do not exist — the admission probe's condition
  (``chroma/__init__.py:26-30``);
* the allocator refuses a built-in name and grants the ``-2`` suffix, which is
  the rule that makes an agent-authored skin land beside a shipped one instead
  of over it (``docs/PLANS/PLAN-V2.3-AGENT-AUTHORED-THEMES.md`` §6).

Run with: unset PYTHONPATH && python -m pytest tests/test_store_seams.py -q
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import chroma
from chroma import chroma_store

ROOT = Path(__file__).resolve().parents[1]


class RecordingContext:
    """A ctx that records HOW it was called — positionals included."""

    def __init__(self) -> None:
        self.calls: list[tuple[tuple, dict]] = []
        self.skill_calls: list[tuple[tuple, dict]] = []

    def register_tool(self, *args, **kwargs):
        self.calls.append((args, kwargs))

    def register_skill(self, *args, **kwargs):
        self.skill_calls.append((args, kwargs))


def _json_or_fail(raw, where=""):
    """Parse handler output, failing with the raw text when it is not JSON.

    A bare ``json.loads`` in a test reports a decode error and hides the
    payload that caused it; this keeps the offending output in the message.
    """
    try:
        return json.loads(raw)
    except ValueError as exc:
        raise AssertionError(f"{where or 'handler'} returned non-JSON: {raw!r}") from exc


def test_tool_is_registered_with_keywords():
    ctx = RecordingContext()

    chroma.register(ctx)

    # P3a registers a SECOND tool (`chroma_theme`) beside the P0 seam, so this
    # selects the ping by name instead of counting calls; the keyword-only
    # guarantee it pins is asserted across every registration below.
    pings = [call for call in ctx.calls if call[1].get("name") == "chroma_ping"]
    assert len(pings) == 1, f"expected exactly one chroma_ping registration, got {len(pings)}"
    for other_args, _other_kwargs in ctx.calls:
        assert other_args == (), f"a registration used positional argument(s) {other_args!r}"
    args, kwargs = pings[0]
    # The defect this pins: `register_tool(name, toolset, schema, handler,
    # "a description")` binds the description to check_fn and raises nothing.
    assert args == (), f"register_tool was called with positional argument(s) {args!r}"
    for key in ("name", "toolset", "schema", "handler"):
        assert key in kwargs, f"register_tool is missing the {key!r} keyword"
    assert kwargs["name"] == "chroma_ping"
    assert kwargs["toolset"] == "chroma"
    assert callable(kwargs["handler"])
    assert kwargs["schema"]["type"] == "object"
    assert "path" in kwargs["schema"]["properties"]
    assert kwargs["schema"]["required"] == []
    # The two arguments a positional call would swallow: they must hold their
    # OWN values, not the description/emoji.
    assert kwargs.get("check_fn") is None
    assert kwargs.get("requires_env") is None
    assert kwargs.get("is_async") is not True

    # The skill the manifest-adjacent contract promises: registered, and the
    # file it names is really there (the admission probe's stub ctx cannot
    # catch a typo'd path, because its register_skill is a no-op).
    assert len(ctx.skill_calls) == 1, "register() must register the chroma-design skill"
    skill_args, _skill_kwargs = ctx.skill_calls[0]
    skill_name, skill_path = skill_args[0], skill_args[1]
    assert skill_name == "chroma-design"
    assert Path(skill_path).is_file(), f"registered skill path does not exist: {skill_path}"


def _assert_json_text(response, label: str) -> dict:
    """A handler must answer with JSON text: never raise, never return None.

    Every assertion in the ping tests routes through this, so a handler that
    leaks an exception fails on the first call instead of on the third.
    """
    assert isinstance(response, str), (
        f"{label}: handler returned {type(response).__name__}, not JSON text"
    )
    return _json_or_fail(response, label)


def test_handler_answers_json_on_the_happy_path():
    """A plain call reports the resolved skins directory and whether it exists."""
    payload = _assert_json_text(chroma._ping({}), "chroma_ping")

    assert payload["ok"] is True
    assert payload["path"].endswith("skins")
    assert "exists" in payload


def test_handler_answers_json_for_an_unusable_path():
    """A path that cannot be a directory is still answered, never raised.

    ``\0`` is refused by the filesystem on every platform, so this reaches the
    branch a tool call would reach with a malformed argument.
    """
    payload = _assert_json_text(chroma._ping({"path": "\u0000not-a-path"}), "chroma_ping bad path")

    assert "ok" in payload


def test_handler_reports_a_broken_store_as_json(monkeypatch):
    """The error branch, reached by breaking the resolver, not by guessing input.

    A handler that propagates this exception kills the agent turn that called
    it, which is the failure this test exists to prevent.
    """
    def explode(home=None):
        raise RuntimeError("the store is gone")

    monkeypatch.setattr(chroma, "skins_dir", explode)

    payload = _assert_json_text(chroma._ping({}), "chroma_ping failure")

    assert payload["ok"] is False
    assert "the store is gone" in payload["error"]


def test_handler_keeps_the_host_keyword_arguments():
    """``session_id`` and ``conversation_id`` reach the handler through **kwargs.

    The signature must tolerate them, or the host's dispatch raises before the
    tool body runs.
    """
    response = chroma._ping({}, session_id="s-1", conversation_id="c-1")

    assert _assert_json_text(response, "chroma_ping direct")["ok"] is True


def _blocked_import_probe() -> str:
    """The child program: refuse the host's packages, then import the plugin.

    The finder sits at the front of ``sys.meta_path`` and raises for the roots
    the dashboard layer owns. A store that ever imports one of them fails here
    with the exact name, not with a stack trace from inside the host.
    """
    return "\n".join(
        [
            "import sys",
            f"sys.path.insert(0, {str(ROOT)!r})",
            "BLOCKED = ('fastapi', 'pydantic', 'hermes_constants', 'hermes_cli', 'agent', 'tools')",
            "class Blocker:",
            "    def find_spec(self, name, path=None, target=None):",
            "        if name.split('.')[0] in BLOCKED:",
            "            raise ImportError(f'{name} is not available in this probe')",
            "        return None",
            "sys.meta_path.insert(0, Blocker())",
            "import chroma",
            "import chroma.chroma_store as store",
            "print('IMPORTED', store.__file__)",
            "import chroma.chroma_skin_files as skin_files",
            "print('IMPORTED', skin_files.__file__)",
            "print('FASTAPI', 'fastapi' in sys.modules)",
        ]
    )


def _run_blocked_import_probe(tmp_path) -> subprocess.CompletedProcess:
    """Run the probe from a neutral cwd, with the parent's PYTHONPATH removed.

    The parent exports PYTHONPATH into every child, and that path is what would
    silently satisfy a blocked import in the probe.
    """
    env = {key: value for key, value in os.environ.items() if key != "PYTHONPATH"}
    env["PYTHONIOENCODING"] = "utf-8"
    return subprocess.run(
        [sys.executable, "-c", _blocked_import_probe()],
        cwd=str(tmp_path),
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=env,
        timeout=60,
    )


def test_store_import_needs_no_fastapi(tmp_path):
    """The store imports with no third-party package available.

    This is the admission probe's condition, stated as a test: the agent half
    of the plugin must run where only the standard library exists.
    """
    child = _run_blocked_import_probe(tmp_path)

    assert child.returncode == 0, f"the store needs a package it must not need:\n{child.stderr}"
    assert "IMPORTED" in child.stdout, child.stdout
    assert "FASTAPI False" in child.stdout, f"the store imported fastapi:\n{child.stdout}"


def test_allocate_name_never_returns_a_core_name(tmp_path):
    """A built-in name is stepped around, never granted to a new skin.

    ``dracula`` is a core id, so the allocator must return the next free
    duplicate and report that it renamed. A name outside ``CORE_NAMES`` is the
    one thing this function must never hand back.
    """
    skins = tmp_path / "skins"
    skins.mkdir()
    (skins / "dracula.yaml").write_text("name: dracula\n", encoding="utf-8")
    index = {"dracula": {"source": "chroma", "label": "Dracula"}}

    name, renamed = chroma_store.allocate_name(skins, index, "dracula")

    assert name == "dracula-2", f"a built-in name must never be granted: {name!r}"
    assert renamed is True
    assert name not in chroma_store.CORE_NAMES
