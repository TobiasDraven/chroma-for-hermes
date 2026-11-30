"""Chroma's skin-file writers — what a skin file contains, and the one ordered create.

The store primitives (where a skin lives and what it may be called) stay in
``chroma_store``. This module imports them; the arrow never points back. Standard
library only: the admission probe imports the agent half in a subprocess with no
Hermes packages, and the dashboard loads this file by path as well as importing
it as a package member.
"""

from __future__ import annotations

import json
import logging
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

try:  # package import (agent half, tests, tooling)
    from .chroma_store import (
        IndexUnreadableError,
        SIDECAR_DIRNAME,
        StoreRefused,
        allocate_name,
        atomic_write_text,
        guard_name,
        index_lock,
        index_path,
        read_index_for_update,
        slugify,
        write_index,
    )
except ImportError:  # loaded by path by the dashboard: no package to import from
    from chroma_store import (
        IndexUnreadableError,
        SIDECAR_DIRNAME,
        StoreRefused,
        allocate_name,
        atomic_write_text,
        guard_name,
        index_lock,
        index_path,
        read_index_for_update,
        slugify,
        write_index,
    )

logger = logging.getLogger(__name__)

__all__ = [
    "refuse_control_characters", "yaml_scalar", "dump_skin_yaml",
    "read_skin_yaml", "mint_owned_pair", "write_owned_skin", "write_skin_record",
    "ORIGINALS_DIRNAME", "originals_path", "snapshot_original", "restore_snapshot",
    "register_restored_fields",
    "profile_name", "pending_path", "pending_state", "read_pending", "pending_corrupt",
    "write_pending", "ack_pending",
]

# The first-edit snapshot: ONE per skin, written by whoever edits first. It lived
# in chroma_tools until the pane gained an edit route; both halves now call the
# same function here (§7.1: snapshot before write, in the same operation).
ORIGINALS_DIRNAME = "_originals"


def originals_path(skins: Path, name: str) -> Path:
    """Where the first-edit snapshot of `name` lives, for both halves."""
    return skins / SIDECAR_DIRNAME / ORIGINALS_DIRNAME / f"{name}.yaml"


def snapshot_original(skins: Path, name: str) -> bool:
    """Snapshot the CURRENT skin bytes, but only once — never overwrite.

    The check and the write run under the caller's index lock (both the pane's
    PUT and the tool's in-place writer hold one), so a second edit cannot replace
    the first state with its own. The bytes, not a re-dump, are the point: a
    revert must restore exactly what the file held before the FIRST edit.

    Returns True when a snapshot was written, False when one already existed.
    """
    snapshot = originals_path(skins, name)
    if snapshot.is_file():
        return False
    text = (skins / f"{name}.yaml").read_text(encoding="utf-8")
    snapshot.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_text(snapshot, text)
    return True


def register_restored_fields(entry: dict[str, Any], restored: dict[str, Any]) -> bool:
    """Copy the identity fields the restored FILE carries into an index entry.

    The three fields and the non-empty rule live here so the gallery tool and the
    pane's revert route re-register the same state through the same code.
    `source` and `importedAt` are deliberately NOT touched (plan §7).
    """
    changed = False
    for field in ("label", "category", "pack"):
        value = restored.get(field)
        if isinstance(value, str) and value and entry.get(field) != value:
            entry[field] = value
            changed = True
    return changed


def restore_snapshot(
    skins: Path,
    name: str,
    path: Path,
    *,
    write: Callable[[Path, str], None] | None = None,
    reindex: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any] | None:
    """Put the first-edit snapshot back over `path`, keeping the snapshot.

    This is the ONE restore for both callers: the pane's route and
    ``chroma_gallery``'s revert. `write` is the caller's atomic writer — the
    dashboard passes its module global so its own rebinding tests still see the
    write — and `reindex` lets each caller update the index under ITS OWN lock
    with `register_restored_fields`. A failure after the file moves rolls the
    file back, so a refused revert is never half-applied.

    Returns the parsed record (empty when the bytes are not parseable), or None
    when there is no snapshot at all. The caller decides how to report that.
    """
    snapshot = originals_path(skins, name)
    if not snapshot.is_file():
        return None
    original = snapshot.read_text(encoding="utf-8")
    prior = path.read_text(encoding="utf-8") if path.is_file() else None
    writer = write if write is not None else atomic_write_text
    writer(path, original)
    try:
        try:
            restored = read_skin_yaml(original)
        except ValueError:
            restored = {}
        if reindex is not None and restored:
            reindex(restored)
    except BaseException:
        if prior is not None:
            writer(path, prior)
        else:
            path.unlink(missing_ok=True)
        raise
    return restored


