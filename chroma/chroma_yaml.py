"""Chroma's tiny YAML codec — the one shape a skin file takes, written and read.

A skin file is deliberately flat: top-level scalars plus one level of
string->string map, which is all the skin engine's parser and the Desktop's
converter read. That is why a hand-rolled codec is enough here, and why it must
be symmetric: `dump_skin_yaml` and `read_skin_yaml` are inverses, and the TYPE
takes part in that symmetry. A record saying `schema_version: 2` must come back
as the integer 2, because `check-packs.py`, `generate-gallery.py` and
`regenerate.py` all compare that field with `!= 2`; a quoted `'2'` is a skin
they refuse as a different format.

Standard library only: the admission probe loads the agent half in a subprocess
where no Hermes packages exist, and the dashboard loads this file by path as
well as importing it as a package member.
"""

from __future__ import annotations

from typing import Any

try:  # package import (agent half, tests, tooling)
    from .chroma_store import StoreRefused
except ImportError:  # loaded by path by the dashboard: no package to import from
    from chroma_store import StoreRefused

__all__ = ["refuse_control_characters", "yaml_scalar", "dump_skin_yaml", "read_skin_yaml"]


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
