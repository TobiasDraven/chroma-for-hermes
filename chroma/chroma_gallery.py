"""chroma/chroma_gallery.py — the agent's browse, apply and revert path.

``chroma_theme`` WRITES a skin; this tool finds one, hands it to the host, or puts
an edited skin back the way it was. Nothing here paints anything: apply and revert
record a pending delivery and nudge the session (plan §5, plan §7), and only the
pane's ack says the skin was seen. Deletion is REFUSED — the active-skin guard and
the transport sweep live in the picker, and a second copy would disagree with it.

Every refusal is JSON with a stable snake_case code, like ``chroma_theme``, and the
handler never raises. The JSON Schema lives with the registration
(``chroma/__init__.py``), because it is what the HOST shows the model.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from .chroma_delivery import deliver
from .chroma_skin_files import atomic_write_text, read_skin_yaml
from .chroma_store import (SIDECAR_DIRNAME, IndexUnreadableError, StoreRefused, index_lock, read_index, read_index_for_update, skins_dir, write_index)
from .chroma_tools import ORIGINALS_DIRNAME, _categories, _find_skin, _refusal

__all__ = ["GALLERY_SCHEMA", "GALLERY_TOOL_NAME", "chroma_gallery"]

GALLERY_TOOL_NAME = "chroma_gallery"

# The outer {name, description, parameters} is the shape the HOST reads
# (``tools/registry.py:852-856``, plugin guide step 3). Without it the model gets
# an argument-less tool: the sanitizer substitutes ``{}`` for the missing
# ``parameters`` (``tools/schema_sanitizer.py:141-144``).
GALLERY_PARAMETERS = {
    "type": "object",
    "properties": {
        "action": {
            "type": "string",
            "enum": ["list", "categories", "apply", "revert", "delete"],
            "description": (
                "list browses skins, categories lists the shelves with counts, apply "
                "hands one to the host, revert restores its first-edit snapshot. "
                "delete is refused: use the Chroma pane."
            ),
        },
        "name": {
            "type": "string",
            "default": "",
            "description": "The skin's label or slug; required by apply and revert.",
        },
        "pack": {
            "type": "string",
            "default": "",
            "description": "Exact pack id to filter list by; empty means every pack.",
        },
        "category": {
            "type": "string",
            "default": "",
            "description": "Exact category id to filter list by; empty means every shelf.",
        },
        "limit": {
            "type": "integer",
            "minimum": 1,
            "maximum": 200,
            "default": 40,
            "description": "Most skins list may return; clamped to 1..200.",
        },
    },
    "required": ["action"],
    "additionalProperties": False,
}

GALLERY_SCHEMA = {
    "name": GALLERY_TOOL_NAME,
    "description": (
        "Browse, search, apply or revert an existing Chroma skin. Only apply and "
        "revert write; deletion is not available from this tool."
    ),
    "parameters": GALLERY_PARAMETERS,
}

_MAX_LIMIT = 200
_DEFAULT_LIMIT = 40


def _refuse(action: str, code: str, message: str) -> dict[str, Any]:
    """The refusal shape, built on the write path's one refusal helper."""
    base = _refusal(code, message)
    return {"ok": False, "action": action, "code": base["error"], "error": base["message"]}


def _snapshot(skins: Path, name: str) -> Path:
    """Where the write path keeps the first-edit snapshot of `name`."""
    return skins / SIDECAR_DIRNAME / ORIGINALS_DIRNAME / f"{name}.yaml"


def _clamp(limit: Any) -> int:
    """1..200, defaulting to 40 when the caller sent something unusable."""
    try:
        value = int(limit)
    except (TypeError, ValueError):
        return _DEFAULT_LIMIT
    return max(1, min(_MAX_LIMIT, value))


