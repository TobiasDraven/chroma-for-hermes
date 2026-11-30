"""Seams: the store extraction, the registration contract, the handler contract.

Six checks, one per behaviour, no network and no real Hermes home:

* exactly TWO tools are registered — ``chroma_theme`` and ``chroma_gallery``; the
  temporary P0 seam-prover ``chroma_ping`` is gone in 2.12.0, and a set
  comparison is what stops a third arriving unannounced;
* every registration uses KEYWORD arguments only — a positional ``description``
  binds to ``check_fn`` and a positional ``emoji`` to ``requires_env``, silently
  (``hermes_cli/plugins_context.py:272-276``);
* the host-facing gallery handler returns JSON text for success AND for failure,
  and never raises (``/docs/developer-guide/plugins``);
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

TOOL_NAMES = {"chroma_theme", "chroma_gallery"}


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


def test_tool_set_is_closed_and_registered_with_keywords():
    ctx = RecordingContext()

    chroma.register(ctx)

    # The SET, not a count: `chroma_ping` was removed in 2.12.0, and a third
    # tool arriving without a deliberate edit here is exactly what this catches.
    names = [kwargs.get("name") for _args, kwargs in ctx.calls]
    assert set(names) == TOOL_NAMES, f"unexpected tool set: {sorted(names)}"
    assert len(names) == len(TOOL_NAMES), f"a tool was registered twice: {names}"

    # The defect this pins: `register_tool(name, toolset, schema, handler,
    # "a description")` binds the description to check_fn and raises nothing.
    # Asserted across EVERY registration, so a new tool cannot slip the form in.
    for other_args, other_kwargs in ctx.calls:
        assert other_args == (), (
            f"registration {other_kwargs.get('name')!r} used positional argument(s) "
            f"{other_args!r}"
        )
        for key in ("name", "toolset", "schema", "handler"):
            assert key in other_kwargs, f"{other_kwargs.get('name')!r} is missing {key!r}"
        assert other_kwargs["toolset"] == "chroma"
        assert other_kwargs["schema"]["parameters"]["type"] == "object"
        assert callable(other_kwargs["handler"])
        # The two arguments a positional call would swallow: each must hold its
        # OWN value, not the description or the emoji.
        assert other_kwargs.get("check_fn") is None
        assert other_kwargs.get("requires_env") is None
        assert other_kwargs.get("is_async") is not True

    # The shape the HOST reads, which a bare parameters object silently fails:
    # ``schema.get("parameters")`` finds nothing and the sanitizer substitutes
    # ``{}`` (``tools/registry.py:852-856``, ``tools/schema_sanitizer.py:141-144``),
    # leaving the model a tool with no arguments. Asserted for EVERY registration,
    # and the name inside the schema must match the name it was registered under.
    for _args, other_kwargs in ctx.calls:
        schema = other_kwargs["schema"]
        assert set(schema) == {"name", "description", "parameters"}, (
            f"{other_kwargs['name']!r} schema is {sorted(schema)}, not name/description/parameters"
        )
        assert schema["name"] == other_kwargs["name"], (
            f"{other_kwargs['name']!r} carries schema name {schema['name']!r}"
        )
        assert schema["description"].strip(), f"{other_kwargs['name']!r} has no description"
        assert schema["parameters"]["type"] == "object"
        assert schema["parameters"]["additionalProperties"] is False

    # The closed parameters, checked on the tool whose arguments a model must not
    # be able to invent: an undeclared property is a caller's mistake the handler
    # ignores, so silence there would be a tool that "worked" and changed nothing.
    theme = next(kwargs for _args, kwargs in ctx.calls if kwargs.get("name") == "chroma_theme")
    params = theme["schema"]["parameters"]
    assert set(params["required"]) == {"name", "background", "accent"}
    for key in params["required"]:
        assert key in params["properties"], f"{key!r} is required but undeclared"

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

    Every assertion in the handler tests routes through this, so a handler that
    leaks an exception fails on the first call instead of on the third.
    """
    assert isinstance(response, str), (
        f"{label}: handler returned {type(response).__name__}, not JSON text"
    )
    return _json_or_fail(response, label)


def test_handler_answers_json_for_a_real_refusal():
    """The real tool, no monkeypatch: an unknown action is refused as JSON.

    This is the path a model reaches by inventing an action, and the one that
    must never raise before the gallery's own guard runs.
    """
    payload = _assert_json_text(chroma._gallery({"action": "nonsense"}), "chroma_gallery")

    assert payload["ok"] is False
    assert payload["code"] == "bad_action"


def test_handler_answers_json_on_the_happy_path(monkeypatch):
    """A successful gallery call leaves the adapter as JSON text, not a dict.

    The gallery's own result shape is ``tests/test_gallery.py``'s business; what
    this pins is the adapter boundary the HOST calls — text out, always.
    """
    monkeypatch.setattr(
        chroma, "chroma_gallery",
        lambda **kwargs: {"ok": True, "action": "list", "count": 0, "total": 0, "skins": []},
    )

    payload = _assert_json_text(chroma._gallery({"action": "list"}), "chroma_gallery")

    assert payload["ok"] is True
    assert payload["action"] == "list"


def test_handler_reports_a_broken_store_as_json(monkeypatch):
    """The error branch, reached by breaking the gallery, not by guessing input.

    A handler that propagates this exception kills the agent turn that called
    it, which is the failure this test exists to prevent.
    """
    def explode(**kwargs):
        raise RuntimeError("the store is gone")

    monkeypatch.setattr(chroma, "chroma_gallery", explode)

    payload = _assert_json_text(chroma._gallery({"action": "list"}), "chroma_gallery failure")

    assert payload["ok"] is False
    assert payload["code"] == "store_error"
    assert "the store is gone" in payload["error"]


def test_handler_keeps_the_host_keyword_arguments(monkeypatch):
    """``session_id`` reaches the tool, and ``conversation_id`` is tolerated.

    The signature must accept them, or the host's dispatch raises before the
    tool body runs; ``session_id`` is what a delivery emit targets, so losing it
    silently would send a skin change to no session at all.
    """
    seen: dict = {}

    def capture(**kwargs):
        seen.update(kwargs)
        return {"ok": True, "action": "list", "count": 0, "total": 0, "skins": []}

    monkeypatch.setattr(chroma, "chroma_gallery", capture)

    response = chroma._gallery({"action": "list"}, session_id="s-1", conversation_id="c-1")

    assert _assert_json_text(response, "chroma_gallery direct")["ok"] is True
    assert seen.get("session_id") == "s-1", f"session_id was lost: {seen!r}"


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
