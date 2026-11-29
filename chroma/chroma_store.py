"""Chroma's skin store — the primitives both halves share. Standard library only.

Two module INSTANCES of Chroma's Python half read and write this store: the
dashboard mounts ``dashboard/plugin_api.py`` BY FILE PATH
(``hermes_cli/web_server_dashboard.py:1400``) while the agent imports the same
package (``hermes_cli/plugins_loader.py:817``). A shared ``threading.Lock``
therefore protects nothing across them, so the lock that orders two instances —
and two processes — is the FILE lock below (``.chroma/chroma-atomic.lock``),
lifted from ``plugin_api.py``; it is not a new mechanism.

The second reason this module exists: ``register()`` may import it. The host's
admission probe imports the entrypoint in a scratch subprocess with no Hermes
packages available, so nothing here may import FastAPI, pydantic or
``dashboard/plugin_api``. Every import below is standard library.

THE ONE DESIGN RULE: the resolved skins directory is a PARAMETER on every
function that touches the store. The home is resolved PER REQUEST by the
dashboard (``plugin_api._home()``) and every backend test pins it by rebinding
``plugin_api.HERMES_HOME``; reading it here would break that. The two
convenience resolvers at the bottom are for the AGENT half, which has no
plugin_api to ask.

FastAPI stays in ``plugin_api.py``. The store refuses with ``StoreRefused``
(a status and a client-safe message); plugin_api translates it into the
``HTTPException`` the routes have always raised.
"""

from __future__ import annotations

import contextlib
import json
import logging
import os
import re
import shutil
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

if os.name == "nt":  # stdlib only, on both platforms
    import msvcrt
else:  # pragma: no cover - exercised on POSIX hosts
    import fcntl

logger = logging.getLogger(__name__)


# --- provenance -----------------------------------------------------------
#
# Nothing in a skin YAML says who wrote it, so "delete the skins we imported"
# has no honest implementation from the files alone — a filename heuristic would
# eventually delete a skin the user wrote by hand. A sidecar index records it.
#
# It lives in a SUBDIRECTORY, which matters: the skin engine globs top-level
# *.yaml only (non-recursive), so this file can never appear as a skin in the CLI.

SIDECAR_DIRNAME = ".chroma"
INDEX_FILENAME = "index.json"
TRASH_DIRNAME = "_trash"

# Everything Chroma mints for a scene is named `theme-picker-<scene>-<mode>.yaml`
# at the top level of the skins dir — literally the file the CLI reads. That makes
# it both the proof a scene exists AND the authored palette a Reset restores.
TRANSPORT_PREFIX = "theme-picker-"

# Concurrency model, established from the host source AND from the two instance
# objects this code actually has:
#   * `hermes_cli/web_server_dashboard.py` mounts the router BY PATH, while the
#     agent imports the same file as a package module. Two module objects mean
#     two thread locks and one index file; a threading lock alone cannot order
#     them (R2-02, reproduced with two concurrent forks).
#   * Inside one module instance every endpoint is a sync `def`, so Starlette
#     runs it via `run_in_threadpool`: concurrent requests are THREADS.
# So `index_lock()` takes a thread lock FIRST and a stdlib file lock SECOND, and
# every mutating site uses that one context manager. Reads that tolerate a
# missing file never take either lock.
# It guards the whole read-modify-write of the index, because the loss happens
# between the read and the write, not inside either one.
_INDEX_LOCK_FILENAME = "chroma-atomic.lock"  # one file, across instances/processes
_INDEX_LOCK_WAIT_SECONDS = 5.0
_STORE_THREAD_LOCK = threading.Lock()        # default: threads inside one module instance


class StoreRefused(Exception):
    """A refusal whose wording is safe to show the user.

    The store cannot raise ``HTTPException`` (FastAPI must never be imported
    here), so a refusal travels as this: a status and a message with no
    filesystem detail. ``plugin_api`` turns it back into the same
    ``HTTPException`` the routes have always raised, and keeps the raw cause
    (``__cause__``) in the server log.
    """

    def __init__(self, status: int, detail: str) -> None:
        self.status = status
        self.detail = detail
        super().__init__(detail)


class IndexUnreadableError(RuntimeError):
    """The provenance index exists but cannot be read as a JSON object.

    Raised by every path that is about to WRITE the index: an unread index means
    we cannot know what we own, and persisting that ignorance would delete the
    user's provenance. `backup` is where a copy of the bad file was put (or None
    if even the copy failed)."""

    def __init__(self, path: Path, backup: Path | None, reason: object) -> None:
        self.path = path
        self.backup = backup
        self.reason = reason
        where = f"a copy was kept at {backup}" if backup else "a copy could not be kept"
        super().__init__(
            f"the skin provenance index at {path} is unreadable ({reason}); "
            f"refusing to overwrite it and lose every record it holds — {where}. "
            f"Repair or remove the file, then retry."
        )


