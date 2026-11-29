"""Chroma for Hermes — the agent-plugin entry point.

This file sits at the root of the plugin package, which is the `chroma/`
subdirectory of the repo — the repo root is NOT the package. Its work happens in
two other places, and neither is reached from here:

* ``desktop/plugin.js``      — the Hermes Desktop pane (the picker).
* ``dashboard/plugin_api.py`` — the FastAPI router mounted at ``/api/plugins/chroma/``.

The Desktop app loads the desktop half out of the package's ``desktop/``
directory, and the web dashboard discovers the backend half from the package's
``dashboard/manifest.json``. What this file does is make the package an *agent
plugin package*, which is what the host checks before it installs one:

* ``apps/desktop/electron/desktop-plugin-install.ts`` —
  ``agent = (hasYaml && hasInit) || hasPortable``. Without this file the
  install takes the desktop-only path: only ``desktop/`` is published and the
  Python half never lands.
* ``plugins/plugin_loader.py`` — ``iter_plugin_dirs`` only sees a child
  directory that carries an ``__init__.py``. Without it the plugin raises
  ``FileNotFoundError: No __init__.py`` at every gateway start.
* ``hermes_cli/plugin_validate.py`` — the capability probe is *skipped* when
  the file is absent, so the admission gate reports green for a package that
  cannot load.

It stays dependency-free on purpose: the host imports this module in its own
interpreter, and the admission probe imports it in a scratch subprocess that
deliberately has no Hermes packages available — so importing
``dashboard.plugin_api`` here would pull in FastAPI and could fail. The only
local import is ``chroma_store``, which is standard library only.

V2.3 P0 registers ONE temporary tool, ``chroma_ping``, to prove the agent half
can reach the same store the dashboard writes. It is replaced by
``chroma_theme`` / ``chroma_gallery`` in P3 and removed in P5.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

from .chroma_store import skins_dir

_TOOL_NAME = "chroma_ping"
_TOOLSET = "chroma"
_SKILL_NAME = "chroma-design"

_SCHEMA = {
    "type": "object",
    "description": (
        "Report where Chroma keeps its Hermes skins and whether the directory is "
        "present and readable. Read-only: it writes nothing."
    ),
    "properties": {
        "path": {
            "type": "string",
            "description": (
                "Optional skins directory to inspect instead of the resolved one "
                "(<hermes home>/skins)."
            ),
        }
    },
    "required": [],
}


def _ping(args: dict, **kwargs) -> str:
    """Answer with JSON, for success AND for error alike. Never raises.

    The host's contract (``/docs/developer-guide/plugins``): a tool handler
    returns a JSON string and every exception becomes error JSON, because a raise
    here is a dead turn for the user. ``**kwargs`` is how Hermes forwards
    ``session_id``/``conversation_id``; the ping needs neither, and keeps the
    keyword bag so the signature stays the documented one.
    """
    try:
        requested = (args or {}).get("path")
        target = Path(str(requested)).expanduser() if requested else skins_dir()
        exists = target.is_dir()
        readable = bool(exists and os.access(target, os.R_OK))
        return json.dumps(
            {
                "ok": True,
                "tool": _TOOL_NAME,
                "path": str(target),
                "exists": exists,
                "readable": readable,
            }
        )
    except Exception as exc:  # the handler contract: error JSON, never a raise
        return json.dumps(
            {"ok": False, "tool": _TOOL_NAME, "error": f"{type(exc).__name__}: {exc}"}
        )


def register(ctx) -> None:
    """Entry point the host calls with its plugin context. Synchronous, by design.

    Every argument is passed BY KEYWORD. ``register_tool``'s signature is
    ``(name, toolset, schema, handler, check_fn=None, requires_env=None,
    is_async=False, description="", emoji="", override=False)``
    (``hermes_cli/plugins_context.py:272-276``), so a positional ``description``
    would bind to ``check_fn`` and a positional ``emoji`` to ``requires_env`` —
    silently, with no error at registration time. ``tests/test_store_seams.py``
    pins the keyword form.
    """
    ctx.register_tool(
        name=_TOOL_NAME,
        toolset=_TOOLSET,
        schema=_SCHEMA,
        handler=_ping,
        description="Report where Chroma's skins live and whether the directory is readable.",
        emoji="🎨",
    )
    ctx.register_skill(
        _SKILL_NAME,
        Path(__file__).resolve().parent / "skills" / _SKILL_NAME / "SKILL.md",
    )
