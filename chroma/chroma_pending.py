"""Chroma's pending-delivery sidecar — the skin a profile has not acknowledged.

Plan §5. Delivery's record of "a skin was written for this profile and the pane
has not taken it yet", kept in the same `.chroma` sidecar as the index, under the
same lock and the same atomic write, because BOTH halves touch it: the agent's
tool records a delivery, the dashboard's routes read it and ack it.

Keyed by PROFILE, never by name alone: the newest apply for one profile must not
erase another profile's still-unacked record. The record is not a renderer key
(the `chroma-*` key set stays at ten, docs/SPEC.md:114-124) and it is not a
claim that anything was painted — it is the badge until the pane acks it.
"""

from __future__ import annotations

import json
import logging
import os
import re
from pathlib import Path
from typing import Any

try:  # package import (agent half, tests, tooling)
    from .chroma_store import SIDECAR_DIRNAME, atomic_write_text, index_lock
except ImportError:  # loaded by path by the dashboard: no package to import from
    from chroma_store import SIDECAR_DIRNAME, atomic_write_text, index_lock

logger = logging.getLogger(__name__)

__all__ = [
    "PENDING_FILENAME", "PENDING_VERSION", "profile_name", "pending_path",
    "pending_state", "read_pending", "pending_corrupt", "write_pending", "ack_pending",
]


# --- the pending sidecar ---------------------------------------------------
#
# Delivery's record of "a skin was written for this profile and the pane has not
# taken it yet" (plan §5). It sits in the same `.chroma` sidecar as the index,
# under the same lock and the same atomic write, because BOTH halves touch it:
# the agent's tool records a delivery, the dashboard's routes read and ack it.
#
# Keyed by PROFILE, never by name alone: the newest apply for one profile must
# not erase another profile's still-unacked record. The record is not a renderer
# key (the `chroma-*` key set stays at ten, docs/SPEC.md:114-124) and it is not a
# claim that anything was painted — it is the badge until the pane acks.
#
# A malformed file is bookkeeping rot, never a reason to lose a skin: it reads as
# "nothing pending" and the caller is TOLD it was corrupt, so a repaired file is
# written by the next delivery and the user is not lied to in the meantime.

PENDING_FILENAME = "pending.json"
PENDING_VERSION = 1
# The host's profile-id shape (`hermes_constants.PROFILE_ID_RE`), copied as the
# one rule for reading a profile out of a home path.
_PROFILE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")


def profile_name(home: Path) -> str:
    """Which profile a Hermes home belongs to — the pending sidecar's key.

    ``<root>/profiles/<name>`` is that profile. Any other home (the root itself, a
    Docker/custom path) is ``"default"`` unless a launcher pinned
    ``HERMES_PROFILE_NAME``/``HERMES_PROFILE``. The path wins wherever it names a
    profile, because under a per-request home override `os.environ` is the LAUNCH
    profile's and would re-label a served profile's record as the host's own
    (``hermes_cli/profiles.py:1995-2003``). One rule for both halves: the tool
    writing a record and the route reading it must agree on the key.
    """
    path = Path(home)
    if path.parent.name == "profiles" and _PROFILE_ID_RE.match(path.name):
        return path.name
    pinned = (os.environ.get("HERMES_PROFILE_NAME") or os.environ.get("HERMES_PROFILE") or "").strip()
    return pinned if _PROFILE_ID_RE.match(pinned) else "default"


def pending_path(skins_dir: Path) -> Path:
    """``<skins>/.chroma/pending.json`` — the path only; the writer creates it."""
    return Path(skins_dir) / SIDECAR_DIRNAME / PENDING_FILENAME


def _profile_key(profile: str) -> str:
    key = str(profile or "").strip()
    return key or "default"


def _load_pending(path: Path) -> tuple[dict[str, Any], bool]:
    """(profile records, corrupt). A missing file is empty and NOT corrupt.

    Only the shape this module writes is trusted: a version this reader does not
    know, a `profiles` that is not an object, or a record that is not one, means
    the file cannot be read as a whole — the caller gets an empty mapping and the
    honest corrupt flag rather than a half-guessed set of records.
    """
    if not path.is_file():
        return {}, False
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        logger.warning("chroma: pending records at %s are unreadable; treating them as empty", path)
        return {}, True
    if not isinstance(parsed, dict) or parsed.get("version") != PENDING_VERSION:
        logger.warning("chroma: pending records at %s are not version %d", path, PENDING_VERSION)
        return {}, True
    profiles = parsed.get("profiles")
    if not isinstance(profiles, dict):
        logger.warning("chroma: pending records at %s carry no profile mapping", path)
        return {}, True
    records: dict[str, Any] = {}
    corrupt = False
    for key, value in profiles.items():
        if isinstance(value, dict):
            records[str(key)] = value
        else:
            corrupt = True
    return records, corrupt


def _store_pending(path: Path, records: dict[str, Any]) -> None:
    """Write the whole file, in the index's own ordered form. Caller holds the lock."""
    atomic_write_text(
        path,
        json.dumps({"version": PENDING_VERSION, "profiles": records}, indent=2, sort_keys=True) + "\n",
    )


def pending_state(skins_dir: Path, profile: str) -> tuple[dict[str, Any] | None, bool]:
    """(this profile's record or None, corrupt) — the reader both callers need.

    Delivery reports `pending_corrupt` and the route reports `corrupt`, so the
    flag travels beside the record instead of being guessed by a second read
    (which would see the repaired file, not the one that was found broken).
    """
    records, corrupt = _load_pending(pending_path(skins_dir))
    record = records.get(_profile_key(profile))
    return (dict(record) if isinstance(record, dict) else None), corrupt


def read_pending(skins_dir: Path, profile: str) -> dict[str, Any] | None:
    """The newest un-acked-or-acked delivery record for `profile`, if any."""
    return pending_state(skins_dir, profile)[0]


def pending_corrupt(skins_dir: Path) -> bool:
    """Whether the pending file on disk is malformed (read as empty, never raised)."""
    return pending_state(skins_dir, "")[1]


def write_pending(skins_dir: Path, profile: str, record: dict[str, Any]) -> None:
    """Record one delivery for `profile`, replacing that profile's previous one.

    Under the index's lock, because this is the same read-modify-write the index
    is: two profiles delivering at once each read the whole mapping and write it
    back, and without the lock the loser's record disappears. A file that could
    not be read is replaced rather than merged — its records were unreadable, and
    refusing to write would leave delivery permanently stuck on rotted bookkeeping.
    """
    key = _profile_key(profile)
    target = pending_path(skins_dir)
    with index_lock(skins_dir):
        records, corrupt = _load_pending(target)
        if corrupt:
            logger.warning("chroma: replacing unreadable pending records at %s", target)
        records[key] = dict(record)
        _store_pending(target, records)


def ack_pending(skins_dir: Path, profile: str, name: str) -> bool:
    """Mark this profile's pending record acked — once.

    Idempotent, and False is the honest answer for both "nothing to ack" and
    "already acked": the second window to take one frame must not be told it
    changed anything. A name that does not match the record acks nothing, so a
    stale pane cannot clear a delivery it never saw.
    """
    key = _profile_key(profile)
    target = pending_path(skins_dir)
    wanted = str(name or "")
    with index_lock(skins_dir):
        records, _corrupt = _load_pending(target)
        record = records.get(key)
        if not isinstance(record, dict) or str(record.get("name") or "") != wanted:
            return False
        if record.get("acked") is True:
            return False
        records[key] = {**record, "acked": True}
        _store_pending(target, records)
        return True