# The YAML codec and the pending sidecar live in their own modules: both are
# shared by two halves, and neither belongs in a file that must stay under the
# repo's 500-line gate. The names are re-exported here because the dashboard
# loads THIS file by path and takes `dump_skin_yaml`, `yaml_scalar` and
# `refuse_control_characters` off it.
try:  # package import (agent half, tests, tooling)
    from .chroma_pending import (
        PENDING_FILENAME, PENDING_VERSION, ack_pending, pending_corrupt, pending_path,
        pending_state, profile_name, read_pending, write_pending,
    )
    from .chroma_yaml import dump_skin_yaml, read_skin_yaml, refuse_control_characters, yaml_scalar
except ImportError:  # loaded by path by the dashboard: no package to import from
    from chroma_pending import (
        PENDING_FILENAME, PENDING_VERSION, ack_pending, pending_corrupt, pending_path,
        pending_state, profile_name, read_pending, write_pending,
    )
    from chroma_yaml import dump_skin_yaml, read_skin_yaml, refuse_control_characters, yaml_scalar


# --- the ordered write ----------------------------------------------------
#
# A skin is FOUR things that must land together: `<name>.yaml` (the file the
# engine reads), the two mode transports the Desktop resolves each polarity
# through, and the provenance record that lets the picker offer to delete it
# again. The order is the pack importer's (`plugin_api.import_pack`), not a new
# invention, and it is deliberately in this direction:
#
#   the skin file first — it is the artifact; a crash after it leaves a skin we
#   merely cannot manage yet (recoverable, visible) rather than an index entry
#   claiming a file that is not there (a delete that fails forever);
#   the index second — the record is what makes the file a skin Chroma owns;
#   the transports last — they are DERIVED, so they can be re-minted from the
#   record (`plugin_api._ensure_owned_pairs`), and while they are missing the
#   skin still shows, just in one mode.
#
# A failure anywhere after the first write has to leave the tree as it was:
# "partially written" is the state with no honest answer for the user, and it is
# the one this block exists to make impossible.


def _unlink_quietly(path: Path) -> None:
    """Best-effort removal for a rollback: the caller is already reporting a
    failure, and a second exception here would replace the useful one."""
    try:
        path.unlink()
    except OSError:
        pass


def _restore_index_bytes(path: Path, prior: bytes | None) -> None:
    """Put the index file back exactly as it was before this operation.

    BYTES, not the parsed mapping: a rollback must leave the tree
    byte-identical, and re-dumping a JSON object sorts its keys and re-indents
    it — the same meaning, a different file. ``None`` means the file did not
    exist, so restoring it means removing the one this operation created.

    A failure here is logged and dropped: the caller is already unwinding the
    real error, and a second exception would replace it.
    """
    try:
        if prior is None:
            path.unlink(missing_ok=True)
        else:
            atomic_write_text(path, prior.decode("utf-8"))
    except (OSError, UnicodeDecodeError):
        logger.warning(
            "chroma: could not restore the index at %s after a failed write", path, exc_info=True
        )


def _mint_base(value: str) -> str:
    """The slug a minted skin starts from: slugified, then vetted as a MINT.

    `guard_name` refuses a built-in name with a 409, which is right for a route
    about to overwrite something the user chose by name. A mint is the opposite
    case: "Dracula" is a perfectly reasonable thing to ask for, and the honest
    answer is `dracula-2` (V2.3 §6, "the plugin allocates, always") — never a 409
    for a name the caller did not know was taken. So the gate runs with
    ``allow_core=True`` and the built-in is left for `allocate_name`, which runs
    the SAME gate over every candidate and steps past the refusal to the `-2`
    fork. Composing the gate rather than restating its rules is deliberate: two
    copies of "what a skin name may be" drift, and the messages in them fork.

    Slug first, because the caller supplies a human name ("Alpine Morning") and
    the gate vets a token.
    """
    return guard_name(slugify(value), field="name", allow_core=True)


