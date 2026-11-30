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
can reach the same store the dashboard writes. P3a adds ``chroma_theme`` — the
tool that writes a real skin — beside it; ``chroma_ping`` stays until P5, because
it is the proven live seam. The schema for ``chroma_theme`` lives here with the
registration, not in the tool module: it is what the HOST shows the model.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

from .chroma_delivery import register_ctx as register_delivery_ctx
from .chroma_gallery import GALLERY_SCHEMA, GALLERY_TOOL_NAME, chroma_gallery
from .chroma_store import MAX_SKIN_NAME_CHARS, skins_dir
from .chroma_tools import ASSIGNABLE_PACKS, handle_theme

_TOOL_NAME = "chroma_ping"
_THEME_TOOL_NAME = "chroma_theme"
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

# Every field, its type, its default, and which are required (V2.3 §4). Closed:
# an undeclared name is a caller's mistake, and the handler ignores what it does
# not model, so silence there would be a tool that "worked" and changed nothing.
_THEME_SCHEMA = {
    "type": "object",
    "description": (
        "Create a Hermes skin from seed colours, or edit an existing skin in place. "
        "Writes the skin file, its provenance record and both mode transports, and "
        "returns the granted name with every palette correction it had to make."
    ),
    "properties": {
        "name": {
            "type": "string",
            "description": (
                "REQUIRED. The label the user sees ('Alpine Morning'). The file slug "
                f"is minted from it and may differ; max {MAX_SKIN_NAME_CHARS} characters."
            ),
        },
        "background": {
            "type": "string",
            "description": (
                "REQUIRED. Base surface seed, '#rrggbb'. Its lightness may be moved to "
                "hold the WCAG floors; the result says what moved."
            ),
        },
        "accent": {
            "type": "string",
            "description": "REQUIRED. Brand colour seed, '#rrggbb' — one accent, used sparingly.",
        },
        "description": {
            "type": "string",
            "default": "",
            "description": "One line shown on the card. Defaults to the label.",
        },
        "mode": {
            "type": "string",
            "enum": ["dark", "light", "both"],
            "default": "both",
            "description": "A generation hint only: the file always carries BOTH palettes.",
        },
        "secondary": {
            "type": "string",
            "default": None,
            "description": (
                "Optional second accent seed, '#rrggbb'. Default: derived from the background."
            ),
        },
        "foreground": {
            "type": "string",
            "default": None,
            "description": (
                "Optional ink seed, '#rrggbb'. Default: derived to hold 7:1 on the background."
            ),
        },
        "pack": {
            "type": "string",
            "enum": list(ASSIGNABLE_PACKS),
            "default": "studio",
            "description": "Catalogue pack. 'core' is the built-in catalogue: not assignable.",
        },
        "category": {
            "type": "string",
            "default": "",
            "description": (
                "An existing category id or title. A value that matches nothing is NOT "
                "created: the skin is written uncategorised and the result suggests instead."
            ),
        },
        "energy": {
            "type": "integer",
            "minimum": 0,
            "maximum": 5,
            "default": 2,
            "description": "Card energy, 0 (quiet) to 5 (vivid).",
        },
        "base": {
            "type": "string",
            "default": "",
            "description": (
                "Existing skin (label or slug) to layer the new seeds over; required "
                "when in_place is true."
            ),
        },
        "in_place": {
            "type": "boolean",
            "default": False,
            "description": (
                "Edit `base` itself instead of creating a skin. The first edit snapshots "
                "the original under .chroma/_originals/ and never overwrites it."
            ),
        },
        "apply": {
            "type": "boolean",
            "default": True,
            "description": "Also apply the skin to the running UI. false saves without applying.",
        },
    },
    "required": ["name", "background", "accent"],
    "additionalProperties": False,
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


def _gallery(args: dict, **kwargs) -> str:
    """Answer with JSON for the gallery, success and refusal alike. Never raises.

    ``session_id`` comes from the host's kwargs, never from the model's
    arguments: it is what the delivery emit targets, and it is not in the schema.
    A failure here is ``store_error`` JSON, for the reason ``_ping`` documents.
    """
    try:
        result = chroma_gallery(
            **(args or {}), session_id=str(kwargs.get("session_id") or "")
        )
        return json.dumps(result, ensure_ascii=False)
    except Exception as exc:  # the handler contract: error JSON, never a raise
        return json.dumps(
            {
                "ok": False,
                "action": str((args or {}).get("action") or ""),
                "code": "store_error",
                "error": f"{type(exc).__name__}: {exc}",
            }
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
    # Delivery needs the context LATER, from a tool handler that gets no ctx
    # argument: keep it here, before the first tool can be called.
    register_delivery_ctx(ctx)
    ctx.register_tool(
        name=_TOOL_NAME,
        toolset=_TOOLSET,
        schema=_SCHEMA,
        handler=_ping,
        description="Report where Chroma's skins live and whether the directory is readable.",
        emoji="🎨",
    )
    # The tool that writes a skin. `handle_theme` is the adapter the registry needs:
    # it returns the JSON TEXT the host requires, over `chroma_tools.chroma_theme`'s
    # contract dict (tools/registry.py:1059-1074). Every argument below is a keyword
    # for the reason above: a positional `description` binds to `check_fn`.
    ctx.register_tool(
        name=_THEME_TOOL_NAME,
        toolset=_TOOLSET,
        schema=_THEME_SCHEMA,
        handler=handle_theme,
        description=(
            "Create a Hermes skin from seed colours or edit an existing one in place: "
            "writes the skin file, its provenance record and both mode transports."
        ),
        emoji="🎨",
    )
    # The browse/apply/revert path over the skins `chroma_theme` writes. Same
    # keyword-only registration for the reason above.
    ctx.register_tool(
        name=GALLERY_TOOL_NAME,
        toolset=_TOOLSET,
        schema=GALLERY_SCHEMA,
        handler=_gallery,
        description="List, search, apply or revert an existing Chroma skin.",
        emoji="🎨",
    )
    ctx.register_skill(
        _SKILL_NAME,
        Path(__file__).resolve().parent / "skills" / _SKILL_NAME / "SKILL.md",
    )