def _listing(skins: Path, pack: str, category: str, limit: Any) -> dict[str, Any]:
    """The index's skins, each read back from its own file, filtered and sorted."""
    rows: list[dict[str, Any]] = []
    for name, record in read_index(skins).items():
        path = skins / f"{name}.yaml"
        try:
            skin = read_skin_yaml(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue  # a file we cannot read is skipped, never a failed listing
        entry = record if isinstance(record, dict) else {}
        row_pack = str(entry.get("pack") or skin.get("pack") or "")
        row_category = str(entry.get("category") or skin.get("category") or "")
        if pack and row_pack != pack:
            continue
        if category and row_category != category:
            continue
        provenance = skin.get("provenance")
        author = provenance.get("source") if isinstance(provenance, dict) else ""
        rows.append({
            "name": str(name),
            "label": str(skin.get("label") or entry.get("label") or name),
            "category": row_category,
            "pack": row_pack,
            "modes": [mode for mode in ("dark", "light")
                      if (skins / f"{name}-{mode}.yaml").is_file()],
            "edited": _snapshot(skins, str(name)).is_file(),
            "author": author if isinstance(author, str) else "",
        })
    rows.sort(key=lambda row: (row["label"].lower(), row["name"]))
    total = len(rows)
    shown = rows[: _clamp(limit)]
    return {"ok": True, "action": "list", "count": len(shown), "total": total, "skins": shown}


def _categories_view(skins: Path) -> dict[str, Any]:
    """Every known shelf, built-ins first, with how many index records it holds."""
    counts: dict[str, int] = {}
    for record in read_index(skins).values():
        cid = str(record.get("category") or "") if isinstance(record, dict) else ""
        if cid:
            counts[cid] = counts.get(cid, 0) + 1
    return {
        "ok": True,
        "action": "categories",
        "categories": [
            {"id": entry["id"], "title": entry["title"], "count": counts.get(entry["id"], 0)}
            for entry in _categories(skins)
        ],
    }


def _apply(skins: Path, name: str, session_id: str) -> dict[str, Any]:
    """Resolve the skin, then hand it to the host's delivery seam."""
    found = _find_skin(skins, name)
    if found is None:
        return _refuse("apply", "not_found", f"{name!r} is not a skin in {skins}")
    path, resolved = found
    label = resolved
    try:
        label = str(read_skin_yaml(path.read_text(encoding="utf-8")).get("label") or resolved)
    except (OSError, ValueError):
        pass
    return {
        "ok": True,
        "action": "apply",
        "name": resolved,
        "label": label,
        "delivery": deliver(resolved, session_id=session_id),
    }


def _reregister(skins: Path, name: str, restored: dict[str, Any]) -> None:
    """Point the index back at the identity the restored bytes carry.

    An in-place edit may have changed label/category; restoring the file alone
    leaves the index describing an edit that no longer exists (plan §7). Only
    those fields are touched; provenance and the import stamp stay as they were.
    """
    if not restored:
        return
    with index_lock(skins):
        try:
            index = read_index_for_update(skins)
        except IndexUnreadableError as exc:
            raise StoreRefused(500, f"the skin index is unreadable: {exc}") from exc
        entry = index.get(name)
        if not isinstance(entry, dict):
            return
        for field in ("label", "category", "pack"):
            value = restored.get(field)
            if isinstance(value, str) and value:
                entry[field] = value
        write_index(skins, index)


def _revert(skins: Path, name: str, session_id: str) -> dict[str, Any]:
    """Put the first-edit snapshot back, keep it, re-register and re-apply.

    The snapshot survives any number of reverts (plan §7.2); a revert the user
    cannot see is not a revert.
    """
    found = _find_skin(skins, name)
    if found is None:
        return _refuse("revert", "not_found", f"{name!r} is not a skin in {skins}")
    path, resolved = found
    snapshot = _snapshot(skins, resolved)
    if not snapshot.is_file():
        return _refuse(
            "revert",
            "no_snapshot",
            f"no snapshot for {resolved}: only edits made through the chroma_theme tool write one",
        )
    original = snapshot.read_text(encoding="utf-8")
    atomic_write_text(path, original)
    try:
        restored = read_skin_yaml(original)
    except ValueError:
        restored = {}
    _reregister(skins, resolved, restored)
    return {
        "ok": True,
        "action": "revert",
        "name": resolved,
        "restored": True,
        "delivery": deliver(resolved, session_id=session_id),
    }


def _delete() -> dict[str, Any]:
    """Deletion stays in the picker, where its guards already live."""
    return {
        "ok": False,
        "action": "delete",
        "code": "delete_not_available",
        "error": "deletion stays in the picker: the active-skin guard and the transport sweep live there",
        "hint": "open the Chroma pane to delete a skin",
    }


def chroma_gallery(action: str, name: str = "", pack: str = "",
                   category: str = "", limit: int = 40,
                   *, session_id: str = "") -> dict[str, Any]:
    """The tool: browse, apply or revert an existing skin. Never raises.

    ``session_id`` is keyword-only, comes from the host (not the model) and is not
    in the schema. An unexpected failure is ``store_error`` JSON, never a raise.
    """
    try:
        if action == "delete":
            return _delete()
        if action not in ("list", "categories", "apply", "revert"):
            return _refuse(
                action, "bad_action",
                f"unknown action {action!r}: use list, categories, apply, revert or delete",
            )
        skins = skins_dir()
        if action == "list":
            return _listing(skins, pack, category, limit)
        if action == "categories":
            return _categories_view(skins)
        if action == "apply":
            return _apply(skins, name, session_id)
        return _revert(skins, name, session_id)
    except Exception as exc:  # noqa: BLE001 - the handler contract: JSON, never a raise
        return _refuse(action, "store_error", f"{type(exc).__name__}: {exc}")