def atomic_write_text(path: Path, text: str) -> None:
    """Write via a sibling temp file then os.replace, so the gateway's skin watcher
    never observes a half-written YAML (and never a partial palette).

    The temp name is **unique per write** (`mkstemp`), not a fixed `<name>.tmp`.
    A fixed name is a shared resource: two writers — two concurrent imports, or
    the index rewrite racing a skin write — collide on it and the second gets
    ``PermissionError`` from ``os.replace`` on Windows. The temp sits in the
    target's own directory so the replace stays a same-volume atomic rename.
    """
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=path.name + ".", suffix=".tmp")
    tmp = Path(tmp_name)
    try:
        # The fd came from mkstemp, so write through it: no second path lookup,
        # and the temp name is never reopened by anything else.
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
        os.replace(tmp, path)
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise


def index_path(skins_dir: Path) -> Path:
    d = skins_dir / SIDECAR_DIRNAME
    d.mkdir(parents=True, exist_ok=True)
    return d / INDEX_FILENAME


def quarantine_index(path: Path) -> Path | None:
    """Copy an unreadable index beside itself (timestamped). COPY, not move: the
    original stays where the user expects it for manual repair, and the response
    can point at a file that holds the exact bytes we could not parse."""
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-%f")
    backup = path.with_name(f"{path.name}.unreadable-{stamp}")
    try:
        shutil.copy2(path, backup)
    except OSError:
        return None
    return backup


def read_index(skins_dir: Path) -> dict[str, Any]:
    """Return the provenance index for READ-ONLY use, or an empty one if it is
    missing or corrupt.

    A corrupt index must never take the picker down: an unreadable file means we
    have lost the record of what we own, and the safe reading of that is "nothing
    is ours" — F1 then refuses to delete, which is the recoverable direction.

    This lenient reading is for *showing*, never for *writing*. Anything that may
    write the index must go through `read_index_for_update`, because persisting
    this `{}` is precisely how a corrupt index becomes data loss.
    """
    p = index_path(skins_dir)
    if not p.is_file():
        return {}
    try:
        parsed = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        logger.warning("chroma index unreadable at %s; treating as empty for read-only views", p)
        return {}
    return parsed if isinstance(parsed, dict) else {}


def read_index_for_update(skins_dir: Path) -> dict[str, Any]:
    """Read the index for a path that is about to write it.

    Identical to `read_index` for a missing or valid file, but a file that is
    PRESENT and unreadable is fatal rather than `{}`: the caller must not write an
    index derived from a failed read. The bad file is copied aside first, so the
    provenance survives even when a truncated write or an interloper left it
    broken. Callers hold the store lock.
    """
    p = index_path(skins_dir)
    if not p.is_file():
        return {}
    try:
        parsed = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise IndexUnreadableError(p, quarantine_index(p), exc) from exc
    if not isinstance(parsed, dict):
        raise IndexUnreadableError(p, quarantine_index(p), "the file is not a JSON object")
    return parsed


def write_index(skins_dir: Path, index: dict[str, Any]) -> None:
    atomic_write_text(index_path(skins_dir), json.dumps(index, indent=2, sort_keys=True) + "\n")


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
    """Emit one YAML scalar. Only plain strings reach here (hex colours, names,
    descriptions), so single-quoting with doubled quotes is sufficient.

    A control character is refused rather than escaped: see
    `refuse_control_characters` for why a refusal is the honest answer.
    """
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


def lock_one_byte(fd: int) -> None:
    """One non-blocking byte lock, stdlib-only on either platform."""
    if os.name == "nt":
        msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
    else:  # pragma: no cover - exercised on POSIX hosts
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)


def unlock_one_byte(fd: int) -> None:
    if os.name == "nt":
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
    else:  # pragma: no cover - exercised on POSIX hosts
        fcntl.flock(fd, fcntl.LOCK_UN)


def acquire_file_lock(lock_path: Path) -> int:
    """Open one lock file and wait, bounded, for a single byte lock.

    The wait is short on purpose: a lock held by a dead process is released by
    the OS when its handle closes, and a live one is not worth hanging a request.
    A timeout is a retryable refusal, never a 500 carrying a filesystem path.

    Takes the path so EVERY store file can share one discipline: the index and
    the categories file are both whole-file read-modify-writes, and a thread
    lock alone lets two module objects interleave them.
    """
    retry = "the skin store is busy; retry in a moment"
    try:
        fd = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o600)
    except OSError as exc:
        logger.error("chroma: %s: %s", retry, exc, exc_info=True)
        raise StoreRefused(503, retry) from exc
    deadline = time.monotonic() + _INDEX_LOCK_WAIT_SECONDS
    while True:
        try:
            lock_one_byte(fd)
            return fd
        except OSError as exc:
            if time.monotonic() >= deadline:
                os.close(fd)
                logger.error("chroma: %s: %s", retry, exc, exc_info=True)
                raise StoreRefused(503, retry) from exc
            time.sleep(0.05)