def mint_owned_pair(
    skins_dir: Path,
    name: str,
    light: dict[str, str],
    dark: dict[str, str],
    label: str = "",
    created: list[Path] | None = None,
    write: Callable[[Path, str], None] | None = None,
) -> None:
    """Write the per-mode gateway transports for an owned skin.

    Each transport is a single-mode skin (`colors` = that mode's palette) so the
    Desktop's converter, which reads only `colors`, paints the right palette in
    every mode. Only modes actually present are minted; an empty palette deletes
    any stale transport instead of leaving an orphan.

    ``created`` is the caller's rollback journal: each file this call writes is
    appended as it lands, so a failure on the SECOND transport can still remove
    the FIRST one. Without it the caller can only guess which files are its own.

    ``write`` is the writer seam, resolved when this runs rather than when it was
    imported: ``plugin_api`` passes its own ``_atomic_write_text`` global so a
    test that rebinds that name still intercepts the transports (that rebinding
    is how the dashboard's rollback tests inject a failing write), while a direct
    store call falls through to this module's `atomic_write_text`, which a test
    patches instead. One write path, two honest ways to break it.
    """
    writer = write if write is not None else atomic_write_text
    pairs = (("light", light), ("dark", dark))
    for mode, palette in pairs:
        target = skins_dir / f"{name}-{mode}.yaml"
        if palette:
            data = {"name": f"{name}-{mode}", "description": label or name, "colors": palette}
            try:
                writer(target, dump_skin_yaml(data))
            except OSError as exc:
                # Name the file that actually failed: a three-file mint reports
                # which transport was refused, not just the main skin's name.
                raise OSError(f"could not write {target.name}: {exc}") from exc
            if created is not None:
                created.append(target)
        else:
            try:
                target.unlink()
            except FileNotFoundError:
                pass


