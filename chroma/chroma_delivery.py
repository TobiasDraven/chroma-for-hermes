"""chroma/chroma_delivery.py — where a written skin is handed to the live session.

Plan §5: this process never paints anything. Delivery has three parts and only
the first is a promise:

1. **the pending record** in ``<skins>/.chroma/pending.json``, keyed by profile —
   authoritative, written FIRST, and rewritten by every later apply for that
   profile. It is the badge until the pane acks it (a host pane-badge API does
   not exist: ``SCOUT-delivery.md`` Q4).
2. **the event** ``plugin.chroma.skins.changed`` to the session that asked. The
   host names it: `emit_to_session` takes the bare ``skins.changed`` and
   ``plugin_event_name`` prepends ``plugin.<plugin id>.``
   (``hermes_cli/plugin_events.py:55-68``, reached from
   ``hermes_cli/plugin_rpc.py:28-35``). Its boolean means a live viewer took the
   frame and NOTHING more, so it never becomes ``applied``.
3. **the pane's ack** (`chroma_skin_files.ack_pending`), which is the only thing
   that says the skin was seen.

The context is captured at registration, because a tool handler gets no ``ctx``
argument — Hermes injects ``session_id`` as a keyword instead
(``model_tools.py:853-854``, ``tools/registry.py:1091-1099``). A call outside a
registered plugin (a test, a script, the admission probe) degrades to
``"no_session"``; nothing here ever raises, because a delivery failure must
leave the written skin and its pending record in place.

Standard library plus the two local halves only: the admission probe imports
this chain where no FastAPI and no Hermes packages exist.
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

try:  # package import (agent half, tests)
    from . import chroma_store
    from .chroma_skin_files import profile_name, read_skin_yaml, write_pending
except ImportError:  # pragma: no cover - loaded by path, with no package to import from
    import chroma_store
    from chroma_skin_files import profile_name, read_skin_yaml, write_pending

logger = logging.getLogger(__name__)

__all__ = ["EVENT", "deliver", "register_ctx"]

# The BARE name. `ctx.emit_to_session` prefixes it with `plugin.<plugin id>.`
# (hermes_cli/plugin_events.py:55-68), so the wire event is
# `plugin.chroma.skins.changed` — the name the pane listens for.
EVENT = "skins.changed"

_CTX: Any = None


def register_ctx(ctx: Any) -> None:
    """Remember the plugin context, so a handler with no ctx argument can emit.

    Called from `chroma.register(ctx)`. The last registration wins, which is the
    host's own model: a reload loads the module once more and the old context is
    gone. `None` is accepted (a test resetting the seam) and means "no channel".
    """
    global _CTX
    _CTX = ctx


def _now_z() -> str:
    """ISO-8601 UTC with a `Z`, the form the record's `created` takes."""
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _pending_record(skins: Path, name: str) -> dict[str, Any]:
    """What the pane must apply, read back from the file that was just written.

    The file is the authority on its own label and base: the sidecar must not
    restate what a caller claimed, or a fork/rename would leave a record naming
    a skin that is not there. A read failure falls back to the granted name —
    the delivery still lands, and the record still names the skin to apply.
    """
    label, base = name, ""
    try:
        skin = read_skin_yaml((skins / f"{name}.yaml").read_text(encoding="utf-8"))
        label = str(skin.get("label") or name)
        provenance = skin.get("provenance")
        if isinstance(provenance, dict):
            base = str(provenance.get("base") or "")
    except (OSError, ValueError):
        logger.warning("chroma: could not read %r back for its pending record", name)
    return {
        "name": name,
        "label": label,
        "base": base,
        "transport": [f"{name}-light", f"{name}-dark"],
        "created": _now_z(),
        "acked": False,
    }


def deliver(name: str, *, session_id: str = "") -> str:
    """Record the delivery, then nudge the session. Returns the honest outcome.

    ``"emitted"`` — the record is written and a live viewer took the frame;
    ``"pending"`` — the record is written but nobody took it (no session id, no
    live viewer, a foreign-profile id, or the host refused the emit);
    ``"no_session"`` — this process holds no plugin context to emit through, so
    the emit was never attempted. All three are failures to *deliver*, not
    failures to *record*.
    """
    skins = chroma_store.skins_dir()
    profile = profile_name(skins.parent)
    record = _pending_record(skins, name)
    try:
        write_pending(skins, profile, record)
    except Exception:  # noqa: BLE001 - a bookkeeping failure must not undo a written skin
        logger.exception("chroma: could not record the pending delivery of %r", name)

    target = session_id.strip() if isinstance(session_id, str) else ""
    if not target:
        return "pending"
    emit = getattr(_CTX, "emit_to_session", None) if _CTX is not None else None
    if not callable(emit):
        return "no_session"
    payload = {"name": name, "label": record["label"], "profile": profile, "pending": True}
    try:
        took = bool(emit(target, EVENT, payload))
    except Exception:  # noqa: BLE001 - a host refusal is a pending delivery, not a crash
        logger.exception("chroma: emitting %r for %r failed", EVENT, name)
        return "pending"
    return "emitted" if took else "pending"