def release_file_lock(fd: int) -> None:
    try:
        unlock_one_byte(fd)
    except OSError:
        pass  # the close below releases it on every supported platform
    finally:
        os.close(fd)


@contextlib.contextmanager
def index_lock(skins_dir: Path, thread_lock: threading.Lock | None = None):
    """The single guard for every index mutation: threads AND module instances.

    The thread lock stays inside: a file lock orders processes and independent
    module objects, a threading lock orders threads that share one object. The
    file lock is taken only by mutating routes; read-only views never call this.

    ``thread_lock`` is passed by ``plugin_api`` so each module INSTANCE keeps its
    own thread lock (`_INDEX_LOCK`), exactly as before the extraction — the file
    lock, not the shared default, is what spans instances.
    """
    lock = thread_lock if thread_lock is not None else _STORE_THREAD_LOCK
    with lock:
        fd = acquire_file_lock(index_path(skins_dir).with_name(_INDEX_LOCK_FILENAME))
        try:
            yield
        finally:
            release_file_lock(fd)


# --- names ----------------------------------------------------------------
#
# A skin's name becomes a path, an index key and a config value, so the gate that
# vets it is shared by every route that creates one. It refuses rather than
# rewriting: a silently renamed skin is a skin the user cannot find.

MAX_SKIN_NAME_CHARS = 64

# Names Chroma must never mint, because a built-in already owns them.
#
# This is the UNION of the two sets that actually matter, and the union is the
# point. The Desktop plugin refuses to register anything in its own
# CORE_DESKTOP_THEMES (nous, midnight, ember, mono, cyberpunk, slate), while the
# skin engine ships built-ins of its own. Guarding with only one half mints a
# skin the other half refuses: a file the CLI can see and the Desktop silently
# ignores.
CORE_NAMES = frozenset(
    {
        # Desktop theme names the picker must not shadow.
        "nous", "midnight", "ember", "mono", "cyberpunk", "slate",
        # skin-engine built-ins.
        "default", "classic", "minimal", "nord", "dracula",
        "monokai", "solarized-light", "solarized-dark", "ansi",
    }
)

# A slug is a single word-like token: safe for a flat filename and for config keys.
_SLUG_RE = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")

# Windows reserves these as device names, with or without an extension: a file
# called `con.yaml` is not a file at all, it is the console device — the write
# silently goes nowhere and the gateway never sees a skin, or the create fails
# outright. They are legal by `_SLUG_RE`, so they need an explicit refusal; the
# allowlist shape is right, this is a hole in it.
WINDOWS_RESERVED_NAMES = frozenset(
    {"con", "prn", "aux", "nul"}
    | {f"com{i}" for i in range(1, 10)}
    | {f"lpt{i}" for i in range(1, 10)}
)


def check_name_length(name: str, field: str) -> None:
    """Refuse a name too long to be a filename, naming the limit.

    A name this backend mints becomes a file, and the filesystem's own limit
    (255 bytes on ext4/NTFS) is not a validation rule the user can act on."""
    if len(name) > MAX_SKIN_NAME_CHARS:
        raise StoreRefused(400, f"{field} is too long (max {MAX_SKIN_NAME_CHARS} characters)")


def is_unsafe_name(name: str) -> bool:
    # Only strict slugs reach the filesystem; anything else is path-traversal
    # or a weird identifier which we simply refuse. A reserved device name is a
    # legal slug that is still not writable on Windows.
    return not bool(_SLUG_RE.match(name)) or name in WINDOWS_RESERVED_NAMES


def slugify(value: str) -> str:
    """Turn a human name into a slug: lower-case, hyphens, nothing else.

    Deliberately UNBOUNDED. This is the normaliser every lookup uses, and a name
    that was stored before a cap existed must still normalise to itself so a route
    can address it. The cap belongs to the two callers that MINT something new:
    the category-id minter in plugin_api, and the pack routes, which refuse an
    overlong name outright rather than silently shortening what the user typed.
    """
    return re.sub(r"[^a-z0-9]+", "-", (value or "").strip().lower()).strip("-")


