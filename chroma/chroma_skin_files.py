"""Chroma's skin-file writers — what a skin file contains, and the one ordered create.

The store primitives (where a skin lives and what it may be called) stay in
``chroma_store``. This module imports them; the arrow never points back. Standard
library only: the admission probe imports the agent half in a subprocess with no
Hermes packages, and the dashboard loads this file by path as well as importing
it as a package member.
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

try:  # package import (agent half, tests, tooling)
    from .chroma_store import (
        IndexUnreadableError,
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
]


# --- the skin file --------------------------------------------------------
#
# The YAML writer moved here with the write order below, for the same reason the
# store exists at all: BOTH halves write skin files (the dashboard's routes and
# the agent's tools), and two writers for one shape drift — a key renamed on one
# side is a skin the other half cannot read. The shape is deliberately flat
# (top-level scalars plus string->string maps) because that is what the skin
# engine's parser and the Desktop's converter read; single-quoting with doubled
# quotes is all the escaping it needs.


def refuse_control_characters(text: str, field: str) -> None:
    """Refuse a control character in a string that becomes skin file content.

    A control character has no legitimate use in a skin label or description,
    and some of them are FATAL to the file: inside a single-quoted scalar a
    newline is legal YAML but FOLDS into the value, so a label can inject lines
    of its own (including a `---` document marker), and a NUL makes the Hermes
    engine's parser reject the file outright — the skin then vanishes from the
    CLI while the import reports success.

    The policy is REFUSE, not sanitise: a label is human text, so a control
    character in one is a mistake or an attack, never intent — and silently
    rewriting a user's label would hide the very thing the user needs to see.
    A refusal cannot lose real intent; a sanitiser can.

    It refuses with `StoreRefused(400, ...)` rather than the ``HTTPException``
    it used to raise: FastAPI cannot be imported here (see the module
    docstring), and ``plugin_api`` re-attaches the route's own error type with
    the same status and the same words.
    """
    for ch in text:
        code = ord(ch)
        if code < 0x20 or code == 0x7F:
            raise StoreRefused(
                400,
                f"the {field} may not contain the control character U+{code:04X}; "
                f"a skin label is single-line text",
            )
        # `str.splitlines()` breaks on U+0085, U+2028 and U+2029 as well as CR/LF,
        # and the skin file reader splits on it. A character the READER treats as
        # a line break can never be written into a single-line scalar: it was written
        # raw and read back as a fragment ("Inter\u2028Sans" became "'Inter").
        if ch.splitlines() != [ch]:
            raise StoreRefused(
                400,
                f"the {field} may not contain the line separator U+{code:04X}; "
                f"a skin label is single-line text",
            )


def yaml_scalar(value: Any, field: str = "value") -> str:
    """Emit one YAML scalar, keeping the type the record declared.

    A string is single-quoted with doubled quotes (hex colours, names,
    descriptions), and a control character in it is refused rather than
    escaped: see `refuse_control_characters` for why a refusal is the honest
    answer. An int or a bool is emitted as a BARE literal, never as a quoted
    string — a record that says ``schema_version: 2`` must not come back as
    ``'2'``, because `check-packs.py`, `generate-gallery.py` and
    `regenerate.py` all compare it with ``!= 2`` and would refuse a
    tool-written skin as if it were a different format.
    """
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    text = str(value)
    refuse_control_characters(text, field)
    return "'" + text.replace("'", "''") + "'"


def dump_skin_yaml(data: dict[str, Any]) -> str:
    """Serialise the known skin shape: top-level scalars plus string->string maps.

    Moved verbatim from ``plugin_api._dump_skin_yaml``: same key order (the
    mapping's own), same quoting, byte for byte. The order matters because the
    file is diffed and hand-edited — a rewrite that re-orders keys turns every
    save into a whole-file diff — and because a test parses the bytes back.

    It returns TEXT and writes nothing: a caller that has not yet decided to
    write (a preview, a dry run) can serialise first and refuse before any file
    moves, which is what `write_owned_skin` relies on.
    """
    lines: list[str] = []
    for key, value in data.items():
        if isinstance(value, dict):
            lines.append(f"{key}:")
            for inner_key, inner_value in value.items():
                lines.append(f"  {inner_key}: {yaml_scalar(inner_value, inner_key)}")
        else:
            lines.append(f"{key}: {yaml_scalar(value, key)}")
    return "\n".join(lines) + "\n"


def _unscalar(value: str) -> str:
    """Undo `yaml_scalar`: strip one layer of single quotes, un-double any inside.

    The dashboard has this same helper (``plugin_api._unscalar``) because it reads
    the same files; both are three lines over the SAME writer, so they cannot
    disagree about a shape only this module emits.
    """
    if len(value) >= 2 and value[0] == "'" and value[-1] == "'":
        return value[1:-1].replace("''", "'")
    return value


def _typed(value: str) -> Any:
    """Undo `yaml_scalar`, including the TYPE: the exact inverse of the writer.

    A quoted token is text by definition ('2' is a string). An unquoted token is
    read back as the literal the writer emitted: an integer or a boolean. Without
    this the reader returns '2' for `schema_version: 2`, and an in-place edit then
    writes the quoted string back — the file changes format on every save, and
    three validators in this repo (`check-packs.py`, `generate-gallery.py`,
    `regenerate.py`) compare that field with `!= 2`.
    """
    if len(value) >= 2 and value[0] == "'" and value[-1] == "'":
        return value[1:-1].replace("''", "'")
    if value in ("true", "false"):
        return value == "true"
    if value.lstrip("-").isdigit():
        return int(value)
    return value


def read_skin_yaml(text: str) -> dict[str, Any]:
    """Parse the flat shape `dump_skin_yaml` writes: top-level `key: 'v'` scalars
    plus nested `key:` blocks of indented `inner: 'v'`.

    The inverse of the writer above, for the one caller that must READ a skin it
    did not author before rewriting it: an in-place edit layers new seeds over the
    record already on disk and must not drop the fonts or metadata it does not
    touch. Not a general YAML parser — anything it does not model is left out of
    the result rather than guessed at, exactly like the dashboard's reader.
    """
    data: dict[str, Any] = {}
    current: dict[str, Any] | None = None
    for raw in text.splitlines():
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        if raw[:1] in (" ", "\t"):
            if current is not None:
                key, _, value = raw.strip().partition(":")
                current[key.strip()] = _typed(value.strip())
            continue
        key, _, value = raw.partition(":")
        key = key.strip()
        value = value.strip()
        if value == "":
            current = {}
            data[key] = current
        else:
            current = None
            data[key] = _typed(value)
    return data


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


