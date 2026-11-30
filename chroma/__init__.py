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

V2.3 registers exactly TWO tools: ``chroma_theme`` writes a skin, ``chroma_gallery``
browses, applies and reverts one. The temporary ``chroma_ping`` seam-prover that
stood beside them during the build is REMOVED in 2.12.0 — a tool that reports a
directory teaches a model nothing it cannot learn from a failure, and an extra
name in the catalogue is a surface nobody maintains. The schema for each tool
lives here with its registration, not in the tool module: it is what the HOST
shows the model.
"""

from __future__ import annotations

import json
from pathlib import Path

from .chroma_delivery import register_ctx as register_delivery_ctx
from .chroma_gallery import GALLERY_SCHEMA, GALLERY_TOOL_NAME, chroma_gallery
from .chroma_store import MAX_SKIN_NAME_CHARS
from .chroma_tools import ASSIGNABLE_PACKS, handle_theme

_THEME_TOOL_NAME = "chroma_theme"
_TOOLSET = "chroma"
_SKILL_NAME = "chroma-design"

# Every field, its type, its default, and which are required (V2.3 §4). Closed:
# an undeclared name is a caller's mistake, and the handler ignores what it does
# not model, so silence there would be a tool that "worked" and changed nothing.
#
# TWO layers, and the outer one is not decoration. The host reads a tool's
# arguments from ``schema["parameters"]`` (``tools/registry.py:852-856``) and
# puts ``{name, description, parameters}`` in front of the model, as the plugin
# guide's "Step 3: write the tool schemas" shows. A bare parameters object at the
# top level is a different document: ``schema.get("parameters")`` finds nothing,
# ``tools/schema_sanitizer.py:141-144`` substitutes ``{}``, and the model is
# handed a tool that takes no arguments at all — callable, and useless.
_THEME_PARAMETERS = {
    "type": "object",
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

_THEME_SCHEMA = {
    "name": _THEME_TOOL_NAME,
    "description": (
        "Create a Hermes skin from seed colours, or edit an existing skin in place. "
        "Writes the skin file, its provenance record and both mode transports, and "
        "returns the granted name with every palette correction it had to make."
    ),
    "parameters": _THEME_PARAMETERS,
}


def _gallery(args: dict, **kwargs) -> str:
    """Answer with JSON for the gallery, success and refusal alike. Never raises.

    ``session_id`` comes from the host's kwargs, never from the model's
    arguments: it is what the delivery emit targets, and it is not in the schema.
    A failure here is ``store_error`` JSON: the host's contract
    (``/docs/developer-guide/plugins``) is that a handler returns JSON text and
    every exception becomes error JSON, because a raise is a dead turn for the
    user.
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
    pins the keyword form, across EVERY registration, so a future tool cannot
    slip a positional argument in beside the two that are checked here.
    """
    # Delivery needs the context LATER, from a tool handler that gets no ctx
    # argument: keep it here, before the first tool can be called.
    register_delivery_ctx(ctx)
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