def refuse_reserved_prefix(clean: str, field: str) -> None:
    """Refuse a name in the derived-transport namespace.

    `theme-picker-*` files in the skins dir are mode-locked transports, not owned
    skins: `_owned_skin_count` excludes them, so a user skin with that prefix was
    counted nowhere and minted past the cap (five at a cap of one, proven), and one
    named after a built-in transport could become that built-in's authored palette.
    The prefix is reserved, so the hole closes at the name gate rather than in the
    counter.
    """
    if clean.startswith(TRANSPORT_PREFIX):
        raise StoreRefused(
            400,
            f"{field} may not start with '{TRANSPORT_PREFIX}' — the prefix is reserved "
            f"for the derived mode transports",
        )


def refuse_derived_name(clean: str, field: str) -> None:
    """Refuse a skin name in the derived-transport namespace.

    Every owned skin is projected into `<skin>-light.yaml` and
    `<skin>-dark.yaml`. Allowing a first-class skin to take one of those names
    gives TWO store entries one file: whichever skin writes last replaces the
    other's palette, and deleting the owner trashes the other's file. Refuse at
    creation, where the caller can choose another name, rather than at mint time,
    where the collision is a 500 after files have moved.
    """
    if clean.endswith(("-light", "-dark")):
        raise StoreRefused(
            400,
            f"{field} may not end with '-light' or '-dark' — those names are "
            "reserved for the per-mode transports derived from a skin",
        )


def guard_name(value: str, *, field: str, allow_derived: bool = False,
               allow_core: bool = False) -> str:
    """Normalise and vet a user-supplied skin name. The name becomes a path.

    Creating a name reserves the transport suffix namespace. Lookup paths such
    as delete, export and a rename's SOURCE pass ``allow_derived=True``: a skin
    written before this rule must stay readable and removable.

    ``allow_core=True`` is for a MINT (V2.3 §6, "the plugin allocates,
    always"): there a built-in name is not refused, it is stepped around by
    `allocate_name`, which runs this gate over every candidate and takes the
    first that passes — `dracula` becomes `dracula-2`. Every other rule still
    applies, because the string still becomes a path. The default is False, so
    every route that names an EXISTING skin keeps its 409.
    """
    clean = (value or "").strip().lower()
    if is_unsafe_name(clean):
        raise StoreRefused(400, f"{field} must be a slug (lower-case, hyphens)")
    check_name_length(clean, field)
    refuse_reserved_prefix(clean, field)
    if not allow_derived:
        refuse_derived_name(clean, field)
    if not allow_core and clean in CORE_NAMES:
        raise StoreRefused(409, f"'{clean}' is a built-in skin")
    return clean


# How many names a fork tries before giving up: `<base>` itself, then
# `<base>-2` … `<base>-50`. The bound stops a pathological base from walking
# the directory forever; when it is hit the honest answer is a refusal.
MAX_DUPLICATE_NAMES = 50


def allocate_name(skins_dir: Path, index: dict[str, Any], base: str) -> tuple[str, bool]:
    """The first free fork name for `base`, and whether it differs from `base`.

    "Free" means BOTH no file on disk AND no record in the index: either alone
    would collide — a file this call would overwrite, or a name the picker still
    resolves. Callers hold the store lock, so the check and the write are one step.

    The suffix is part of the LENGTH budget, not an afterthought. Appending `-2`
    to an already-capped name produced a 66-character file the writer accepted
    and every name-addressed route then refused, so the base is shortened to fit
    and the candidate is passed through the full name guard before use.
    """
    for attempt in range(MAX_DUPLICATE_NAMES):
        suffix = "" if attempt == 0 else f"-{attempt + 1}"
        if len(base) + len(suffix) > MAX_SKIN_NAME_CHARS:
            base = base[: MAX_SKIN_NAME_CHARS - len(suffix)]
        candidate = base + suffix
        try:
            candidate = guard_name(candidate, field="new name")
        except StoreRefused:
            continue
        if candidate in index or (skins_dir / f"{candidate}.yaml").exists():
            continue
        return candidate, candidate != base
    raise StoreRefused(
        400,
        f"no usable free name for '{base}' fits within {MAX_SKIN_NAME_CHARS} "
        "characters; choose a shorter name",
    )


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


# --- the agent half's resolvers -------------------------------------------
#
# The dashboard resolves the home per request (`plugin_api._home()`), so it passes
# the resolved skins dir in. The agent half has no plugin_api — and must not import
# it — so it resolves the same default the host documents: `HERMES_HOME`, else
# `~/.hermes`. These two read the environment; nothing else here does.


def hermes_home() -> Path:
    """The host's home for THIS process: `HERMES_HOME`, else `~/.hermes`."""
    return Path(os.environ.get("HERMES_HOME", os.path.expanduser("~/.hermes")))


def skins_dir(home: Path | None = None) -> Path:
    """`<home>/skins` — resolved, never created. The dashboard's `_skins_dir()`
    creates it; a reporting caller must be able to say the directory is absent."""
    return (Path(home) if home is not None else hermes_home()) / "skins"