def write_owned_skin(
    skins_dir: Path,
    name: str,
    light: dict[str, str],
    dark: dict[str, str],
    label: str = "",
    category: str = "",
) -> tuple[str, dict[str, Any]]:
    """Create an owned skin — record, provenance, both transports — as one write.

    Returns the name actually granted (`dracula` becomes `dracula-2`, never a
    refusal and never a duplicate label) and the provenance record written.

    The whole sequence runs under ONE `index_lock`, because the name is
    allocated from a read of the index: two processes that each read the same
    index and then choose a name choose the SAME name, and the loser's record
    silently disappears under the winner's (the R2-02 loss, one level up from
    the index itself). Holding the lock across the allocation and the write is
    what makes "free" mean free at the moment of use.

    Failure is all-or-nothing:

    * the YAML is serialised before anything is written, so a label carrying a
      control character is refused while the tree is still untouched;
    * an index write that fails takes the skin file back out (the importer's
      rule: a file with no provenance can never be deleted through the UI);
    * a transport that fails takes back every file this call wrote AND the index
      change, so the tree is byte-identical to before the call. The index is
      restored from its own bytes, not from the parsed mapping.

    The original exception always propagates: the caller maps it to its own
    error type, and the useful cause must not be replaced by the rollback's.
    """
    base = _mint_base(name)
    with index_lock(skins_dir):
        try:
            index = read_index_for_update(skins_dir)
        except IndexUnreadableError as exc:
            # Refuse before writing anything: a skin whose provenance we cannot
            # record is a skin the user cannot manage, and the index we would
            # overwrite holds every other skin we own.
            raise StoreRefused(
                500,
                "the skin index is unreadable, so this skin's provenance could not be "
                "recorded; nothing was written. Repair or remove the index file, then retry",
            ) from exc

        index_file = index_path(skins_dir)
        prior_index = index_file.read_bytes() if index_file.is_file() else None

        final_name, _renamed = allocate_name(skins_dir, index, base)
        description = (label or final_name).strip() or final_name
        target = skins_dir / f"{final_name}.yaml"
        payload = dump_skin_yaml(
            {"name": final_name, "description": description, "colors": light}
        )

        atomic_write_text(target, payload)

        record: dict[str, Any] = {
            "source": "chroma",
            "label": description,
            "category": category,
            "importedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        }
        index[final_name] = record
        try:
            write_index(skins_dir, index)
        except OSError:
            _unlink_quietly(target)
            raise

        created: list[Path] = []
        try:
            mint_owned_pair(skins_dir, final_name, light, dark, description, created=created)
        except BaseException:
            # BaseException, not Exception: an interrupted write (Ctrl-C, a
            # cancelled request) leaves the same half-made skin as an I/O error,
            # and the rollback is the whole point of the ordering above.
            for path in reversed(created):
                _unlink_quietly(path)
            _restore_index_bytes(index_file, prior_index)
            _unlink_quietly(target)
            raise

    logger.info("chroma: wrote owned skin %s (%d transport(s))", final_name, len(created))
    return final_name, record


def write_skin_record(
    skins_dir: Path,
    record: dict[str, Any],
    *,
    label: str,
    category: str = "",
) -> tuple[str, dict[str, Any]]:
    """Create an owned skin from a FULL record — the agent's one create.

    ``write_owned_skin`` writes the two-key preview shape the dashboard's import
    path has always written (name, description, `colors`). This writes the whole
    V2.3 record: schema, design spec, both authored palettes, typography, energy
    and provenance. It is a second entry point rather than a refactor of the first
    because the two callers promise different files: an import that suddenly
    carried twenty-five keys would change every existing import, and a tool that
    wrote the two-key shape would ship a skin with one palette (plan §9).

    Everything else is the SAME write, deliberately: the slug comes from `label`
    through `_mint_base` and `allocate_name` under one `index_lock`, the file lands
    first, then the provenance record, then both transports, and any failure after
    the first write leaves the tree byte-identical to before the call.

    ``record`` must already be the complete skin. Its ``name`` is OVERWRITTEN with
    the granted slug before serialising, because the file's own ``name`` has to
    equal its stem (``scripts/check-packs.py:106-107``, and the picker addresses a
    skin by the name in its file). Returns the granted name and the index record.
    """
    base = _mint_base(label)
    with index_lock(skins_dir):
        try:
            index = read_index_for_update(skins_dir)
        except IndexUnreadableError as exc:
            raise StoreRefused(
                500,
                "the skin index is unreadable, so this skin's provenance could not be "
                "recorded; nothing was written. Repair or remove the index file, then retry",
            ) from exc

        index_file = index_path(skins_dir)
        prior_index = index_file.read_bytes() if index_file.is_file() else None

        final_name, _renamed = allocate_name(skins_dir, index, base)
        skin = dict(record)
        skin["name"] = final_name
        if not str(skin.get("label") or "").strip():
            skin["label"] = label.strip() or final_name
        # Serialise BEFORE the first write: a value the writer cannot express
        # (a control character, a list) is refused while the tree is untouched.
        payload = dump_skin_yaml(skin)
        target = skins_dir / f"{final_name}.yaml"

        atomic_write_text(target, payload)

        entry: dict[str, Any] = {
            "source": str(skin.get("source") or "chroma"),
            "label": str(skin.get("label") or label or final_name),
            "category": category,
            "importedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        }
        if skin.get("pack"):
            entry["pack"] = str(skin["pack"])
        index[final_name] = entry
        try:
            write_index(skins_dir, index)
        except OSError:
            _unlink_quietly(target)
            raise

        created: list[Path] = []
        try:
            mint_owned_pair(
                skins_dir,
                final_name,
                skin.get("light_colors") or {},
                skin.get("dark_colors") or {},
                str(skin.get("label") or label or final_name),
                created=created,
            )
        except BaseException:
            for path in reversed(created):
                _unlink_quietly(path)
            _restore_index_bytes(index_file, prior_index)
            _unlink_quietly(target)
            raise

    logger.info("chroma: wrote skin record %s (%d transport(s))", final_name, len(created))
    return final_name, entry
