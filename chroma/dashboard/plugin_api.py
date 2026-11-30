"""Chroma plugin — backend API (unified package).

Mounted at /api/plugins/chroma/ by the dashboard plugin system.

The single endpoint writes an imported TweakCN theme as a real Hermes skin
YAML (top-level <hermes home>/skins/<slug>.yaml) so the gateway's skin
watcher broadcasts it and every live surface follows. The desktop plugin then
activates the new skin via 'config.set' (display.skin), which fires
skin.changed to every connected Desktop and CLI.

The colour mapping below is the source of truth shared with the UI's
cssColorToHex / tweakcnColors pipeline, so both produce the same palette.
"""

from __future__ import annotations

import contextlib
import json
import logging
import os
import re
import threading
import unicodedata
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

# `shutil`, `tempfile`, `time`, `msvcrt` and `fcntl` were here for the store
# primitives and left with them: the atomic write, the copy-aside and the lock
# live in `chroma_store.py` now, and this file must not reimplement any of them.

# --- the shared store -------------------------------------------------------
#
# The store primitives (atomic write, index, file lock, name gate, allocator)
# live in `chroma/chroma_store.py`, a stdlib-only module BOTH halves import.
# The import form matters: the dashboard loads THIS FILE BY PATH, so a relative
# import has no package to resolve against there, while the agent half and the
# tests import it as a package member. Resolve the store ONCE, here, never per
# call — a second store object would be a second set of constants and a second
# thread lock, which is the defect this extraction exists to fix.
# The skin-file writers live in `chroma/chroma_skin_files.py`: they import these
# primitives, never the reverse, so the two contracts stay separable.
try:  # package import (agent half, tests, tooling)
    from .. import chroma_store as _store
except ImportError:  # loaded by path by the dashboard: no package to import from
    import importlib.util
    import sys

    _store = sys.modules.get("chroma_store")
    if _store is None:
        _store_path = Path(__file__).resolve().parent.parent / "chroma_store.py"
        _spec = importlib.util.spec_from_file_location("chroma_store", _store_path)
        _store = importlib.util.module_from_spec(_spec)
        sys.modules["chroma_store"] = _store
        _spec.loader.exec_module(_store)

# The skin-file writers are resolved the SAME way, for the SAME reason: the
# dashboard loads this file by path, while the agent half and tests use the
# package. One module object per path, never one per call.
try:  # package import (agent half, tests, tooling)
    from .. import chroma_skin_files as _skin_files
except ImportError:  # loaded by path by the dashboard: no package to import from
    import importlib.util
    import sys

    _skin_files = sys.modules.get("chroma_skin_files")
    if _skin_files is None:
        _skin_files_path = Path(__file__).resolve().parent.parent / "chroma_skin_files.py"
        # chroma_skin_files imports its siblings (chroma_store, chroma_yaml,
        # chroma_pending) by plain name once the package branch fails, so its own
        # directory has to be importable before we execute it.
        if str(_skin_files_path.parent) not in sys.path:
            sys.path.insert(0, str(_skin_files_path.parent))
        _spec = importlib.util.spec_from_file_location("chroma_skin_files", _skin_files_path)
        _skin_files = importlib.util.module_from_spec(_spec)
        sys.modules["chroma_skin_files"] = _skin_files
        _spec.loader.exec_module(_skin_files)

# The four writers keep their names and their callers; only the module they come
# from changed. The wrappers below and `_http_refusals()` are untouched.
dump_skin_yaml = _skin_files.dump_skin_yaml
mint_owned_pair = _skin_files.mint_owned_pair
refuse_control_characters = _skin_files.refuse_control_characters
yaml_scalar = _skin_files.yaml_scalar

# Constants are imported by name so no call site changes: `SIDECAR_DIRNAME`,
# `TRANSPORT_PREFIX` and friends are read all over this file.
CORE_NAMES = _store.CORE_NAMES
INDEX_FILENAME = _store.INDEX_FILENAME
MAX_DUPLICATE_NAMES = _store.MAX_DUPLICATE_NAMES
MAX_SKIN_NAME_CHARS = _store.MAX_SKIN_NAME_CHARS
SIDECAR_DIRNAME = _store.SIDECAR_DIRNAME
TRANSPORT_PREFIX = _store.TRANSPORT_PREFIX
TRASH_DIRNAME = _store.TRASH_DIRNAME
WINDOWS_RESERVED_NAMES = _store.WINDOWS_RESERVED_NAMES
IndexUnreadableError = _store.IndexUnreadableError
StoreRefused = _store.StoreRefused
acquire_file_lock = _store.acquire_file_lock
atomic_write_text = _store.atomic_write_text
allocate_name = _store.allocate_name
check_name_length = _store.check_name_length
guard_name = _store.guard_name
index_lock = _store.index_lock
index_path = _store.index_path
is_unsafe_name = _store.is_unsafe_name
quarantine_index = _store.quarantine_index
read_index = _store.read_index
read_index_for_update = _store.read_index_for_update
refuse_derived_name = _store.refuse_derived_name
refuse_reserved_prefix = _store.refuse_reserved_prefix
release_file_lock = _store.release_file_lock
slugify = _store.slugify
write_index = _store.write_index

HERMES_HOME: Path | None = None
"""An explicit override for <hermes home>.

`None` means "resolve it per request" (see `_home`). A `Path` pins it — which
is how a test run, or an explicit deployment, stays away from the real Hermes
home. The value is read at CALL time, so assigning to it redirects every path
helper at once."""


def _home() -> Path:
    """Resolve <hermes home> for THIS request.

    The host's home is CONTEXT-LOCAL: `hermes_constants.get_hermes_home()`
    reads a ContextVar that the plugin router's per-profile dependency sets for
    the request. This module is imported ONCE, so a home frozen at import time
    sends every profile's request to the LAUNCH profile's directory — an import
    scoped to profile B lands in profile A's `skins/`. Resolving per call is
    what makes `?profile=` mean anything.

    The static override wins when it is set: it is how a test run stays out of
    the real <hermes home>."""
    if HERMES_HOME is not None:
        return Path(HERMES_HOME)
    try:
        from hermes_constants import get_hermes_home  # documented way to resolve <hermes home>
        return Path(get_hermes_home())
    except Exception:  # pragma: no cover - fallback for direct import
        return Path(os.environ.get("HERMES_HOME", os.path.expanduser("~/.hermes")))


# This module deliberately imports NOTHING private from the Hermes core.
# The catalog admission lint refuses `utils.*` / `hermes_yaml` (rule 9: public
# surfaces only, since they can break on any release), so the small skin shape
# below is serialised here and written atomically with the standard library.


def _refuse_control_characters(text: str, field: str) -> None:
    """Refuse a control character in a string that becomes skin file content.

    The rule and its reasoning live in `chroma_skin_files.refuse_control_characters`
    now (P2), because the agent half writes the same files. The name stays here
    because the pack preview calls it BY THIS NAME, and the store refuses with
    `StoreRefused` — `_http_refusals` re-attaches this route's own 400 with the
    same words, which is what the pane's error message carries.
    """
    with _http_refusals():
        refuse_control_characters(text, field)


def _yaml_scalar(value: Any, field: str = "value") -> str:
    """Emit one YAML scalar; the store's writer, refused as an `HTTPException`.

    Only plain strings reach here (hex colours, names, descriptions), so
    single-quoting with doubled quotes is sufficient. Kept as a name because it
    is the seam `_dump_skin_yaml` was built from and tests address the writer
    through this module.
    """
    with _http_refusals():
        return yaml_scalar(value, field)


def _dump_skin_yaml(data: dict[str, Any]) -> str:
    """Serialise the known skin shape: top-level scalars plus string->string maps.

    The body moved to `chroma_skin_files.dump_skin_yaml` (P2) so the agent half writes
    the byte-identical file; this wrapper keeps the name the routes and tests
    call and turns the store's refusal back into the `HTTPException(400)` a label
    with a control character has always raised here.
    """
    with _http_refusals():
        return dump_skin_yaml(data)


# `_atomic_write_text` is the store's `atomic_write_text`. An assignment alias,
# not a wrapper: every call site in this file resolves the module global at call
# time, which is what keeps `api._atomic_write_text = <flaky>` (the rollback
# tests) intercepting the real writes.
_atomic_write_text = atomic_write_text


# --- provenance -----------------------------------------------------------
#
# Nothing in a skin YAML says who wrote it, so "delete the skins we imported"
# has no honest implementation from the files alone — a filename heuristic would
# eventually delete a skin the user wrote by hand. A sidecar index records it.
#
# It lives in a SUBDIRECTORY, which matters: the skin engine globs top-level
# *.yaml only (non-recursive), so this file can never appear as a skin in the CLI.
#
# The names, the thread+file lock discipline and the readers/writers live in
# `chroma_store.py`; the wrappers below pass the PER-REQUEST skins dir in, which
# is why the home is still resolved here and nowhere in the store.

# Concurrency model, unchanged by the extraction, now owned by the store:
#   * `hermes_cli/web_server_dashboard.py` mounts this router BY PATH, while the
#     agent imports the same file as a package module. Two module objects mean
#     two `_INDEX_LOCK` objects and one index file; a threading lock alone cannot
#     order them (R2-02, reproduced with two concurrent forks).
#   * Inside one module instance every endpoint is a sync `def`, so Starlette
#     runs it via `run_in_threadpool`: concurrent requests are THREADS.
# So `_index_lock()` below takes the thread lock FIRST and the store's stdlib
# FILE lock SECOND (`chroma-atomic.lock`), and every mutating site uses that one
# context manager. Reads that tolerate a missing file never take either lock.
# The thread lock stays HERE, per module instance, because a shared one would be
# an illusion across instances — the file lock is what actually spans them.
_INDEX_LOCK = threading.Lock()          # threads inside one module instance


def _skins_dir() -> Path:
    """`<hermes home>/skins` for THIS request — created, because every writer
    assumes it exists. The home itself is resolved per call (see `_home`)."""
    d = _home() / "skins"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _index_path() -> Path:
    """`<skins>/.chroma/index.json` for THIS request's home."""
    return index_path(_skins_dir())


def _profile_name() -> str:
    """The profile THIS request is for — the pending sidecar's key.

    The home is already per-request (`_home`), so the NAME comes from its shape,
    and the rule lives in the store so the agent's tool (which writes the record)
    and these routes (which read and ack it) can never key it differently:
    `<root>/profiles/<name>` is that profile, anything else is the profile a
    launcher pinned (`HERMES_PROFILE_NAME`/`HERMES_PROFILE`) or "default".
    """
    return _skin_files.profile_name(_home())


# `quarantine_index` is the store's, and the overrides/categories readers use it
# too: the same copy-aside discipline for every sidecar file.
_quarantine_index = quarantine_index


def _unlink_quietly(path: Path) -> None:
    """Best-effort removal for a rollback: the caller is already reporting a
    failure, and a second exception here would replace the useful one."""
    try:
        path.unlink()
    except OSError:
        pass


def _restore_moved_files(moves: list[tuple[Path, Path]]) -> str:
    """Undo a journal of ``(original, current)`` moves, newest first.

    A multi-file operation (rename, trash, pack delete) fails part-way through:
    the first file has already moved when the second one is refused. Restoring
    every move in reverse is what keeps the disk and the index in sync after a
    500. Problems are reported in the returned note instead of replacing the
    exception that caused the rollback — never hide the original failure.
    """
    notes: list[str] = []
    for source, current in reversed(moves):
        if not current.is_file():
            continue
        if source.exists():
            notes.append(f"{source.name} already exists; kept {current.name}")
            continue
        try:
            os.replace(current, source)
        except OSError as exc:
            notes.append(_safe_error(exc, f"could not restore {current.name}"))
    return "; ".join(notes)


def _companion_transport_names(
    name: str, record: dict[str, Any] | None = None, skins_dir: Path | None = None
) -> list[str]:
    """Names of `<name>`'s on-disk mode transports, plus any gateway alias the
    index records for it. Only files that exist are returned: a stale gateway
    entry must not make a delete or a listing guess at a file that is gone."""
    directory = skins_dir or _skins_dir()
    names = {
        f"{name}-{mode}"
        for mode in ("light", "dark")
        if (directory / f"{name}-{mode}.yaml").is_file()
    }
    gateway = (record or {}).get("gateway")
    if isinstance(gateway, dict):
        for value in gateway.values():
            if isinstance(value, str) and value and value != name:
                if (directory / f"{value}.yaml").is_file():
                    names.add(value)
    return sorted(names)


def _trash_skin_group(
    name: str, stamp: str, record: dict[str, Any] | None = None
) -> list[tuple[Path, Path]]:
    """Move a skin and its companion transports into the recoverable trash.

    The group is one journal: if ANY move fails, all moves already made are
    restored before the 500 is raised, so the caller's index entry still
    describes files that exist. A failed transport trash is never silently
    swallowed — a half-deleted skin is worse than a loud error.
    """
    directory = _skins_dir()
    trash = _trash_dir()
    targets = [directory / f"{name}.yaml"]
    targets.extend(
        directory / f"{transport}.yaml"
        for transport in _companion_transport_names(name, record, directory)
    )
    moves: list[tuple[Path, Path]] = []
    current = targets[0]
    try:
        for current in targets:
            if not current.is_file():
                continue
            destination = trash / f"{current.stem}-{stamp}.yaml"
            os.replace(current, destination)
            moves.append((current, destination))
    except OSError as exc:
        note = _restore_moved_files(moves)
        detail = _safe_error(exc, f"could not move {current.name} to the trash")
        raise HTTPException(500, f"{detail}; {note}" if note else detail) from exc
    return moves


def _sweep_skin_everywhere(name: str, record: dict[str, Any] | None, stamp: str) -> None:
    """Remove every trace of `name` from the sidecar stores and top-level files.

    Shapes verified at source, not guessed: `overrides.json` is one JSON object
    KEYED BY SCENE SLUG; each `packs/<slug>.json` holds a `members` LIST of skin
    names; the index's `gateway` map mints `<name>-light`/`<name>-dark`; and an
    override's mode transports are `theme-picker-<name>-<mode>.yaml`.

    This is the ONE owner of a skin's footprint. Callers invoke it only AFTER
    they have moved or trashed the skin, so a failed write here cannot leave an
    owned record pointing at a half-swept set of files. Everything moved goes to
    the same trash batch (`stamp`); nothing is silently unlinked. An emptied pack
    record is kept — whether to remove the pack is the user's decision.
    """
    # The caller's journal has already trashed the main file and its known
    # companions. This second pass catches gateway aliases and, on rename, the
    # old name's transports that the fixed -light/-dark move cannot see.
    _trash_skin_group(name, stamp, record)
    for mode in EDITOR_MODES:
        path = _transport_path(name, mode)
        if path.is_file():
            try:
                os.replace(path, _trash_dir() / f"{path.stem}-{stamp}.yaml")
            except OSError as exc:
                raise HTTPException(
                    500, _safe_error(exc, f"could not move {path.name} to the trash")
                ) from exc

    with _overrides_lock():
        try:
            overrides = _read_overrides_for_update()
        except IndexUnreadableError as exc:
            raise _index_error(exc) from exc
        if name in overrides:
            overrides.pop(name, None)
            try:
                _write_overrides(overrides)
            except OSError as exc:
                raise HTTPException(
                    500,
                    _safe_error(exc, "could not sweep the override record; retry in a moment"),
                ) from exc

    for path in sorted(_packs_dir().glob("*.json")):
        try:
            pack = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            logger.warning("chroma: could not sweep pack %s: %s", path.name, exc)
            continue
        if not isinstance(pack, dict):
            continue
        members = pack.get("members")
        if not isinstance(members, list) or name not in members:
            continue
        pack["members"] = [member for member in members if member != name]
        try:
            _atomic_write_text(path, json.dumps(pack, indent=2, sort_keys=True) + "\n")
        except OSError as exc:
            raise HTTPException(
                500, _safe_error(exc, f"could not update pack {path.name}; retry in a moment")
            ) from exc


def _read_index() -> dict[str, Any]:
    """The store's lenient read, against THIS request's skins dir.

    Kept as a named function (not an alias) because the store takes the resolved
    directory as a parameter: that is what keeps `HERMES_HOME` rebinding — the
    tests' pin, and the host's per-profile home — in charge of the path.
    """
    return read_index(_skins_dir())


def _read_index_for_update() -> dict[str, Any]:
    """The store's strict read: a PRESENT but unreadable index raises
    `IndexUnreadableError` instead of returning `{}`.

    Callers hold `_index_lock()`, and the read-modify-write window is theirs: a
    test rebinds this module global to pause inside it, which still works because
    every route looks the name up on this module at call time.
    """
    return read_index_for_update(_skins_dir())


def _index_error(err: IndexUnreadableError) -> HTTPException:
    """Turn an unreadable-index failure into an actionable 5xx for the caller.

    The exception names the absolute path and a copy's path: useful on disk,
    unsafe over HTTP. The log keeps both; the caller gets the recovery step.
    """
    logger.error("chroma: %s", err, exc_info=True)
    return HTTPException(
        500,
        "the provenance index is unreadable; a copy was kept beside it. "
        "Repair or remove the file, then retry",
    )


def _write_index(index: dict[str, Any]) -> None:
    """Write the index atomically for THIS request's skins dir (store primitive)."""
    write_index(_skins_dir(), index)


def _write_index_or_500(index: dict[str, Any]) -> None:
    """Write the index, turning a filesystem failure into an actionable 5xx
    rather than a bare traceback (B6)."""
    try:
        _write_index(index)
    except OSError as exc:
        raise HTTPException(
            500,
            _safe_error(
                exc,
                "could not update the skin provenance index; "
                "fix free space or permissions and retry",
            ),
        ) from exc


def _trash_dir() -> Path:
    d = _skins_dir() / SIDECAR_DIRNAME / TRASH_DIRNAME
    d.mkdir(parents=True, exist_ok=True)
    return d

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict

logger = logging.getLogger(__name__)


def _safe_error(exc: BaseException, action: str) -> str:
    """Log the raw failure; return an actionable client message with no paths.

    A 500 detail is a public response body. Raw OSError and decoder text has
    carried absolute home paths, temp filenames and byte offsets — none of which
    tells the user what to do. Keep all of that in the SERVER log, where an
    operator can act on it, and return only the action that failed here.
    """
    logger.error("chroma: %s: %s", action, exc, exc_info=True)
    return action


@contextlib.contextmanager
def _http_refusals():
    """Turn the store's `StoreRefused` into the `HTTPException` a route raises.

    FastAPI lives in this file, never in the store: the store cannot import it
    (the admission probe has no Hermes packages), so it refuses with a status and
    a client-safe message and this is the one place they are re-attached to the
    route's own error type. The store's raw cause stays on `__cause__`.
    """
    try:
        yield
    except StoreRefused as exc:
        raise HTTPException(exc.status, exc.detail) from exc


def _acquire_file_lock(lock_path: Path) -> int:
    """The store's bounded file lock, refusing as a 503 (as it always has).

    Every sidecar read-modify-write takes this — the index, the overrides file,
    the categories file — and a test records the lock file's name by rebinding
    this module global, so the call sites keep calling THIS name.
    """
    with _http_refusals():
        return acquire_file_lock(lock_path)


# The store's release; the two sidecar locks below call it by name.
_release_index_file_lock = release_file_lock


@contextlib.contextmanager
def _index_lock():
    """The single guard for every index mutation: threads AND module instances.

    The thread lock stays inside: a file lock orders processes and independent
    module objects, a threading lock orders threads that share one object. The
    file lock is taken only by mutating routes; read-only views never call this.

    `_INDEX_LOCK` is passed in rather than taken from the store, so each module
    INSTANCE keeps its own thread lock (two instances must not share one, which
    is the defect) while the FILE lock is what actually orders them.
    """
    with _http_refusals(), index_lock(_skins_dir(), _INDEX_LOCK):
        yield


router = APIRouter()


@router.get("/skins")
def list_chroma_skins() -> dict[str, Any]:
    """Every skin Chroma owns — and every unindexed skin file it can see.

    `cliCapable` -- the engine reads top-level *.yaml only, so a skin is visible
    to the CLI exactly while its file sits there.

    `missing` -- the index remembers a skin whose file is gone (a manual delete,
    or a crash between the two writes). Reported rather than hidden, because a
    silently dropped entry is a skin the user cannot explain the absence of.

    `unindexed` -- a top-level YAML with no provenance record (its index entry
    did not survive a reinstall). Reported too: a skin the pane cannot see is a
    skin the user cannot delete. Each row carries its palettes so a card can be
    drawn from the listing alone.
    """
    _ensure_owned_pairs()
    skins_dir = _skins_dir()
    index = _read_index()
    skins = []
    seen: set[str] = set()
    for name, meta in sorted(index.items()):
        record = meta if isinstance(meta, dict) else {}
        path = skins_dir / f"{name}.yaml"
        present = path.is_file()
        # Typography and palettes are additive on the skin file. A missing or
        # unreadable file must not take the listing down, so each degrades to {}
        # like an older skin that never carried fonts or per-mode palettes.
        typography: dict[str, str] = {}
        light: dict[str, str] = {}
        dark: dict[str, str] = {}
        if present:
            try:
                parsed = _read_skin_file(path)
                if isinstance(parsed.get("typography"), dict):
                    typography = {str(k): str(v) for k, v in parsed["typography"].items()}
                light, dark = _row_palettes(parsed)
            except (OSError, HTTPException):
                typography, light, dark = {}, {}, {}
        skins.append(
            {
                "name": name,
                "label": record.get("label") or name,
                "source": record.get("source") or "chroma",
                "ref": record.get("ref") or "",
                "importedAt": record.get("importedAt") or "",
                # Optional and additive: an entry written before categories
                # existed simply has none, and reads back as "" rather than
                # failing to load (E0).
                "category": record.get("category") or "",
                "lightColors": light,
                "darkColors": dark,
                "typography": typography,
                "owned": True,
                "cliCapable": present,
                "missing": not present,
                # A record whose file is gone has no APPLICABLE transports: the
                # gateway map is a stale crash remnant, not a skin the pane may
                # resolve. Keep the record visible as `missing`, but never offer
                # names that point at a skin that cannot be opened.
                "gateway": (record.get("gateway") or _derive_gateway(name, skins_dir)) if present else {},
            }
        )
        seen.add(name)

    # Unindexed skins: the YAML survived but its provenance record did not (a
    # reinstall, a crashed write). They are listed so the user can reach the one
    # action they need — delete. Per-mode transports are excluded by their prefix
    # and by the names the index's gateway maps derive, never by a filename guess.
    derived = _derived_transport_names()
    try:
        candidates = sorted(skins_dir.glob("*.yaml"))
    except OSError as exc:
        logger.warning("chroma: could not scan the skins dir for unindexed skins: %s", exc)
        candidates = []
    for entry in candidates:
        stem = entry.stem
        if stem in seen or stem.startswith(TRANSPORT_PREFIX) or stem in derived:
            continue
        try:
            parsed = _read_skin_file(entry)
        except (OSError, HTTPException):
            parsed = {}
        description = parsed.get("description")
        label = description.strip() if isinstance(description, str) and description.strip() else stem
        typography = {}
        if isinstance(parsed.get("typography"), dict):
            typography = {str(k): str(v) for k, v in parsed["typography"].items()}
        light, dark = _row_palettes(parsed)
        skins.append(
            {
                "name": stem,
                "label": label,
                "source": "orphan",
                "category": "",
                "lightColors": light,
                "darkColors": dark,
                "typography": typography,
                "owned": False,
                "unindexed": True,
                "cliCapable": True,
                "missing": False,
                "gateway": {},
            }
        )
        seen.add(stem)

    # The whole list, indexed and orphan alike, ordered by name.
    skins.sort(key=lambda r: r.get("name") or "")
    return {"ok": True, "count": len(skins), "skins": skins}

# Names Chroma must never mint, because a built-in already owns them.
#
# This is the UNION of the two sets that actually matter, and the union is the
# point. The Desktop plugin refuses to register anything in its own
# CORE_DESKTOP_THEMES (nous, midnight, ember, mono, cyberpunk, slate), while the
# skin engine ships built-ins of its own. Guarding with only one half mints a
# skin the other half refuses: a file the CLI can see and the Desktop silently
# ignores.
# The twelve measured shelves, in the pane's display order.
#
# These are THEME_CATEGORIES' ids in desktop/plugin.template.js, copied here so the
# backend can refuse a user category that would collide with one. The PANE is the
# source of truth — a test reads its list back out of the template and pins the two
# together, so this copy cannot drift silently.
BUILTIN_CATEGORY_IDS: tuple[str, ...] = (
    "persimmon", "apricot", "amber", "gold", "lemon", "fern",
    "teal", "cobalt", "indigo", "violet", "rose", "neutral",
)

MAX_CATEGORY_ORDER_IDS = 500  # a shelf count, not a bulk API; bounds the work done under the lock

# Display strings, not documents. The limits are generous for a name and a sentence,
# and they exist because nothing downstream truncates: an unbounded string lands in
# the skin YAML, the provenance index and the pane's DOM, and it survives every
# restart. A bundle can carry one from a stranger.
MAX_TITLE_CHARS = 80  # a category title, a skin label
MAX_DESCRIPTION_CHARS = 600  # a skin's description: a sentence or two, not an essay


def _bounded_text(value: str | None, *, field: str, limit: int) -> str:
    """The value stripped, refused by name when it is longer than the limit.

    Refused, never truncated: a truncated label is a silent lie about what the user
    typed, and the pane would then show a name the user never chose.
    """
    text = (value or "").strip()
    if len(text) > limit:
        raise HTTPException(
            400,
            f"{field} is {len(text)} characters; the limit is {limit}. Shorten it and retry.",
        )
    return text


# `CORE_NAMES`, `_SLUG_RE`'s rules, `MAX_SKIN_NAME_CHARS` and
# `WINDOWS_RESERVED_NAMES` are the store's (imported at the top): the agent half
# mints names too, and a second copy of that table would drift.

# Colour tokens: `#rgb` or `#rrggbb`, case-insensitive. Nothing else is a colour.
_HEX_RE = re.compile(r"^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$")


class ImportRequest(BaseModel):
    name: str
    theme: dict[str, Any]
    description: str = ""


# A theme is a small map of colour tokens. Anything larger is a mistake or an
# attempt to make the server allocate megabytes; the picker never sends one.
MAX_THEME_COLORS = 512
MAX_THEME_BYTES = 64 * 1024


def _theme_too_large(theme: Any) -> str | None:
    """Return a human reason when ``theme`` exceeds the request budget, else None.

    Two bounds, because either alone is escapable: a count of colour entries
    catches a wide map of tiny values, and a serialised byte cap catches one
    enormous value behind a single key.
    """
    if not isinstance(theme, dict):
        return None
    colors = 0
    for bucket in ("colors", "darkColors", "lightColors"):
        value = theme.get(bucket)
        if isinstance(value, dict):
            colors += len(value)
    if colors > MAX_THEME_COLORS:
        return f"theme declares {colors} colour tokens (limit {MAX_THEME_COLORS})"
    try:
        size = len(json.dumps(theme, separators=(",", ":"), default=str))
    except (TypeError, ValueError):
        return "theme is not JSON-serialisable"
    if size > MAX_THEME_BYTES:
        return f"theme serialises to {size} bytes (limit {MAX_THEME_BYTES})"
    return None


class RenameRequest(BaseModel):
    source: str
    target: str
    # The caller (the Desktop plugin) knows which skin is live. We cannot read
    # it here without importing Hermes internals, and this only decides whether
    # the caller must re-broadcast, so it is advisory rather than trusted.
    active: str = ""


def _hex(v: Any) -> str | None:
    """Coerce a candidate colour to '#rrggbb'.

    `None` for a value the caller did not supply (a missing token falls back to
    a default). A value that IS supplied but is not a hex colour is an error, not
    a fallback: silently substituting a default would hand the gateway a skin
    whose palette contradicts what the user imported. Raised as ValueError so the
    endpoint can turn it into a 400 naming the offending token.
    """
    if v is None or not isinstance(v, str):
        return None
    s = v.strip()
    if not _HEX_RE.match(s):
        raise ValueError(f"{v!r} is not a hex colour (#rgb or #rrggbb)")
    s = s.lower()
    if len(s) == 4:
        return "#" + "".join(c * 2 for c in s[1:])
    return s


def _validate_colors(*maps: Any) -> None:
    """Refuse any supplied colour that is not `#rgb`/`#rrggbb`.

    A missing token is fine (it falls back); a supplied-but-broken one is a 400
    naming the token, so the user sees which value was rejected instead of
    discovering a wrong palette after the skin is live.

    A supplied value that is not even a STRING is broken in the same way, and
    `_hex`'s own contract says so: it returns None for an absent token, so a
    non-string used to be skipped here and silently became a default palette
    with a 200 OK."""
    for mapping in maps:
        if not isinstance(mapping, dict):
            continue
        for key, value in mapping.items():
            if value is None:
                continue  # not supplied: the token falls back
            if not isinstance(value, str):
                raise HTTPException(
                    400, f"invalid colour for '{key}': {value!r} is not a hex colour"
                )
            try:
                _hex(value)
            except ValueError as exc:
                raise HTTPException(400, f"invalid colour for '{key}': {exc}") from exc


def _check_name_length(name: str, field: str) -> None:
    """The store's length cap, refused as the 400 the routes have always raised."""
    with _http_refusals():
        check_name_length(name, field)


# The store's predicate: no refusal, so no translation to do.
_is_unsafe_name = is_unsafe_name


@router.post("/import")
def import_skin(req: ImportRequest) -> dict[str, Any]:
    name = (req.name or "").strip().lower()
    if _is_unsafe_name(name):
        raise HTTPException(
            400,
            "skin name must be a slug (lower-case, hyphens) and must not be a "
            "Windows reserved device name (con, nul, com1…)",
        )
    _check_name_length(name, "skin name")
    _refuse_reserved_prefix(name, "skin name")
    _refuse_derived_name(name, "skin name")
    if name in CORE_NAMES:
        raise HTTPException(409, f"'{name}' collides with a built-in skin")

    # Bound the request before it is parsed any further: `theme` is an open dict,
    # and an unbounded one lets a single request make the server allocate.
    theme = req.theme or {}
    oversized = _theme_too_large(theme)
    if oversized:
        raise HTTPException(413, f"theme is too large: {oversized}")
    description = _bounded_text(
        req.description or f"TweakCN {name}", field="description", limit=MAX_DESCRIPTION_CHARS
    )

    # A colour bucket is an OBJECT. `.get()` is called on all three below, and a
    # truthy list/string reached it as an unhandled 500 while a falsy one became
    # a silently invented palette. Refuse the wrong type at the boundary, before
    # any file is written, and name the field the caller must fix.
    for field in ("colors", "darkColors", "lightColors"):
        bucket = theme.get(field)
        if bucket is not None and not isinstance(bucket, dict):
            raise HTTPException(
                400, f"'{field}' must be an object of colour tokens, not {type(bucket).__name__}"
            )

    # `_skins_dir()` and not `Path(HERMES_HOME)`: the home is resolved per
    # request, and the override may be None.
    skins_dir = _skins_dir()
    target = skins_dir / f"{name}.yaml"

    # Build the token map from the incoming theme dict. The UI sends a DesktopTheme
    # whose colours live under 'colors' (+ optional 'darkColors'/'lightColors').
    colors = theme.get("colors") or {}
    darks = theme.get("darkColors") or {}
    lights = theme.get("lightColors") or colors

    # Every colour the caller supplied must actually be a colour. Rejecting a bad
    # token here is the boundary: the alternative is a skin whose palette
    # silently disagrees with what the user imported reaching the gateway.
    _validate_colors(colors, darks, lights)

    def pick(mapping: dict, fallback: str) -> str:
        v = mapping.get(fallback) if isinstance(mapping, dict) else None
        # try foreground/background/primary etc; fall back to provided
        return _hex(v) or fallback

    # Map colour tokens → shadcn sources. Adapt to the incoming shape:
    # incoming theme.colors is {background, foreground, primary, accent, border, ...}
    raw_bg = colors.get("background")
    raw_fg = colors.get("foreground")
    raw_primary = colors.get("primary")
    raw_accent = colors.get("accent") or colors.get("primary")
    raw_border = colors.get("border")
    raw_muted = colors.get("muted")
    raw_card = colors.get("cardForeground") or colors.get("foreground")
    raw_destructive = colors.get("destructive")

    def hex_or(v, default):
        return _hex(v) or default

    token_map = {
        "background": hex_or(raw_bg, "#000000"),
        "ui_text": hex_or(raw_fg, "#ffffff"),
        "banner_text": hex_or(raw_card, raw_fg) or hex_or(raw_fg, "#ffffff"),
        "ui_accent": hex_or(raw_primary, "#ffffff"),
        "banner_accent": hex_or(raw_primary, "#ffffff"),
        "ui_tool": hex_or(raw_accent, "#ffffff"),
        "ui_border": hex_or(raw_border, "#555555"),
        "banner_border": hex_or(raw_border, "#555555"),
        "banner_title": hex_or(raw_fg, "#ffffff"),
        "banner_dim": hex_or(raw_muted, "#aaaaaa"),
        "ui_label": hex_or(raw_card, raw_fg) or hex_or(raw_fg, "#ffffff"),
        "ui_ok": hex_or(raw_primary, "#4caf50"),
        "ui_error": hex_or(raw_destructive, "#ef5350"),
        "ui_warn": hex_or(raw_accent, "#ffa726"),
    }

    data: dict[str, Any] = {
        "name": name,
        "description": description,
        "colors": token_map,
    }
    if lights:
        data["light_colors"] = token_map  # TweakCN presets ship one palette
    if darks:
        # Produce a dark variant token map from the dark palette
        d = darks
        dark_map = {
            "background": hex_or(d.get("background"), token_map["background"]),
            "ui_text": hex_or(d.get("foreground"), token_map["ui_text"]),
            "banner_text": hex_or(d.get("primaryForeground"), hex_or(d.get("foreground"), token_map["ui_text"])),
            "ui_accent": hex_or(d.get("primary"), token_map["ui_accent"]),
            "banner_accent": hex_or(d.get("primary"), token_map["ui_accent"]),
            "ui_tool": hex_or(d.get("accent") or d.get("primary"), token_map["ui_tool"]),
            "ui_border": hex_or(d.get("border"), token_map["ui_border"]),
            "banner_border": hex_or(d.get("border"), token_map["ui_border"]),
            "banner_title": hex_or(d.get("foreground"), token_map["ui_text"]),
            "banner_dim": hex_or(d.get("mutedForeground"), token_map["ui_border"]),
            "ui_label": hex_or(d.get("cardForeground") or d.get("foreground"), token_map["ui_label"]),
            "ui_ok": hex_or(d.get("primary"), token_map["ui_ok"]),
            "ui_error": hex_or(d.get("destructive"), token_map["ui_error"]),
            "ui_warn": hex_or(d.get("accent") or d.get("secondary"), token_map["ui_warn"]),
        }
        data["dark_colors"] = dark_map

    # Everything from the index read to the index write happens under one lock:
    # the entry is lost BETWEEN the read and the write, so locking either half
    # alone fixes nothing (B1). Two concurrent imports each read the same base and
    # the second overwrites the first's entry with no error at all.
    with _index_lock():
        try:
            index = _read_index_for_update()
        except IndexUnreadableError as exc:
            # Refuse before writing anything: a skin whose provenance we cannot
            # record is a skin the user cannot manage, and the index it would
            # overwrite holds every other skin we own (B2, B6).
            raise _index_error(exc) from exc

        # Refuse to clobber an existing skin file — the importer is additive.
        # Checked inside the lock so two imports of one name cannot both pass.
        if target.exists():
            raise HTTPException(409, f"skin '{name}' already exists")
        _refuse_stale_index_name(name, index, skins_dir)

        _assert_mint_capacity()

        try:
            _atomic_write_text(target, _dump_skin_yaml(data))
        except OSError as exc:
            raise HTTPException(
                500, _safe_error(exc, f"could not write the skin file {target.name}")
            ) from exc

        # Record provenance in the same breath as the write. Order matters: the
        # skin file is the thing the engine reads, so it lands first; if we die
        # between the two, the index is merely short an entry (a skin we then
        # refuse to manage) rather than claiming a skin that is not there.
        index[name] = {
            "source": "chroma",
            "label": data["description"],
            "category": "",
            "importedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        }
        try:
            _write_index(index)
        except OSError as exc:
            # The file is on disk but has no provenance, so the picker can never
            # offer to delete it again. Take it back out rather than leave an
            # orphan the user cannot manage (B6).
            _unlink_quietly(target)
            raise HTTPException(
                500,
                _safe_error(
                    exc,
                    "the skin file was written but the provenance index could not be "
                    "updated; the file was rolled back, so nothing is orphaned. "
                    "Fix free space or permissions and retry",
                ),
            ) from exc

        # The Desktop's converter reads only a skin's `colors` key, and this
        # importer writes the light palette there. Mint the per-mode transports
        # so the Desktop can resolve each polarity on its own.
        try:
            light_map, dark_map = _skin_palettes(target)
            _mint_owned_pair(name, light_map, dark_map, data["description"])
            gw = {}
            if light_map:
                gw["light"] = f"{name}-light"
            if dark_map:
                gw["dark"] = f"{name}-dark"
            if gw:
                index[name]["gateway"] = gw
                _write_index(index)
        except (OSError, HTTPException) as exc:
            raise HTTPException(
                500,
                _safe_error(
                    exc,
                    "the skin was imported but its gateway transports were not; "
                    "delete it and import again",
                ),
            ) from exc

    logger.info("wrote skin %s", target)
    return {"ok": True, "name": name, "path": str(target)}


# --- F1: delete and rename -------------------------------------------------
#
# Both operations act only on skins Chroma owns, and both refuse the same three
# things. The refusals are the feature: without them, a user-supplied name
# becomes a path, and "delete" becomes a way to destroy work the plugin never
# created.


# The three refusals are the store's (`refuse_reserved_prefix`,
# `refuse_derived_name`, `guard_name`): the agent half mints names through the
# same gate, and the messages must not fork. They refuse with `StoreRefused`, so
# these wrappers re-attach the route's `HTTPException` — same status, same text.

def _refuse_reserved_prefix(clean: str, field: str) -> None:
    with _http_refusals():
        refuse_reserved_prefix(clean, field)


def _refuse_derived_name(clean: str, field: str) -> None:
    with _http_refusals():
        refuse_derived_name(clean, field)


def _guard_name(value: str, *, field: str, allow_derived: bool = False) -> str:
    with _http_refusals():
        return guard_name(value, field=field, allow_derived=allow_derived)


def _owned_record(name: str, index: dict[str, Any] | None = None) -> dict[str, Any]:
    """Return the provenance record, or refuse.

    An unknown name means we did not write it. That includes a skin the user
    hand-authored, which we must not delete or rename — we cannot know what it
    is for.

    Callers that may WRITE pass the index they already read under the lock, so
    the record and the base they will write back are the same read.
    """
    if index is None:
        index = _read_index()
    record = index.get(name)
    if not isinstance(record, dict):
        raise HTTPException(404, f"'{name}' is not a skin Chroma manages")
    return record


def _refuse_stale_index_name(name: str, index: dict[str, Any], skins_dir: Path) -> None:
    """Refuse to reuse a name whose owned record outlived its skin file.

    A missing file with a provenance record is a crash artefact, not a vacant
    slot: overwriting the record replaces its source, label and category without
    a word. An UNowned record (no `source`) is stale bookkeeping and may be
    reclaimed; that is what the existing orphan `force` path relies on.
    """
    record = index.get(name)
    if (skins_dir / f"{name}.yaml").exists() or not isinstance(record, dict):
        return
    if not record.get("source"):
        return
    raise HTTPException(
        409,
        f"'{name}' has a stale provenance record whose skin file is missing; "
        f"restore {name}.yaml from the trash or remove that stale record before "
        "reusing the name",
    )


def _rewrite_skin_name(path: Path, old_name: str, new_name: str) -> None:
    """Update the identity fields inside a renamed skin.

    Two fields, for two different reasons. `name:` is what the engine resolves,
    so leaving it stale gives the CLI one name for a file called another. The
    `description` normally carries the import label, which mentions the old name
    — leaving that stale shows the user a skin named one thing with a subtitle
    naming another.
    """
    text = path.read_text(encoding="utf-8")

    text, count = re.subn(r"^name:.*$", f"name: '{new_name}'", text, count=1, flags=re.M)
    if count == 0:
        text = f"name: '{new_name}'\n{text}"

    text, _ = re.subn(
        r"^description:.*$",
        lambda m: m.group(0).replace(old_name, new_name),
        text,
        count=1,
        flags=re.M,
    )

    _atomic_write_text(path, text)


def _rollback_rename(
    src: Path, dst: Path, original_text: str, moves: list[tuple[Path, Path]] | None = None
) -> str:
    """Undo a rename: the original BYTES at the original PATH, for every file.

    Both halves matter for the main file, because the engine needs both:
    `list_skins` keys a skin by the `name:` field INSIDE the file, while
    `load_skin` opens `<skins>/<name>.yaml`. A file left at the old path with
    the new name inside it is listed under a name it cannot be loaded by —
    the CLI then paints the default palette instead of the user's theme.

    The same applies to the `-light`/`-dark` transports moved before the
    failure: they are journaled too and are restored in reverse order. Without
    that, an index-write failure leaves the index pointing at transports under
    the old name while the files sit under the new one.

    Two orders, chosen by what is actually on disk:

    * `dst` still holds the ORIGINAL bytes (the identity rewrite failed, and it
      is atomic): move it back. One step, and it needs no free space.
    * `dst` holds the RENAMED bytes (the index write failed): write the
      original bytes back at `src` FIRST, and only then drop the renamed copy.
      If that write fails there is no room for it, and `dst` is left alone —
      a self-consistent skin whose `name:` matches its filename, which is the
      best state a full disk can leave behind.

    Returns a note describing what is actually on disk; "" means every move
    was undone.
    """
    notes: list[str] = []
    try:
        current: str | None = dst.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        notes.append(_safe_error(exc, f"could not read {dst.name}"))
        current = None

    if current == original_text and not src.exists():
        try:
            os.replace(dst, src)
        except OSError as exc:
            notes.append(_safe_error(exc, "the skin could not be put back"))
    elif not src.exists():
        try:
            _atomic_write_text(src, original_text)
            _unlink_quietly(dst)
        except OSError as exc:
            notes.append(
                _safe_error(
                    exc, f"the skin could not be restored to {src.name} under '{dst.stem}'"
                )
            )
    else:
        notes.append(f"{src.name} already exists; {dst.name} was left untouched")

    for source, destination in reversed(moves or []):
        if source == src or destination == dst:  # the main file is handled above
            continue
        if not destination.is_file():
            continue
        if source.exists():
            notes.append(f"{source.name} already exists; kept {destination.name}")
            continue
        try:
            os.replace(destination, source)
        except OSError as exc:
            notes.append(_safe_error(exc, f"could not restore {destination.name}"))
    return "; ".join(notes)


@router.delete("/skins/{name}")
def delete_skin(name: str, active: str = "", force: bool = False) -> dict[str, Any]:
    """Remove a skin Chroma imported — or an unindexed skin file it lists.

    Deletion MOVES the file into the trash directory rather than unlinking it.
    A mistaken click is then recoverable without a backup, which matters because
    the button sits one hover away from the card the user meant to apply.

    A file with no provenance record is NOT deleted on request alone: without a
    record, Chroma cannot tell a skin it wrote from one the user wrote by hand,
    and a default delete would then be a delete of someone else's file. The
    caller must pass `force=True`, and the pane does so only for a card it drew
    from the backend's own unindexed listing, after saying so on the card.
    Nothing is ever unlinked; forced or not, the file goes to the trash.
    """
    clean = _guard_name(name, field="skin name", allow_derived=True)

    skins_dir = _skins_dir()
    target = skins_dir / f"{clean}.yaml"

    # One lock across the read and the write: the record we pop must come from the
    # same index we write back, or a concurrent import's entry vanishes (B1).
    with _index_lock():
        try:
            index = _read_index_for_update()
        except IndexUnreadableError as exc:
            raise _index_error(exc) from exc
        # Deliberately NOT `_owned_record`, which refuses an unknown name: an
        # absent record is exactly the unindexed skin this route now accepts.
        record = index.get(clean)
        if not isinstance(record, dict):
            record = {}

        if (active or "").strip().lower() == clean:
            raise HTTPException(409, f"'{clean}' is the active skin; switch to another theme first")

        if not target.is_file():
            # The index remembers a skin whose file is gone. Sweep any mode
            # transports that outlived their owner, then drop the record so
            # the picker stops offering a skin — and fake orphans — that do
            # not exist. A failed sweep leaves the record intact.
            stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-%f")
            moves = _trash_skin_group(clean, stamp, record) if record else []
            index.pop(clean, None)
            try:
                _write_index(index)
            except OSError as exc:
                note = _restore_moved_files(moves)
                raise HTTPException(
                    500,
                    _safe_error(
                        exc,
                        "the vanished skin's record could not be removed; "
                        f"{note or 'the files were restored'}",
                    ),
                ) from exc
            _sweep_skin_everywhere(clean, record, stamp)
            _invalidate_owned_pairs_cache()
            return {
                "ok": True, "name": clean, "deleted": False,
                "note": "the file was already gone; the record is removed",
                "trashedTransports": len(moves),
            }

        if not record:
            # An UNINDEXED skin: its file exists but its provenance record did not
            # survive (a reinstall, a crashed write). It is LISTED so the user can
            # reach it, but its delete needs an explicit `force`: with no record,
            # this file is indistinguishable from one the user wrote by hand, and
            # a plain delete would then destroy a skin Chroma never owned.
            if not force:
                raise HTTPException(
                    409,
                    f"'{clean}' has no provenance record, so Chroma cannot tell "
                    "whether it wrote this skin; pass force=true to remove it anyway "
                    "(it is moved to the trash, never unlinked)",
                )
            # Trash the file exactly as an owned delete would, and leave the index
            # alone — there is no record to pop, and writing one would claim an
            # ownership we do not have. Its `<name>-light`/`-dark` companions are
            # derived from this file, so they go with it: leaving them behind
            # would list two fake orphans where one skin was deleted.
            stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-%f")
            moves = _trash_skin_group(clean, stamp)
            _sweep_skin_everywhere(clean, None, stamp)
            _invalidate_owned_pairs_cache()

            logger.info("trashed unindexed skin %s -> %s", target, moves[0][1] if moves else "")
            return {
                "ok": True,
                "name": clean,
                "deleted": True,
                "unindexed": True,
                "forced": bool(force),
                "trashed": str(_trash_dir() / f"{clean}-{stamp}.yaml"),
                "trashedTransports": max(0, len(moves) - 1),
                "label": clean,
            }

        stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-%f")
        # One journal for the skin and its derived transports: a locked
        # transport rolls the whole delete back instead of half-deleting a skin.
        moves = _trash_skin_group(clean, stamp, record)
        index.pop(clean, None)
        try:
            _write_index(index)
        except OSError as exc:
            note = _restore_moved_files(moves)
            raise HTTPException(
                500,
                _safe_error(
                    exc,
                    "the skin was moved to the trash but the provenance index could not "
                    f"be updated; {note or 'the files were restored'}",
                ),
            ) from exc
        _sweep_skin_everywhere(clean, record, stamp)
        _invalidate_owned_pairs_cache()

    trashed = _trash_dir() / f"{clean}-{stamp}.yaml"
    logger.info("trashed skin %s -> %s", target, trashed)
    return {"ok": True, "name": clean, "deleted": True, "trashed": str(trashed), "label": record.get("label") or clean}


# Keep this route ABOVE any future `POST /skins/{name}`: FastAPI matches in
# registration order, so a path-parameter route declared first would swallow
# "rename" as though it were a skin name.
@router.post("/skins/rename")
def rename_skin(req: RenameRequest) -> dict[str, Any]:
    """Rename a skin Chroma imported.

    Returns `wasActive` so the caller knows whether it must re-broadcast the
    skin name: the gateway holds the OLD name until something sets it again, and
    a rename that skips that leaves the CLI on a skin that no longer exists.
    """
    source = _guard_name(req.source, field="current name", allow_derived=True)
    target = _guard_name(req.target, field="new name")

    if source == target:
        raise HTTPException(400, "the new name is the same as the current name")

    skins_dir = _skins_dir()
    src = skins_dir / f"{source}.yaml"
    dst = skins_dir / f"{target}.yaml"

    # Whole read-modify-write under one lock, and a failed index write rolls the
    # rename back so the skin is never left under a name the index does not know
    # (B1, B6).
    with _index_lock():
        try:
            index = _read_index_for_update()
        except IndexUnreadableError as exc:
            raise _index_error(exc) from exc
        record = _owned_record(source, index)

        if not src.is_file():
            raise HTTPException(404, f"'{source}' has no skin file")
        if dst.exists():
            raise HTTPException(409, f"'{target}' already exists")
        _refuse_stale_index_name(target, index, skins_dir)

        # The ORIGINAL bytes, read before anything moves. A rollback has to put
        # back BOTH halves of the rename: the path AND the content. Restoring
        # the path alone leaves the file at `old-name.yaml` holding
        # `name: 'new-name'` — and the engine lists a skin by the `name:` field
        # INSIDE the file while it LOADS it by filename, so the CLI lists a
        # theme it cannot load and silently paints the default palette instead.
        # Read it through the guarded reader: a file that is not UTF-8 is named
        # here, before anything moves, rather than crashing the endpoint.
        original_text = _read_skin_text(src)
        stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-%f")

        # Move first, then the identity fields, then the index. Every move goes
        # into one journal: a failure anywhere rolls the whole rename back.
        moves: list[tuple[Path, Path]] = []
        try:
            os.replace(src, dst)
            moves.append((src, dst))
        except OSError as exc:
            raise HTTPException(
                500, _safe_error(exc, f"could not move the skin file to {dst.name}")
            ) from exc
        for mode in ("light", "dark"):
            sp = skins_dir / f"{source}-{mode}.yaml"
            dp = skins_dir / f"{target}-{mode}.yaml"
            if not sp.is_file():
                continue
            if dp.exists():
                note = _rollback_rename(src, dst, original_text, moves)
                raise HTTPException(
                    500,
                    f"could not move {sp.name} to {dp.name}: a transport already exists at "
                    f"{dp.name}; {note or 'the rename was rolled back'}",
                )
            try:
                os.replace(sp, dp)
            except OSError as exc:
                note = _rollback_rename(src, dst, original_text, moves)
                raise HTTPException(
                    500,
                    _safe_error(
                        exc,
                        f"could not move {sp.name} to {dp.name}; "
                        f"{note or 'the rename was rolled back'}",
                    ),
                ) from exc
            moves.append((sp, dp))

        try:
            _rewrite_skin_name(dst, source, target)
        except (OSError, UnicodeDecodeError) as exc:
            # A half-renamed skin is worse than no rename. The rewrite is atomic,
            # so `dst` still holds the ORIGINAL bytes here: the rollback puts
            # both halves back, along with the transports.
            note = _rollback_rename(src, dst, original_text, moves)
            raise HTTPException(
                500,
                _safe_error(
                    exc,
                    f"could not rewrite the renamed skin {dst.name}; "
                    f"{note or 'the rename was rolled back'}.",
                ),
            ) from exc

        index.pop(source, None)
        updated = dict(record) if isinstance(record, dict) else {}
        label = updated.get("label") or target
        # The label carries the import name, so it goes stale exactly as the file's
        # description does. `or` alone would keep the old truthy string, and then
        # GET /skins would name a skin that no longer exists.
        updated["label"] = label.replace(source, target)
        # The gateway names are part of the index too. Leaving them at the old
        # name points the pane at transports that no longer exist on disk.
        gateway = _derive_gateway(target, skins_dir)
        if gateway:
            updated["gateway"] = gateway
        else:
            updated.pop("gateway", None)
        index[target] = updated
        try:
            _write_index(index)
        except OSError as exc:
            # Put the file back under its old name AND with its old bytes: a
            # rename the index never learned about is a skin the picker can
            # neither show nor delete. The transports move back with it.
            note = _rollback_rename(src, dst, original_text, moves)
            rolled = (
                "the rename was rolled back"
                if not note
                else f"the rename could NOT be rolled back completely: {note}"
            )
            raise HTTPException(
                500,
                _safe_error(
                    exc,
                    "the skin was moved but the provenance index could not be updated; "
                    f"{rolled}. Fix free space or permissions and retry",
                ),
            ) from exc
        # Rename is two sweeps with DIFFERENT intent. Only the OLD name loses its
        # footprint: pack membership, override record and any gateway alias
        # transports that the fixed -light/-dark move never sees. The NEW name
        # inherits none of it — nothing copies or re-adds the old footprint.
        _sweep_skin_everywhere(source, record, stamp)
        _invalidate_owned_pairs_cache()

    was_active = (req.active or "").strip().lower() == source
    logger.info("renamed skin %s -> %s (wasActive=%s)", source, target, was_active)
    return {"ok": True, "from": source, "to": target, "wasActive": was_active, "label": updated["label"]}


# --- F3: export ------------------------------------------------------------


@router.get("/export")
def export_skins(name: str = "") -> dict[str, Any]:
    """Export one owned skin, or every one, as hand-editable YAML.

    The YAML written here is byte-for-byte what the importer writes, so an export
    round-trips: a user can export, hand-edit the file, and bring it back.

    Returned as JSON rather than as a raw file/zip download because the plugin's
    only channel back to the pane is a JSON REST call. Wrapping the text keeps it
    working over that channel; the pane turns it into a file the user saves. A zip
    here would have to survive that same channel, and a binary body is the one
    thing it is least likely to carry intact.
    """
    skins_dir = _skins_dir()
    index = _read_index()

    def read_one(skin: str) -> str:
        path = skins_dir / f"{skin}.yaml"
        if not path.is_file():
            raise HTTPException(404, f"'{skin}' has no skin file")
        return _read_skin_text(path)

    if name:
        clean = _guard_name(name, field="skin name", allow_derived=True)
        _owned_record(clean)
        return {
            "ok": True,
            "filename": f"{clean}.yaml",
            "count": 1,
            "files": [{"name": clean, "yaml": read_one(clean)}],
        }

    # One mis-encoded file must not block the export of every other skin: the
    # failures are collected and reported alongside the files that did export.
    files: list[dict[str, Any]] = []
    unreadable: list[dict[str, str]] = []
    for skin in sorted(index):
        path = skins_dir / f"{skin}.yaml"
        if not path.is_file():
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as exc:
            unreadable.append(
                {"name": skin, "error": _safe_error(exc, f"{skin} is not readable as UTF-8")}
            )
            continue
        files.append({"name": skin, "yaml": text})
    return {
        "ok": True,
        "filename": "chroma-skins.json",
        "count": len(files),
        "index": index,
        "files": files,
        "unreadable": unreadable,
    }


# --- E0: the editor's shared shape -----------------------------------------
#
# The editor must never hardcode what it is allowed to edit; this is its only
# source of truth. Deliberately DATA, not code: the pane fetches it and renders
# rows from it, so adding or renaming a role is a backend change the UI cannot
# silently disagree with.

# The vocabulary of editable skin keys. An override and a user-skin rewrite speak
# these same nine keys, and both writers accept exactly these — an unknown role is
# refused BY NAME, never silently dropped (a dropped role is a palette that
# quietly disagrees with what the user set).
# The WHOLE palette a skin may carry: 43 named colours. The editor used to
# expose ten of them through six roles, which made the other thirty-three
# unreachable from the only interface built to reach them.
EDITABLE_SKIN_KEYS: tuple[str, ...] = (
    "background",
    "status_bar_bg",
    "completion_menu_bg",
    "ui_accent",
    "banner_accent",
    "banner_title",
    "ui_text",
    "banner_text",
    "status_bar_text",
    "banner_dim",
    "ui_border",
    "banner_border",
    "session_border",
    "completion_menu_current_bg",
    "completion_menu_meta_bg",
    "completion_menu_meta_current_bg",
    "selection_bg",
    "voice_status_bg",
    "ui_label",
    "status_bar_dim",
    "status_bar_strong",
    "session_label",
    "prompt",
    "shell_dollar",
    "ui_ok",
    "ui_warn",
    "ui_error",
    "ui_thinking",
    "ui_tool",
    "status_bar_good",
    "status_bar_warn",
    "status_bar_bad",
    "status_bar_critical",
    "syntax_comment",
    "syntax_keyword",
    "syntax_number",
    "syntax_string",
    "diff_added",
    "diff_added_word",
    "diff_removed",
    "diff_removed_word",
    "response_border",
    "input_rule",
)

# (key, its group, that group's one-line purpose). The groups are the editor's
# sections; the keys above are the rows inside them.
EDITABLE_ROLES: tuple[tuple[str, str, str], ...] = (
    ("background", "Core", "Shell"),
    ("status_bar_bg", "Core", "Shell"),
    ("completion_menu_bg", "Core", "Shell"),
    ("ui_accent", "Core", "Signature"),
    ("banner_accent", "Core", "Signature"),
    ("banner_title", "Core", "Signature"),
    ("ui_text", "Core", "Reading"),
    ("banner_text", "Core", "Reading"),
    ("status_bar_text", "Core", "Reading"),
    ("banner_dim", "Core", "Secondary text"),
    ("ui_border", "Core", "Structure"),
    ("banner_border", "Core", "Structure"),
    ("session_border", "Core", "Structure"),
    ("completion_menu_current_bg", "Menus", "Menu selection"),
    ("completion_menu_meta_bg", "Menus", "Menu meta"),
    ("completion_menu_meta_current_bg", "Menus", "Menu meta selection"),
    ("selection_bg", "Menus", "Text selection"),
    ("voice_status_bg", "Menus", "Voice bar"),
    ("ui_label", "Text", "Labels"),
    ("status_bar_dim", "Text", "Status dim"),
    ("status_bar_strong", "Text", "Status strong"),
    ("session_label", "Text", "Session label"),
    ("prompt", "Text", "Prompt"),
    ("shell_dollar", "Text", "Shell mark"),
    ("ui_ok", "State", "OK"),
    ("ui_warn", "State", "Warning"),
    ("ui_error", "State", "Error"),
    ("ui_thinking", "State", "Thinking"),
    ("ui_tool", "State", "Tool"),
    ("status_bar_good", "State", "Status good"),
    ("status_bar_warn", "State", "Status warn"),
    ("status_bar_bad", "State", "Status bad"),
    ("status_bar_critical", "State", "Status critical"),
    ("syntax_comment", "Syntax", "Comment"),
    ("syntax_keyword", "Syntax", "Keyword"),
    ("syntax_number", "Syntax", "Number"),
    ("syntax_string", "Syntax", "String"),
    ("diff_added", "Diffs", "Added line"),
    ("diff_added_word", "Diffs", "Added word"),
    ("diff_removed", "Diffs", "Removed line"),
    ("diff_removed_word", "Diffs", "Removed word"),
    ("response_border", "Framing", "Response frame"),
    ("input_rule", "Framing", "Input rule"),
)

EDITOR_MODES: tuple[str, ...] = ("light", "dark")

# Everything Chroma mints for a scene is named `theme-picker-<scene>-<mode>.yaml`
# at the top level of the skins dir — literally the file the CLI reads. That makes
# it both the proof a scene exists AND the authored palette a Reset restores.
# `TRANSPORT_PREFIX` itself is imported from the store (it guards minted names
# there too, so the prefix and the gate cannot drift apart).

_OVERRIDES_FILENAME = "overrides.json"

# Same discipline as the index. The overrides file is USER DATA, and a write
# derived from a failed read is the exact data-loss defect 8a06221 closed. Reads
# that only SHOW it stay lenient (GET /overrides); anything that WRITES goes
# strict. Whole read-modify-write under one lock, for the same reason as the index.
_OVERRIDES_LOCK = threading.Lock()
_OVERRIDES_LOCK_FILENAME = "chroma-overrides.lock"  # beside it, across instances


def _overrides_path() -> Path:
    """<skins>/.chroma/overrides.json — beside the index, in the sidecar dir the
    skin engine never globs, created lazily. NOT a build input: the overrides live
    here as user intent, never inside the generated catalogue."""
    d = _skins_dir() / SIDECAR_DIRNAME
    d.mkdir(parents=True, exist_ok=True)
    return d / _OVERRIDES_FILENAME


def _read_overrides() -> dict[str, Any]:
    """Every override record, for READ-ONLY use, or {} if the file is missing or
    unreadable. Lenient by design: decorating the gallery must never take the
    picker down, and no write is ever derived from this reading."""
    p = _overrides_path()
    if not p.is_file():
        return {}
    try:
        parsed = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        logger.warning("chroma overrides unreadable at %s; treating as empty for read-only views", p)
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _read_overrides_for_update() -> dict[str, Any]:
    """Read the overrides file for a path that is about to WRITE it.

    A present-but-unreadable file is fatal rather than {} for exactly the reason
    the index is: persisting that {} deletes every override the user made. The bad
    file is copied aside first so the records survive a manual repair. Callers
    hold `_OVERRIDES_LOCK`."""
    p = _overrides_path()
    if not p.is_file():
        return {}
    try:
        parsed = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise IndexUnreadableError(p, _quarantine_index(p), exc) from exc
    if not isinstance(parsed, dict):
        raise IndexUnreadableError(p, _quarantine_index(p), "the file is not a JSON object")
    return parsed


def _write_overrides(overrides: dict[str, Any]) -> None:
    _atomic_write_text(_overrides_path(), json.dumps(overrides, indent=2, sort_keys=True) + "\n")


@contextlib.contextmanager
def _overrides_lock():
    """The single guard for every overrides mutation: threads AND instances.

    The same two-level discipline as `_index_lock` and `_categories_lock`, for the
    same defect: a threading lock orders threads inside one module object, but two
    module objects can still interleave a read-modify-write of this file and lose
    an override the user made. The file lock is taken only by writers; reads that
    only display overrides stay lenient and lock-free.
    """
    with _OVERRIDES_LOCK:
        fd = _acquire_file_lock(_overrides_path().with_name(_OVERRIDES_LOCK_FILENAME))
        try:
            yield
        finally:
            _release_index_file_lock(fd)


_CATEGORIES_FILENAME = "categories.json"
_CATEGORIES_LOCK_FILENAME = "chroma-categories.lock"  # beside it, across instances

# Same discipline as the index and the overrides: this file is USER DATA. A write
# derived from a failed read is the exact data-loss defect 8a06221 closed. Reads
# that only SHOW it stay lenient (GET /categories); anything that WRITES goes
# strict. Whole read-modify-write under one lock, for the same reason.
_CATEGORIES_LOCK = threading.Lock()


def _categories_path() -> Path:
    """<skins>/.chroma/categories.json — beside the index and the overrides, in the
    sidecar dir the skin engine never globs. NOT a build input: a user category is
    user intent, never baked into the generated catalogue."""
    d = _skins_dir() / SIDECAR_DIRNAME
    d.mkdir(parents=True, exist_ok=True)
    return d / _CATEGORIES_FILENAME


def _read_categories() -> list[dict[str, Any]]:
    """The user's categories for READ-ONLY use, or [] if the file is missing or
    unreadable. Lenient by design: decorating the pane must never take the picker
    down, and no write is ever derived from this reading."""
    p = _categories_path()
    if not p.is_file():
        return []
    try:
        parsed = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        logger.warning("chroma categories unreadable at %s; treating as empty for read-only views", p)
        return []
    if not isinstance(parsed, dict):
        return []
    cats = parsed.get("categories")
    if not isinstance(cats, list):
        return []
    return [c for c in cats if isinstance(c, dict) and isinstance(c.get("id"), str) and c["id"].strip()]


@contextlib.contextmanager
def _categories_lock():
    """The single guard for every categories.json mutation: threads AND instances.

    The same two-level discipline as `_index_lock`, for the same defect: a
    threading lock orders threads inside one module object, but two module
    objects (a desktop reload, a second process) can still interleave a
    read-modify-write of this file and lose a record. The file lock is taken
    only by writers; GET /categories stays lenient and lock-free.
    """
    with _CATEGORIES_LOCK:
        fd = _acquire_file_lock(_categories_path().with_name(_CATEGORIES_LOCK_FILENAME))
        try:
            yield
        finally:
            _release_index_file_lock(fd)


def _read_categories_for_update() -> list[dict[str, Any]]:
    """Read the categories file for a path that is about to WRITE it.

    A present-but-unreadable file is fatal rather than [] for exactly the reason the
    index is: persisting that [] deletes every category the user made. The bad file
    is copied aside first so the records survive a manual repair. Callers hold
    `_CATEGORIES_LOCK`."""
    p = _categories_path()
    if not p.is_file():
        return []
    try:
        parsed = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise IndexUnreadableError(p, _quarantine_index(p), exc) from exc
    if not isinstance(parsed, dict):
        raise IndexUnreadableError(p, _quarantine_index(p), "the file is not a JSON object")
    cats = parsed.get("categories")
    if cats is None:
        return []
    if not isinstance(cats, list):
        raise IndexUnreadableError(p, _quarantine_index(p), "'categories' is not an array")
    return [c for c in cats if isinstance(c, dict)]


def _write_categories(categories: list[dict[str, Any]]) -> None:
    _atomic_write_text(
        _categories_path(),
        json.dumps({"categories": categories}, indent=2, sort_keys=True) + "\n",
    )


def _write_categories_or_500(categories: list[dict[str, Any]]) -> None:
    """Write the categories file, turning a filesystem failure into an actionable
    5xx rather than a bare traceback. The atomic replace means a failure leaves the
    prior file intact — there is no half-file to repair."""
    try:
        _write_categories(categories)
    except OSError as exc:
        raise HTTPException(
            500,
            _safe_error(
                exc,
                "could not update the category store; "
                "fix free space or permissions and retry",
            ),
        ) from exc


def _category_error(exc: IndexUnreadableError) -> HTTPException:
    """Turn an unreadable-categories failure into an actionable 5xx for the caller."""
    logger.error("chroma: %s", exc, exc_info=True)
    return HTTPException(
        500,
        "the category store is unreadable; a copy was kept beside it. "
        "Repair or remove the file, then retry",
    )


def _sorted_categories(categories: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Deterministic order for display: `(order, id)`, with a stable fallback for a
    record whose order is missing or not an int (an older hand-written file)."""
    def key(record: dict[str, Any]) -> tuple[int, str]:
        order = record.get("order")
        return (order if isinstance(order, int) else 1_000_000, str(record.get("id") or ""))

    return sorted(categories, key=key)


def _known_category_ids(categories: list[dict[str, Any]]) -> set[str]:
    return {str(c.get("id")) for c in categories if isinstance(c.get("id"), str)}


def _resolve_category_id(raw_id: str, known: set[str]) -> str:
    """Resolve a path id to the id actually stored: exact match first, then slug.

    Ids minted before `_slugify` was capped can be longer than it now returns, so
    an exact hit must win. Shortening the rule without this would orphan every
    long id already in a user's store — the record would still be there and no
    route could reach it.
    """
    if raw_id in known:
        return raw_id
    return _slugify(raw_id)


def _assign_dense_category_order(
    categories: list[dict[str, Any]], ordered_ids: list[str] | None = None
) -> list[dict[str, Any]]:
    """The ONE writer of category `order`: rewrite it densely in display order.

    `ordered_ids` pins a complete display order (PUT /categories/order) and must
    name every record exactly once. Without it the current display order from
    `_sorted_categories` is preserved. Create, delete, reorder and pack import
    all go through here, so a gap left by a delete cannot make two records share
    an `order` and let the sort tie-break arbitrarily.
    """
    if ordered_ids is None:
        ordered = _sorted_categories(categories)
    else:
        # A store can hold two records under one id (a hand-repaired or legacy
        # file). Collapsing them into a dict DROPPED one of them and answered
        # 200, so the map keeps every record and the display order is applied
        # per id, duplicates included, in their stored relative order.
        by_id: dict[str, list[dict[str, Any]]] = {}
        for record in categories:
            key = record.get("id")
            if isinstance(key, str):
                by_id.setdefault(key, []).append(record)
        ordered = []
        for cid in ordered_ids:
            ordered.extend(by_id.pop(cid, []))
        ordered.extend(r for group in by_id.values() for r in group)
        ordered.extend(c for c in categories if not isinstance(c.get("id"), str))
    base = len(BUILTIN_CATEGORY_IDS)
    for index, record in enumerate(ordered):
        record["order"] = base + index
    return ordered


def _category_title_conflicts(
    bundle_cats: list[dict[str, str]], categories: list[dict[str, Any]]
) -> list[dict[str, str]]:
    """Titles a bundle offers for ids the user already has under another title.

    Preview and confirm use the same rule: report each id ONCE, with the title
    kept and the title offered. The local record is never edited here.
    """
    titles = {
        str(c.get("id")): str(c.get("title") or c.get("id"))
        for c in categories
        if isinstance(c.get("id"), str)
    }
    conflicts: list[dict[str, str]] = []
    seen: set[str] = set()
    for cat in bundle_cats:
        cid = cat["id"]
        kept = titles.get(cid)
        # Compared in NFC: the same title typed on macOS arrives NFD and would
        # otherwise be a conflict on EVERY import, one no rename could clear.
        same = kept is not None and (
            unicodedata.normalize("NFC", kept) == unicodedata.normalize("NFC", cat["title"])
        )
        if cid not in seen and kept is not None and not same:
            conflicts.append({"id": cid, "kept": kept, "offered": cat["title"]})
            seen.add(cid)
    return conflicts


def _unscalar(value: str) -> str:
    """Undo `_yaml_scalar`: strip one layer of single quotes, un-double any inside."""
    if len(value) >= 2 and value[0] == "'" and value[-1] == "'":
        return value[1:-1].replace("''", "'")
    return value


def _read_skin_text(path: Path) -> str:
    """Read a skin file as UTF-8 text, turning an unreadable file into an
    actionable error instead of an unhandled exception.

    `UnicodeDecodeError` is a `ValueError`, NOT an `OSError`, so the
    `except OSError` guards around this code never caught it: one mis-encoded
    skin file 500'd the export of EVERY skin, and `GET /skins/{name}` died with
    a bare traceback. A file that cannot be read is named, not crashed on."""
    try:
        return path.read_text(encoding="utf-8")
    except UnicodeDecodeError as exc:
        raise HTTPException(
            500,
            _safe_error(exc, f"the skin file {path.name} is not readable UTF-8"),
        ) from exc
    except OSError as exc:
        raise HTTPException(
            500, _safe_error(exc, f"the skin file {path.name} could not be read")
        ) from exc


def _read_skin_file(path: Path) -> dict[str, Any]:
    """Parse the flat skin shape `_dump_skin_yaml` writes: top-level `key: 'v'`
    scalars plus nested `key:` blocks of indented `inner: 'v'`.

    A tiny reader rather than a YAML dependency — the module imports nothing
    private from the Hermes core (rule 9), and this exact shape is all it writes
    or reads. **Not** a general YAML parser: anything it does not model is left
    out of the result rather than guessed at."""
    data: dict[str, Any] = {}
    current: dict[str, Any] | None = None
    for raw in _read_skin_text(path).splitlines():
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        if raw[:1] in (" ", "\t"):
            if current is not None:
                key, _, value = raw.strip().partition(":")
                current[key.strip()] = _unscalar(value.strip())
            continue
        key, _, value = raw.partition(":")
        key = key.strip()
        value = value.strip()
        if value == "":
            current = {}
            data[key] = current
        else:
            current = None
            data[key] = _unscalar(value)
    return data


def _row_palettes(data: dict[str, Any]) -> tuple[dict[str, str], dict[str, str]]:
    """A listing row's (light, dark) palettes, straight from the parsed skin.

    `light_colors` falls back to the shared `colors` (a single-polarity skin ships
    one palette); `dark_colors` has NO fallback, because a file with no dark block
    is a light-only skin and the pane's mode support must say so. Anything absent
    becomes {} rather than raising: the picker lists what is on disk even when a
    file cannot be parsed."""
    def _string_map(value: Any) -> dict[str, str]:
        return {str(k): str(v) for k, v in value.items()} if isinstance(value, dict) else {}

    return _string_map(data.get("light_colors") or data.get("colors")), _string_map(data.get("dark_colors"))


def _transport_path(scene: str, mode: str) -> Path:
    return _skins_dir() / f"{TRANSPORT_PREFIX}{scene}-{mode}.yaml"


def _is_transport_scene(scene: str) -> bool:
    """True when a scene exists only as a gateway transport file.

    Those files are the proof a built-in scene exists, and the wrong door for
    ``PUT /skins/{name}``: a built-in is never rewritten in place, so the honest
    answer is a 409 that names the override route, not an unknown-name 404.
    """
    return any(_transport_path(scene, mode).is_file() for mode in EDITOR_MODES)


def _authored_scene(scene: str) -> dict[str, dict[str, str]]:
    """The authored (as-shipped) palettes for a built-in scene, read from its
    gateway transport skins — the files the CLI already follows.

    A scene "exists" for the editor exactly when one of those files does: the
    backend cannot re-mint a palette it cannot see, and this is also the honest
    refusal for a merely mistyped or unknown slug — a 404 that NAMES the scene."""
    authored: dict[str, dict[str, str]] = {}
    for mode in EDITOR_MODES:
        path = _transport_path(scene, mode)
        if path.is_file():
            try:
                parsed = _read_skin_file(path)
            except (OSError, HTTPException):
                # An unreadable transport file is skipped, not fatal: one bad
                # file must not take the whole scene down.
                continue
            colors = parsed.get("colors")
            if isinstance(colors, dict):
                authored[mode] = {str(k): str(v) for k, v in colors.items()}
    if not authored:
        raise HTTPException(
            404,
            f"'{scene}' is not a built-in scene Chroma can override (no "
            f"{TRANSPORT_PREFIX}{scene}-light.yaml or -dark.yaml beside the owned skins)",
        )
    return authored


def _mint_transport(scene: str, mode: str, palette: dict[str, str]) -> None:
    """Rewrite one gateway transport skin from ``palette``.

    This is the file the CLI and every connected Desktop read, so re-minting it is
    what makes an edit — or a Reset — visible outside the picker (§17.3.3). It is a
    DERIVED artefact, rebuilt by `scripts/regenerate.py`; the authored catalogue
    itself is never touched."""
    path = _transport_path(scene, mode)
    data = {
        "name": path.stem,
        "description": f"Theme Picker transport for {scene} ({mode})",
        "colors": palette,
    }
    _atomic_write_text(path, _dump_skin_yaml(data))


# --- E5: typography ----------------------------------------------------------
#
# A font choice rides the EXISTING overrides store. A typography edit is an override
# exactly like a colour edit (§17), so there is no new store and no new file. The
# authored fonts are NOT captured in the record the way authored colours are: the
# authored stack lives in the pane's SCENE_TYPOGRAPHY, which the pane already holds,
# so Reset needs nothing from here.
TYPOGRAPHY_KEYS: tuple[str, ...] = ("fontSans", "fontMono")

# A CSS font stack the pane will paste into a custom property. Generous for a real
# stack (`"Segoe WPC", "Segoe UI", -apple-system, ... , emoji`), but short enough
# that nothing pathological fits.
MAX_FONT_STACK_CHARS = 200

# Characters that would let a stack escape the declaration it is pasted into, plus
# `url(` — a stack has no business opening a URL. Everything a real stack uses
# (letters, digits, spaces, commas, quotes, hyphens, underscores, dots, parens) is
# allowed; this list is the whole refusal set.
_FONT_STACK_FORBIDDEN = (";", "{", "}", "<", ">", "\n", "\r", "url(")


def _validate_font_stack(value: Any, key: str) -> str:
    """Vet one font stack. Returns the stripped value or raises a named 400.

    Hostile by default: this string becomes a CSS value, so anything that could
    close the declaration or open a URL is refused rather than escaped — a font name
    has no legitimate use for those, so a rejection cannot lose real intent."""
    if not isinstance(value, str):
        raise HTTPException(400, f"'{key}' must be a string")
    stack = value.strip()
    if not stack:
        raise HTTPException(400, f"'{key}' must not be empty")
    if len(stack) > MAX_FONT_STACK_CHARS:
        raise HTTPException(
            400,
            f"'{key}' is {len(stack)} characters; a font stack is capped at {MAX_FONT_STACK_CHARS}",
        )
    lowered = stack.lower()
    for token in _FONT_STACK_FORBIDDEN:
        if token in lowered:
            shown = token.replace("\n", "\\n").replace("\r", "\\r")
            raise HTTPException(400, f"'{key}' contains {shown!r}, which a font stack may not contain")
    return stack


def _normalise_typography(mapping: Any) -> dict[str, str]:
    """Validate a request's `typography` map. An unknown key is a 400 naming it and
    the valid keys — never a silent drop."""
    if mapping is None:
        return {}
    if not isinstance(mapping, dict):
        raise HTTPException(400, "'typography' must be an object")
    out: dict[str, str] = {}
    for key, value in mapping.items():
        if key not in TYPOGRAPHY_KEYS:
            raise HTTPException(
                400,
                f"'{key}' is not an editable typography key; valid keys are "
                f"{', '.join(TYPOGRAPHY_KEYS)}",
            )
        out[key] = _validate_font_stack(value, key)
    return out


def _normalise_palette(mapping: Any, *, what: str) -> dict[str, str]:
    """Validate and normalise one `{role: hex}` map.

    Three refusals, each naming the offence: a non-object, an unknown role (never
    silently dropped), and a value that is not a colour (named, so the user sees
    which swatch was rejected)."""
    if mapping is None:
        return {}
    if not isinstance(mapping, dict):
        raise HTTPException(400, f"{what} must be an object of role -> hex colour")
    unknown = [k for k in mapping if k not in EDITABLE_SKIN_KEYS]
    if unknown:
        raise HTTPException(
            400,
            f"unknown role {unknown[0]!r} in {what}: editable roles are "
            f"{', '.join(EDITABLE_SKIN_KEYS)}",
        )
    out: dict[str, str] = {}
    for key, value in mapping.items():
        try:
            cleaned = _hex(value)
        except ValueError as exc:
            raise HTTPException(400, f"invalid colour for '{key}': {exc}") from exc
        if cleaned is None:
            raise HTTPException(400, f"invalid colour for '{key}': {value!r} is not a hex colour")
        out[key] = cleaned
    return out


def _effective_roles(authored: dict[str, str], change: dict[str, str]) -> dict[str, str]:
    """override ?? authored, restricted to the editable keys, so the response is
    the palette the pane should render rather than the whole transport map."""
    merged: dict[str, str] = {}
    for key in EDITABLE_SKIN_KEYS:
        if key in change:
            merged[key] = change[key]
        elif key in authored:
            merged[key] = authored[key]
    return merged


def _editor_name(
    value: str, *, field: str, builtin_hint: bool, allow_derived: bool = True
) -> str:
    """Normalise and vet a user-supplied name that becomes a filename.

    When a built-in is the problem, the refusal NAMES the override route: a
    built-in is never rewritten in place, so `PUT /skins/{name}` is simply the
    wrong door and the message has to say which one is right."""
    clean = (value or "").strip().lower()
    if _is_unsafe_name(clean):
        raise HTTPException(400, f"{field} must be a slug (lower-case, hyphens)")
    _check_name_length(clean, field)
    _refuse_reserved_prefix(clean, field)
    if not allow_derived:
        _refuse_derived_name(clean, field)
    if clean in CORE_NAMES:
        if builtin_hint:
            raise HTTPException(
                409,
                f"'{clean}' is a built-in scene; a built-in is never rewritten in "
                f"place — edit it through PUT /overrides/{clean}, and reset it with "
                f"DELETE /overrides/{clean}",
            )
        raise HTTPException(409, f"'{clean}' is a built-in skin")
    return clean


@router.get("/schema")
def get_schema() -> dict[str, Any]:
    """The editor's only source of truth for what it may edit.

    The six role groups, the ten palette keys they cover, the mode pair, and the
    caps the writer enforces — so the pane renders its rows from the backend's own
    vocabulary instead of a copy that can drift from it."""
    groups: list[dict[str, Any]] = []
    seen: dict[str, int] = {}
    for key, group, purpose in EDITABLE_ROLES:
        if group not in seen:
            seen[group] = len(groups)
            groups.append({"id": group, "purpose": purpose, "keys": []})
        groups[seen[group]]["keys"].append(key)
    return {
        "ok": True,
        "modes": list(EDITOR_MODES),
        "roles": [
            {"id": key, "label": key.replace("_", " "), "group": group, "purpose": purpose}
            for key, group, purpose in EDITABLE_ROLES
        ],
        "groups": groups,
        "paletteKeys": list(EDITABLE_SKIN_KEYS),
        "typography": [
            {"id": key, "label": "Sans" if key == "fontSans" else "Mono"}
            for key in TYPOGRAPHY_KEYS
        ],
        # The twelve measured shelves, in display order. The pane renders its own copy;
        # this is here so the two cannot drift without a test noticing.
        "categories": list(BUILTIN_CATEGORY_IDS),
        "caps": {"maxColors": MAX_THEME_COLORS, "maxBytes": MAX_THEME_BYTES},
    }


# --- E1: read a skin, write a user skin, override a built-in, reset ----------


class ScenePaletteRequest(BaseModel):
    """A skin-keyed palette the editor sends: the ten roles per mode, the two
    typography keys, plus the identity fields the same save may update."""

    light: dict[str, str] = {}
    dark: dict[str, str] = {}
    typography: dict[str, str] = {}
    label: str = ""
    description: str = ""
    # The per-skin category assignment. "" clears it — the skin then falls back to
    # its measured shelf in the pane. A category lives on the index record, never in
    # the skin YAML: the CLI does not read one, and a key it ignores is a key that
    # would be silently dropped on the next regeneration.
    category: str = ""


class OverrideRequest(BaseModel):
    """One scene override: the roles that differ from the authored palette, per
    mode, plus the fonts that differ from the authored stack. A mode may be omitted;
    the untouched roles keep their authored values. `typography` holds only the keys
    the user set — an absent key means "keep the authored font"."""

    light: dict[str, str] = {}
    dark: dict[str, str] = {}
    typography: dict[str, str] = {}


# Declared above the DELETE/PUT `/skins/{name}` pair only for readability — the
# methods differ, so neither shadows the other. `/skins/rename` (POST) stays
# where it is, above every path-parameter route.
@router.get("/skins/{name}")
def get_skin(name: str) -> dict[str, Any]:
    """One owned skin's palette, both modes.

    `GET /skins` lists owned skins but not their colours, so without this the pane
    cannot open one. Only OWNED skins answer: a skin Chroma never wrote is not
    ours to describe, and a hand-authored file has no provenance to trust."""
    clean = _editor_name(name, field="skin name", builtin_hint=False)
    record = _owned_record(clean)
    path = _skins_dir() / f"{clean}.yaml"
    if not path.is_file():
        raise HTTPException(404, f"'{clean}' has no skin file")
    data = _read_skin_file(path)
    colors = data.get("colors") if isinstance(data.get("colors"), dict) else {}
    light = data.get("light_colors") if isinstance(data.get("light_colors"), dict) else colors
    dark = data.get("dark_colors") if isinstance(data.get("dark_colors"), dict) else colors
    typography = data.get("typography") if isinstance(data.get("typography"), dict) else {}
    return {
        "ok": True,
        "name": clean,
        "label": record.get("label") or clean,
        "category": record.get("category") or "",
        "description": data.get("description") or "",
        "light": light,
        "dark": dark,
        "colors": colors,
        "typography": {str(k): str(v) for k, v in typography.items()},
    }


@router.put("/skins/{name}")
def put_skin(name: str, req: ScenePaletteRequest) -> dict[str, Any]:
    """Rewrite a USER skin from a skin-keyed palette.

    A SEPARATE writer from `import_skin`, deliberately. That one maps TweakCN
    tokens (`foreground`, `primary`, `cardForeground`), so handing it a scene
    palette would read `ui_accent` as absent and mint `#ffffff` — a silent
    corruption. This writer speaks the skin role palette and the typography keys,
    and nothing else.

    The index is read through the STRICT path under the write lock: a corrupt
    index aborts the write rather than being persisted as {} (the 8a06221 defect).
    A failed index write rolls the file back to its exact prior bytes."""
    clean = _editor_name(name, field="skin name", builtin_hint=True)

    oversized = _theme_too_large({"colors": req.light, "darkColors": req.dark})
    if oversized:
        raise HTTPException(413, f"palette is too large: {oversized}")
    light = _normalise_palette(req.light, what="light")
    dark = _normalise_palette(req.dark, what="dark")
    typography = _normalise_typography(req.typography)
    # Bound the two display strings here, before ANY write: a refusal must be a
    # whole refusal, not a palette saved with a half-applied label or description.
    label = _bounded_text(req.label, field="label", limit=MAX_TITLE_CHARS)
    description = _bounded_text(req.description, field="description", limit=MAX_DESCRIPTION_CHARS)
    # A category assignment IS an edit, so it counts as content here. Pydantic's
    # `model_fields_set` separates "category omitted" from "category explicitly
    # cleared" -- both are falsy, but only the first means "nothing to write".
    if (
        not light
        and not dark
        and not typography
        and not description
        and not label
        and "category" not in req.model_fields_set
    ):
        raise HTTPException(
            400,
            "nothing to write: send at least one role, a font, a label, a description or a category",
        )

    # A category assignment IS an edit, so it counts as content above. Validate it
    # before anything is written: a bad value must not leave a half-applied save.
    category = (req.category or "").strip()
    if category:
        known = set(BUILTIN_CATEGORY_IDS) | _known_category_ids(_read_categories())
        if category not in known:
            raise HTTPException(
                400,
                f"'{category}' is not a category Chroma knows; valid values are "
                f"{', '.join(sorted(known))}",
            )

    target = _skins_dir() / f"{clean}.yaml"

    with _index_lock():
        try:
            index = _read_index_for_update()
        except IndexUnreadableError as exc:
            raise _index_error(exc) from exc
        record = index.get(clean)
        if not isinstance(record, dict):
            # Not a skin Chroma owns. If it is a scene the gateway already
            # follows, the user reached the wrong door: a built-in is never
            # rewritten in place, and its colours live on the override route.
            # Say so (409), rather than the bare unknown-name 404 the transport
            # case used to fall through to (§19.2 item 3).
            if _is_transport_scene(clean):
                raise HTTPException(
                    409,
                    f"'{clean}' is a built-in scene; a built-in is never rewritten in "
                    f"place — edit it through PUT /overrides/{clean}, and reset it with "
                    f"DELETE /overrides/{clean}",
                )
            raise HTTPException(404, f"'{clean}' is not a skin Chroma manages")

        if not target.is_file():
            raise HTTPException(404, f"'{clean}' has no skin file")

        original_text = _read_skin_text(target)
        existing = _read_skin_file(target)
        base_colors = existing.get("colors") if isinstance(existing.get("colors"), dict) else {}
        # The editor DISPLAYS `light_colors` (see `get_skin`), and the pane
        # sends only the roles the user actually edited. Merging those edits
        # over `colors` therefore replaced a divergent light palette with the
        # shared one on the first save — the palette the user was looking at
        # vanished. The merge base must be the palette that was DISPLAYED.
        base_light = (
            existing.get("light_colors")
            if isinstance(existing.get("light_colors"), dict)
            else base_colors
        )
        # Symmetric with `base_light` above and with what `get_skin` DISPLAYS: a
        # skin with one palette shows `colors` in both modes, so a light-only save
        # must not leave dark behind as an empty map — `get_skin` would then show
        # the edited light palette as dark, and the user's dark mode would move
        # without an instruction.
        base_dark = (
            existing.get("dark_colors")
            if isinstance(existing.get("dark_colors"), dict)
            else base_colors
        )
        merged_light = {**base_light, **light}
        merged_dark = {**base_dark, **dark}
        # A font-only save still has to land in the file. Merge over the stored
        # map the same way the palettes merge, so a save that carries one font
        # leaves the other one alone.
        base_typography = (
            existing.get("typography") if isinstance(existing.get("typography"), dict) else {}
        )
        merged_typography = {**base_typography, **typography}

        data: dict[str, Any] = {
            "name": clean,
            "description": description or existing.get("description") or record.get("label") or clean,
            "colors": merged_light,
        }
        if merged_light:
            data["light_colors"] = merged_light
        if merged_dark:
            data["dark_colors"] = merged_dark
        if merged_typography:
            data["typography"] = merged_typography

        # ONE first-edit snapshot, owned by the shared writer and called by the
        # tool's in-place writer too: the first state survives every later save.
        _skin_files.snapshot_original(target.parent, clean)
        try:
            _atomic_write_text(target, _dump_skin_yaml(data))
        except OSError as exc:
            raise HTTPException(
                500, _safe_error(exc, f"could not write the skin file {target.name}")
            ) from exc

        # The per-mode transports are minted AFTER the index write (below): a
        # failed index write rolls the skin file back, and transports written
        # first would then advertise a palette the skin no longer holds.

        updated = dict(record)
        if light:
            updated.setdefault("gateway", {})["light"] = f"{clean}-light"
        if dark:
            updated.setdefault("gateway", {})["dark"] = f"{clean}-dark"
        if label:
            updated["label"] = label
        # "" is a real value here, not an omission: it clears the assignment.
        updated["category"] = category
        updated["editedAt"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
        index[clean] = updated
        try:
            _write_index(index)
        except OSError as exc:
            # A rewrite whose provenance we could not record is a palette the pane
            # cannot explain. Put the file back exactly as it was; the edit is one
            # click from being redone, the lost provenance is not.
            try:
                _atomic_write_text(target, original_text)
            except OSError:
                pass
            raise HTTPException(
                500,
                _safe_error(
                    exc,
                    "the skin file was rewritten but the provenance index could not be "
                    "updated; the file was rolled back. Fix free space or permissions and retry",
                ),
            ) from exc

        # The Desktop's converter reads only a skin's `colors` key, so this
        # file's pair shape (light in `colors`) paints light in every mode. Mint
        # one single-mode transport per polarity — that is what it can read.
        # A failure here is loud: the edit landed, but the Desktop would repaint
        # from a stale palette, which is the bug this exists to prevent.
        try:
            _mint_owned_pair(clean, merged_light, merged_dark, data["description"])
        except OSError as exc:
            raise HTTPException(
                500,
                _safe_error(
                    exc,
                    "the skin was saved but its gateway transports were not; "
                    "apply another theme before trusting the Desktop to paint this one",
                ),
            ) from exc

    logger.info("rewrote skin %s", clean)
    return {
        "ok": True,
        "name": clean,
        "label": updated.get("label") or clean,
        "description": data["description"],
        "light": merged_light,
        "dark": merged_dark,
        "colors": merged_light,
        "category": updated.get("category") or "",
        "typography": merged_typography,
    }


def _reregister_restored(name: str, restored: dict[str, Any]) -> None:
    """Apply the restored identity, under the caller's `_index_lock`.

    The field list is the shared writer's, so the pane's revert and the gallery
    tool's revert re-register the same state. `source` and `importedAt` stay.
    """
    try:
        index = _read_index_for_update()
    except IndexUnreadableError as exc:
        raise _index_error(exc) from exc
    entry = index.get(name)
    if not isinstance(entry, dict):
        return
    _skin_files.register_restored_fields(entry, restored)
    try:
        _write_index(index)
    except OSError as exc:
        raise HTTPException(
            500,
            _safe_error(
                exc,
                "the skin was restored but its provenance index could not be "
                "updated; the skin file was rolled back. Fix free space or "
                "permissions and retry",
            ),
        ) from exc


@router.post("/skins/{name}/revert")
def revert_skin(name: str) -> dict[str, Any]:
    """Put the first-edit snapshot back through the ONE shared restore helper.

    The pane's PUT now writes that snapshot through `_skin_files.snapshot_original`,
    so a skin edited HERE is revertible even when the agent never touched it.
    One atomic write of the skin file is this module's broadcast: the gateway's
    watcher sees it and every live surface follows (module docstring, lines 5-9).
    """
    clean = _editor_name(name, field="skin name", builtin_hint=False)
    skins = _skins_dir()
    target = skins / f"{clean}.yaml"
    if not _skin_files.originals_path(skins, clean).is_file():
        # A name with no skin at all is the usual unknown-name 404; a skin that
        # has never been edited has the snapshot-specific one.
        detail = (f"'{clean}' is not a skin Chroma manages" if not target.is_file()
                  else f"no snapshot for {clean}")
        raise HTTPException(404, detail)
    if not target.is_file():
        raise HTTPException(404, f"'{clean}' has no skin file")

    with _index_lock():
        try:
            _skin_files.restore_snapshot(
                skins, clean, target, write=_atomic_write_text,
                reindex=lambda restored: _reregister_restored(clean, restored),
            )
        except OSError as exc:
            raise HTTPException(
                500, _safe_error(exc, "could not restore the skin file from its snapshot")
            ) from exc
    logger.info("reverted skin %s to its first-edit snapshot", clean)
    return {"ok": True, "name": clean, "restored": True}


@router.get("/overrides")
def list_overrides() -> dict[str, Any]:
    """Every override record, so the pane can mark edited scenes on load.

    The authored catalogue is unchanged by an override; this file is the only
    place user intent lives, and it is not part of any build."""
    overrides = _read_overrides()
    return {"ok": True, "count": len(overrides), "overrides": overrides}


@router.put("/overrides/{scene}")
def put_override(scene: str, req: OverrideRequest) -> dict[str, Any]:
    """Write one override for a BUILT-IN scene and return the effective palette.

    An override is a RECORD, not a mutation: the authored skin files and the
    generated catalogue are never rewritten. The scene's gateway transport skins
    are re-minted from the effective palette, because an edit the CLI cannot see is
    the bug this product exists to fix. The authored palette is captured in the
    record so that Reset is self-contained and a reset can never depend on state
    the CLI has since moved."""
    clean = (scene or "").strip().lower()
    if _is_unsafe_name(clean):
        raise HTTPException(400, "scene name must be a slug (lower-case, hyphens)")

    oversized = _theme_too_large({"colors": req.light, "darkColors": req.dark})
    if oversized:
        raise HTTPException(413, f"override is too large: {oversized}")
    light = _normalise_palette(req.light, what="light")
    dark = _normalise_palette(req.dark, what="dark")
    typography = _normalise_typography(req.typography)
    # An override that sets ONLY a font is a valid edit — the guard widens to admit it.
    if not light and not dark and not typography:
        raise HTTPException(400, "an override must change at least one role or font")

    with _overrides_lock():
        try:
            overrides = _read_overrides_for_update()
        except IndexUnreadableError as exc:
            raise _index_error(exc) from exc
        prior = dict(overrides)

        authored = _authored_scene(clean)  # 404 by name when the scene is unknown

        full: dict[str, dict[str, str]] = {}
        effective: dict[str, dict[str, str]] = {}
        for mode, change in (("light", light), ("dark", dark)):
            base = authored.get(mode, {})
            full[mode] = {**base, **change}
            effective[mode] = _effective_roles(base, change)

        record = {
            "light": light,
            "dark": dark,
            "authored": {mode: authored.get(mode, {}) for mode in EDITOR_MODES},
            "at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        }
        # Only the keys the user set — the same "record what they set, not what they
        # cleared" rule the colour half follows. An absent/empty map means "no font
        # override", and is omitted so an older record keeps its exact old shape.
        if typography:
            record["typography"] = typography
        overrides[clean] = record
        try:
            _write_overrides(overrides)
        except OSError as exc:
            raise HTTPException(
                500, _safe_error(exc, "could not write the overrides file; "
                             "fix free space or permissions and retry")
            ) from exc

        try:
            # A typography-only change does NOT mint a transport skin: a skin YAML
            # carries colours, not fonts, so minting would be a lie about what the
            # CLI received. Mint only when a colour actually changed.
            if light or dark:
                for mode in EDITOR_MODES:
                    if full[mode]:
                        _mint_transport(clean, mode, full[mode])
        except OSError as exc:
            # The record claims an edit whose CLI skin we could not mint. Undo the
            # record so the pane and the CLI cannot disagree about what is live;
            # the previously stored override (if any) is left exactly as it was.
            try:
                _write_overrides(prior)
            except OSError:
                pass
            raise HTTPException(
                500, _safe_error(
                    exc,
                    f"could not re-mint the transport skins for '{clean}'; "
                    "the override was rolled back",
                )
            ) from exc

    logger.info("wrote override for %s", clean)
    return {
        "ok": True,
        "scene": clean,
        "light": effective["light"],
        "dark": effective["dark"],
        "typography": record.get("typography") or {},
        "at": record["at"],
    }


@router.delete("/overrides/{scene}")
def delete_override(scene: str) -> dict[str, Any]:
    """Reset one scene: drop its override record and restore its authored
    transport skins.

    Per-skin by construction — no other scene's record is read or written, so a
    reset can never disturb a neighbour. Reset is the affordance that makes an
    edit safe, which is why it ships with the editor rather than after it.

    Dropping the record drops the typography with it. There is nothing to restore
    from here: the authored font lives in the pane's `SCENE_TYPOGRAPHY`, which the
    pane already holds — there is no authored typography snapshot in this file."""
    clean = (scene or "").strip().lower()
    if _is_unsafe_name(clean):
        raise HTTPException(400, "scene name must be a slug (lower-case, hyphens)")

    with _overrides_lock():
        try:
            overrides = _read_overrides_for_update()
        except IndexUnreadableError as exc:
            raise _index_error(exc) from exc
        record = overrides.get(clean)
        if not isinstance(record, dict):
            raise HTTPException(404, f"'{clean}' has no override to reset")

        authored = record.get("authored") if isinstance(record.get("authored"), dict) else {}
        restored: dict[str, dict[str, str]] = {}
        for mode in EDITOR_MODES:
            palette = authored.get(mode)
            if isinstance(palette, dict) and palette:
                try:
                    _mint_transport(clean, mode, {str(k): str(v) for k, v in palette.items()})
                except OSError as exc:
                    raise HTTPException(
                        500, _safe_error(
                            exc, f"could not restore the authored transport for '{clean}'"
                        )
                    ) from exc
                restored[mode] = palette

        overrides.pop(clean, None)
        try:
            _write_overrides(overrides)
        except OSError as exc:
            raise HTTPException(
                500, _safe_error(exc, "could not write the overrides file; "
                             "fix free space or permissions and retry")
            ) from exc

    logger.info("reset override for %s", clean)
    return {"ok": True, "scene": clean, "reset": True, "restored": restored}


# --- E2: duplicate a scene's palette into a new owned skin -----------------
#
# The escape hatch the built-in rule needs: a user may not rewrite a built-in in
# place (§7), so they fork its palette into a skin we own. Both palettes arrive
# from the pane already resolved to the ten editable skin keys — the server
# RESOLVES NOTHING and INVENTS NOTHING. Reading the source scene to "fill in" an
# absent role would claim the user chose a colour they never saw; an absent role
# stays absent in the YAML (§6, line 123).


# --- E4: categories ----------------------------------------------------------
#
# A category is a named container for skins. The twelve BUILTIN_CATEGORY_IDS are the
# measured shelves the pane renders; this store holds only the user's OWN categories,
# which sit beside them as a second, additive axis. A skin joins one through the
# per-skin assignment on the index record (`PUT /skins/{name}`), never by moving a
# file — so this whole feature is index-and-sidecar only, and no skin file is ever
# rewritten or removed by it.


class CategoryCreateRequest(BaseModel):
    """A user's new category. `id` is optional: an empty id is slugified from the
    title, so the pane can offer a one-field form."""

    id: str = ""
    title: str = ""


class CategoryRenameRequest(BaseModel):
    """A display-title change only. The id is immutable: every skin's assignment
    keys on it, so rewriting it would orphan those skins."""

    model_config = ConfigDict(extra="allow")  # refused by name in the route, as 400
    title: str = ""


class CategoryOrderRequest(BaseModel):
    """The COMPLETE ordered list of user category ids — not a partial patch."""

    ids: list[str] = []


@router.patch("/categories/{cat_id}")
def rename_category(cat_id: str, req: CategoryRenameRequest) -> dict[str, Any]:
    """Change a user category's title and nothing else.

    The path id is slugified like the rest of this file, but the stored id is
    NEVER rewritten: it is the key every skin's assignment holds. Two categories
    may share a display title, so a title that slugifies to another category's
    id is fine — only ids collide, and ids are untouched here.
    """
    extra = req.model_extra or {}
    if extra:
        keys = ", ".join(sorted(str(key) for key in extra))
        raise HTTPException(400, f"only 'title' can be renamed; unknown field(s): {keys}")
    title = _bounded_text(req.title, field="title", limit=MAX_TITLE_CHARS)
    if not title:
        raise HTTPException(400, "a category needs a non-empty title")
    raw = (cat_id or "").strip()
    if raw in BUILTIN_CATEGORY_IDS or _slugify(raw) in BUILTIN_CATEGORY_IDS:
        raise HTTPException(409, f"'{_slugify(raw)}' is a built-in category and cannot be renamed")

    with _categories_lock():
        try:
            categories = _read_categories_for_update()
        except IndexUnreadableError as exc:
            raise _category_error(exc) from exc
        key = _resolve_category_id(raw, _known_category_ids(categories))
        if key not in _known_category_ids(categories):
            raise HTTPException(404, f"'{key}' is not a category Chroma manages")
        for record in categories:
            if str(record.get("id")) == key:
                record["title"] = title
                break
        _write_categories_or_500(categories)

    logger.info("renamed category %s", key)
    return {"ok": True, "id": key, "title": title}


def _first_duplicate(values: list[str]) -> str | None:
    """The first value that appears twice, in linear time. None when all are unique."""
    seen: set[str] = set()
    for value in values:
        if value in seen:
            return value
        seen.add(value)
    return None


@router.put("/categories/order")
def reorder_categories(req: CategoryOrderRequest) -> dict[str, Any]:
    """Rewrite `order` densely for EVERY user category, in the given order.

    A partial list is refused, never appended: PUT replaces the whole order and
    silently keeping unlisted records would put two of them on the same shelf.
    """
    # Exact-first, like every other route: `_slugify` on the way in would rewrite a
    # stored id it disagrees with (`my_cat` -> `my-cat`), and reorder would then refuse
    # a list the pane had just read from GET /categories.
    ids = [(value or "").strip() for value in req.ids]
    if len(ids) > MAX_CATEGORY_ORDER_IDS:
        raise HTTPException(
            400,
            f"'ids' names {len(ids)} categories; at most {MAX_CATEGORY_ORDER_IDS} are accepted "
            "(a shelf list, not a bulk import)",
        )
    if not ids:
        raise HTTPException(400, "'ids' must name every user category")
    for cid in ids:
        if not cid:
            raise HTTPException(400, "every entry in 'ids' must be a category id")
        if cid in BUILTIN_CATEGORY_IDS:
            raise HTTPException(409, f"'{cid}' is a built-in category and cannot be reordered")
    duplicate = _first_duplicate(ids)
    if duplicate is not None:
        raise HTTPException(400, f"'{duplicate}' appears more than once in 'ids'")

    with _categories_lock():
        try:
            categories = _read_categories_for_update()
        except IndexUnreadableError as exc:
            raise _category_error(exc) from exc
        known = _known_category_ids(categories)
        ids = [_resolve_category_id(value, known) for value in ids]
        duplicate = _first_duplicate(ids)
        if duplicate is not None:
            raise HTTPException(400, f"'{duplicate}' appears more than once in 'ids'")
        given = set(ids)
        unknown = sorted(given - known)
        if unknown:
            raise HTTPException(400, f"unknown category id(s) in 'ids': {', '.join(unknown)}")
        missing = sorted(known - given)
        if missing:
            raise HTTPException(400, f"'ids' is missing category id(s): {', '.join(missing)}")
        _write_categories_or_500(_assign_dense_category_order(categories, ids))

    logger.info("reordered %d user categories", len(ids))
    return {"ok": True, "ids": ids}


@router.get("/categories")
def list_categories() -> dict[str, Any]:
    """The user's OWN categories — the twelve built-ins are the pane's to render.

    Lenient read: an unreadable store shows as empty rather than taking the picker
    down. Nothing is ever written from this reading."""
    categories = _sorted_categories(_read_categories())
    return {
        "ok": True,
        "count": len(categories),
        "categories": [
            {"id": c.get("id"), "title": c.get("title") or c.get("id"), "order": c.get("order")}
            for c in categories
        ],
        "builtins": list(BUILTIN_CATEGORY_IDS),
    }


@router.post("/categories")
def create_category(req: CategoryCreateRequest) -> dict[str, Any]:
    """Create a user category.

    Refusals are explicit and named: an unsafe id, an empty title, a built-in id and
    a duplicate id each get their own status and message. A failed write is a 500 —
    the atomic replace leaves the prior file intact, so there is no half-file."""
    # Bound before the slug is derived: the 400 must name the field the user typed,
    # not the 81-character id it would otherwise reduce to.
    title = _bounded_text(req.title, field="title", limit=MAX_TITLE_CHARS)
    if not title:
        raise HTTPException(400, "a category needs a title")

    raw_id = (req.id or "").strip()
    cat_id = _slugify_id(raw_id) if raw_id else _slugify_id(title)
    if not cat_id or _is_unsafe_name(cat_id):
        raise HTTPException(
            400,
            f"'{raw_id or title}' does not reduce to a usable category id — "
            f"use letters, digits and hyphens",
        )
    if cat_id in BUILTIN_CATEGORY_IDS:
        raise HTTPException(409, f"'{cat_id}' is a built-in category")

    with _categories_lock():
        try:
            categories = _read_categories_for_update()
        except IndexUnreadableError as exc:
            raise _category_error(exc) from exc
        if cat_id in _known_category_ids(categories):
            raise HTTPException(409, f"'{cat_id}' already exists")
        # The record lands at the end; the ONE owner then reassigns every order
        # densely, so a gap left by an earlier delete cannot produce a collision.
        categories.append({"id": cat_id, "title": title})
        ordered = _assign_dense_category_order(categories)
        _write_categories_or_500(ordered)
        order = next(c["order"] for c in ordered if c.get("id") == cat_id)

    logger.info("created category %s", cat_id)
    return {"ok": True, "id": cat_id, "title": title, "order": order}


@router.delete("/categories/{cat_id}")
def delete_category(cat_id: str) -> dict[str, Any]:
    """Remove a user category.

    SAFE BY CONSTRUCTION: it deletes a record in the sidecar store and nothing else.
    No skin file and no index entry is touched — the skins that pointed at this
    category keep their colours and simply fall back to their measured shelf in the
    pane. That is why this route needs no rollback path."""
    raw = (cat_id or "").strip()
    if raw in BUILTIN_CATEGORY_IDS or _slugify(raw) in BUILTIN_CATEGORY_IDS:
        raise HTTPException(409, f"'{_slugify(raw)}' is a built-in category and cannot be deleted")

    with _categories_lock():
        try:
            categories = _read_categories_for_update()
        except IndexUnreadableError as exc:
            raise _category_error(exc) from exc
        key = _resolve_category_id(raw, _known_category_ids(categories))
        kept = [c for c in categories if str(c.get("id")) != key]
        if len(kept) == len(categories):
            raise HTTPException(404, f"'{key}' is not a category Chroma manages")
        # Same owner as create and reorder: close the gap, never leave two
        # records on one order. Still sidecar-only; no skin or index write.
        _write_categories_or_500(_assign_dense_category_order(kept))

    logger.info("deleted category %s", key)
    return {"ok": True, "id": key, "removed": True}


class DuplicateRequest(BaseModel):
    """Fork a palette into a brand-new owned skin.

    `light`/`dark` are CONCRETE skin-keyed maps (the same vocabulary
    `PUT /skins/{name}` accepts), never the pane's logical role ids. `typography`
    carries only the font keys the source profile set."""

    to: str
    label: str | None = None
    light: dict[str, str] = {}
    dark: dict[str, str] = {}
    typography: dict[str, str] = {}


def _owned_record_template(index: dict[str, Any]) -> dict[str, Any]:
    """A new record's SHAPE, copied from a record the index already holds.

    The index is the schema: whatever keys an owned record carries, a new one
    carries too — no field is invented here. Falls back to the key set
    `import_skin` writes when the index holds no owned record yet."""
    for meta in index.values():
        if isinstance(meta, dict) and meta.get("source") in ("user", "chroma"):
            return {key: None for key in meta}
    return {key: None for key in ("source", "label", "category", "importedAt")}


def _new_owned_record(
    index: dict[str, Any], *, label: str, pack: str | None, ts: str
) -> dict[str, Any]:
    """Build an owned-skin record carrying the keys the index already tolerates.

    `source`, `pack` and `importedAt` are always set (§5, line 96). `label` and
    `category` are only present when the copied shape has them, so a duplicate
    never mints a field the schema does not carry."""
    record = _owned_record_template(index)
    record["source"] = "user"
    record["pack"] = pack
    record["importedAt"] = ts
    record["label"] = label
    if "category" in record:
        record["category"] = ""
    return record


# The name allocator is the store's (`allocate_name`): `<base>`, then `<base>-2`
# … `<base>-50`, checking the index AND the disk under the store lock, and
# refusing with a named 400 when the budget is spent. `MAX_DUPLICATE_NAMES` is
# imported from the store; this wrapper keeps the (base, index, skins_dir)
# argument order the routes and the property tests already call.

def _free_duplicate_name(base: str, index: dict[str, Any], skins_dir: Path) -> tuple[str, bool]:
    """The first free fork name for `base`, and whether it differs from `base`."""
    with _http_refusals():
        return allocate_name(skins_dir, index, base)


@router.post("/skins/duplicate")
def duplicate_skin(req: DuplicateRequest) -> dict[str, Any]:
    """Fork a scene's effective palette into a brand-new owned skin.

    The result is a first-class skin: CLI-visible at the top level, individually
    deletable, exportable — written through the same `_dump_skin_yaml` path the
    importer uses. When the requested name is taken, the first free one is
    granted instead (`<base>-2`, `-3`…), and the response names the skin actually
    written; a collision is never a 409.
    """
    to = _guard_name(req.to, field="new name")

    oversized = _theme_too_large({"colors": req.light, "darkColors": req.dark})
    if oversized:
        raise HTTPException(413, f"palette is too large: {oversized}")
    # `_normalise_palette` is the skin-keyed validator: unknown roles are refused
    # BY NAME (never silently dropped) and a non-#rrggbb value is named too.
    light = _normalise_palette(req.light, what="light")
    dark = _normalise_palette(req.dark, what="dark")
    typography = _normalise_typography(req.typography)
    if not light and not dark and not typography:
        raise HTTPException(
            400,
            "a duplicate must carry at least one colour in the light or dark palette, "
            "or one typography key",
        )

    # Wave C, second pass: the fork's label reaches the skin file, the transport
    # label and the index, so it is the same display string as `put_skin`'s.
    label = _bounded_text(req.label, field="label", limit=MAX_TITLE_CHARS)

    with _index_lock():
        try:
            index = _read_index_for_update()
        except IndexUnreadableError as exc:
            raise _index_error(exc) from exc

        # A collision is not a refusal: the caller guessed a name, so the server
        # grants the first free one (`<base>`, then `-2`…). Checked against BOTH
        # the index and the filesystem inside the lock, so two concurrent forks
        # of one name cannot both take the same slot. A 409 remains only for a
        # forbidden name, which `_guard_name` already refused above.
        to, renamed = _free_duplicate_name(to, index, _skins_dir())
        target = _skins_dir() / f"{to}.yaml"

        _assert_mint_capacity()

        # Only the blocks the pane actually sent: an absent role stays absent, and
        # a whole absent mode stays absent (no empty `dark_colors:` key).
        data: dict[str, Any] = {"name": to, "description": label or to}
        if light:
            data["colors"] = light
            data["light_colors"] = light
        if dark:
            data["dark_colors"] = dark
        if typography:
            data["typography"] = typography

        # A fork is three files and one index entry: one transaction. The
        # journal records each file as it lands, so a failure while minting the
        # SECOND transport still removes the first one and the main skin.
        created: list[Path] = []
        try:
            _atomic_write_text(target, _dump_skin_yaml(data))
            created.append(target)
            _mint_owned_pair(to, light if light else {}, dark if dark else {}, label or to, created=created)
        except Exception as exc:
            for path in reversed(created):
                _unlink_quietly(path)
            if isinstance(exc, HTTPException):
                raise
            raise HTTPException(
                500,
                _safe_error(
                    exc,
                    f"could not write the skin files for {target.name}; "
                    f"rolled back {len(created)} file(s)",
                ),
            ) from exc

        index[to] = _new_owned_record(
            index,
            label=label or to,
            pack=None,
            ts=datetime.now(timezone.utc).isoformat(timespec="seconds"),
        )
        gw = {}
        if light:
            gw["light"] = f"{to}-light"
        if dark:
            gw["dark"] = f"{to}-dark"
        if gw:
            index[to]["gateway"] = gw
        try:
            _write_index(index)
        except OSError as exc:
            # A file with no provenance is a skin the picker can never manage —
            # and its per-mode transports would be counted as skins of their own
            # on the next listing, so exactly the files this call made go back.
            for path in reversed(created):
                _unlink_quietly(path)
            raise HTTPException(
                500,
                _safe_error(
                    exc,
                    "the skin file was written but the provenance index could not be "
                    "updated; the file was rolled back, so nothing is orphaned. "
                    "Fix free space or permissions and retry",
                ),
            ) from exc
        _invalidate_owned_pairs_cache()

    logger.info("duplicated a palette into skin %s", target)
    return {"ok": True, "name": to, "path": str(target), "renamed": renamed}


# --- E3: packs -------------------------------------------------------------
#
# A pack is METADATA, not a container (plan §4, §7): the member skins stay
# ordinary top-level files, so every one remains CLI-visible and individually
# deletable. The record lives at `<skins>/.chroma/packs/<slug>.json`.

PACKS_DIRNAME = "packs"
PACK_FORMAT_VERSION = 1
MAX_PACK_SKINS = 512
MAX_TOTAL_SKINS = 2048
# `_atomic_write_text` writes `<slug>.<8 random chars>.tmp` beside the record.
# On NTFS a 255-byte component allows a 242-character slug; 243 made the TEMP
# name too long and the filesystem's [Errno 22] reached the client with the
# absolute home path in it. Cap the slug where it becomes a filename.
MAX_PACK_SLUG_CHARS = 242
TRASH_RETENTION_DAYS = 30
# The purge cutoff is a float Unix timestamp. A very large positive `int` cannot
# be converted to one, so an unbounded query parameter turned a typo into a 500.
# 36 500 days is a century: beyond any recoverable-trash use, small enough to
# survive the arithmetic. The bound is named in the 400 so it is actionable.
MAX_TRASH_RETENTION_DAYS = 36500


def _derived_transport_names() -> set[str]:
    """Stems of the per-mode transports this plugin derived from owned skins.

    A derived transport (`<skin>-light`, `<skin>-dark`) is a projection of a skin
    Chroma owns, not a second skin: counting them would spend the user's cap
    twice per skin and let a delete report one file where three exist.
    """
    names: set[str] = set()
    try:
        index = _read_index()
    except Exception:
        return names
    for record in index.values():
        gateway = (record or {}).get("gateway") if isinstance(record, dict) else None
        if isinstance(gateway, dict):
            names.update(str(v) for v in gateway.values() if v)
    # An unindexed skin's transports are derived too: when its index record is
    # lost, the gateway map can no longer tell us the names. A `-light`/`-dark`
    # file whose owner `<base>.yaml` is on disk is still a projection of that
    # owner, never a second skin to list, count or fork.
    try:
        for candidate in _skins_dir().glob("*.yaml"):
            if candidate.stem.endswith(("-light", "-dark")):
                owner = candidate.stem.rsplit("-", 1)[0]
                if (candidate.parent / f"{owner}.yaml").is_file():
                    names.add(candidate.stem)
    except OSError as exc:  # a failed scan must not take the listing down
        logger.warning("chroma: could not scan derived transports: %s", exc)
    return names


def _owned_skin_count() -> int:
    """Skin files Chroma owns, counted on disk.

    The index can lag a crashed write, so the cap guards the disk, not the
    bookkeeping: count the files themselves. Derived transports are excluded —
    they are projections, named either by the built-in prefix or by an index
    record's `gateway` map.
    """
    try:
        derived = _derived_transport_names()
        return sum(
            1
            for entry in _skins_dir().iterdir()
            if entry.suffix in (".yaml", ".yml")
            and not entry.name.startswith(TRANSPORT_PREFIX)
            and entry.stem not in derived
        )
    except OSError:
        return 0


def _assert_mint_capacity(additional: int = 1) -> None:
    """Refuse to mint past MAX_TOTAL_SKINS.

    Call this INSIDE the write lock, before any file lands: a cap checked
    outside it is a cap that two concurrent imports both pass. The error is a
    409 with a user-safe message, never a bare 500.
    """
    used = _owned_skin_count()
    if used + max(additional, 0) > MAX_TOTAL_SKINS:
        raise HTTPException(
            409,
            f"skin limit reached ({used} of {MAX_TOTAL_SKINS}); "
            "delete a skin or export a pack first",
        )


def _packs_dir() -> Path:
    d = _skins_dir() / SIDECAR_DIRNAME / PACKS_DIRNAME
    d.mkdir(parents=True, exist_ok=True)
    return d


def _check_pack_slug(slug: str) -> None:
    """Refuse a pack slug too long to be a filename with its atomic temp name.

    The filesystem would raise a path-bearing OSError for what is really a bad
    input, and the client would see an absolute home path in a 500 detail.
    """
    if len(slug) > MAX_PACK_SLUG_CHARS:
        raise HTTPException(
            400,
            f"pack slug is too long (max {MAX_PACK_SLUG_CHARS} characters after "
            "slugifying); choose a shorter pack name",
        )


def _pack_path(slug: str) -> Path:
    _check_pack_slug(slug)
    return _packs_dir() / f"{slug}.json"


# `_slugify` is the store's `slugify`: the same unbounded normaliser, shared with
# the agent half so a name minted there resolves here.
_slugify = slugify


def _slugify_id(value: str) -> str:
    """Mint a NEW id from a human title, capped at the name limit.

    A 300-character title used to mint a 300-character id, which then travelled
    into every category reference, every pack slug and every pane label. The cut
    happens after the alphabet substitution and strips the hyphen it can leave,
    so the id still passes `_is_unsafe_name`. Two different long titles may
    collide; that is the create route's 409 to report, not a reason to keep an
    unbounded id. Nothing that already exists is ever rewritten by this.
    """
    return _slugify(value)[:MAX_SKIN_NAME_CHARS].strip("-")


def _skin_palettes(path: Path) -> tuple[dict[str, str], dict[str, str]]:
    """Read a skin file's (light, dark) palettes, restricted to the editable keys.

    The same fallback `GET /skins/{name}` applies — dark/light fall back to the
    shared `colors` — then the map is narrowed to the ten skin keys so a bundle
    carries the writer's vocabulary, not an importer's fourteen tokens."""
    data = _read_skin_file(path)
    colors = data.get("colors") if isinstance(data.get("colors"), dict) else {}
    light = data.get("light_colors") if isinstance(data.get("light_colors"), dict) else colors
    dark = data.get("dark_colors") if isinstance(data.get("dark_colors"), dict) else colors
    keep = set(EDITABLE_SKIN_KEYS)
    return (
        {str(k): str(v) for k, v in light.items() if k in keep},
        {str(k): str(v) for k, v in dark.items() if k in keep},
    )


def _mint_owned_pair(
    name: str,
    light: dict[str, str],
    dark: dict[str, str],
    label: str = "",
    created: list[Path] | None = None,
) -> None:
    """Write the per-mode gateway transports for an owned skin.

    The body moved to `chroma_skin_files.mint_owned_pair` (P2) so the agent half mints
    the same pair as the routes, and the name stays because the call sites and
    the tests address it by module attribute. The WRITER is passed through from
    this module's ``_atomic_write_text``: rebinding that global is how the
    dashboard's rollback tests inject a failing transport, so the seam has to
    stay visible from here rather than being resolved inside the store.

    ``created`` is the caller's rollback journal, unchanged: each file is
    appended as it lands, so a failure on the SECOND transport can still remove
    the FIRST one.
    """
    with _http_refusals():
        mint_owned_pair(
            _skins_dir(),
            name,
            light,
            dark,
            label,
            created=created,
            write=_atomic_write_text,
        )


_ENSURE_OWNED_PAIRS_RAN = False


def _invalidate_owned_pairs_cache() -> None:
    """A write changed the skin set: let the next listing re-check the pairs.

    The repair is a one-shot boot migration, not a permanent invariant. A pack
    import, duplicate, rename or delete that happens after the first listing
    would otherwise run with a stale 'already repaired' flag and leave new
    skins without their transports. The endpoints now mint their own pairs;
    this flag is the safety net for older records, not their primary writer.
    """
    global _ENSURE_OWNED_PAIRS_RAN
    _ENSURE_OWNED_PAIRS_RAN = False


def _ensure_owned_pairs() -> None:
    global _ENSURE_OWNED_PAIRS_RAN
    with _index_lock():
        if _ENSURE_OWNED_PAIRS_RAN:
            return
        _ENSURE_OWNED_PAIRS_RAN = True
        try:
            try:
                index = _read_index_for_update()
            except IndexUnreadableError as exc:
                # A repair must never destroy the record it repairs. The lenient
                # read would turn a corrupt file into {} and this write would then
                # make that loss permanent, silently and without a quarantine.
                logger.error("chroma: refusing to repair the unreadable index at %s: %s", exc.path, exc)
                return
            skins_dir = _skins_dir()
            changed = False
            for name, meta in list(index.items()):
                record = meta if isinstance(meta, dict) else {}
                path = skins_dir / f"{name}.yaml"
                if not path.is_file():
                    continue
                try:
                    light, dark = _skin_palettes(path)
                except Exception:
                    continue
                if not (skins_dir / f"{name}-light.yaml").is_file() or not (skins_dir / f"{name}-dark.yaml").is_file():
                    _mint_owned_pair(name, light, dark, record.get("label") or name)
                    changed = True
                gw = {}
                if light:
                    gw["light"] = f"{name}-light"
                if dark:
                    gw["dark"] = f"{name}-dark"
                if gw and record.get("gateway") != gw:
                    record["gateway"] = gw
                    index[name] = record
                    changed = True
            if changed:
                try:
                    _write_index(index)
                except OSError as exc:
                    # The transports are on disk and correct; only the bookkeeping
                    # missed. Log it so a repair that keeps failing is visible, and
                    # let the next process try again rather than marking the repair
                    # done on a write that never landed.
                    logger.warning("chroma: could not record gateway names in the index: %s", exc)
        except Exception as exc:
            logger.warning("chroma _ensure_owned_pairs failed: %s", exc)
        # mark ran regardless
    return


def _derive_gateway(name: str, skins_dir: Path) -> dict[str, str]:
    gw = {}
    if (skins_dir / f"{name}-light.yaml").is_file():
        gw["light"] = f"{name}-light"
    if (skins_dir / f"{name}-dark.yaml").is_file():
        gw["dark"] = f"{name}-dark"
    return gw


def _free_slug(base: str, skins_dir: Path, index: dict[str, Any] | None = None) -> str:
    """The first free `<base>-N` name a preview may honestly promise.

    A proposal that confirm's own validator refuses is worse than no proposal:
    the pane writes the bytes under that name and the user cannot open, edit or
    delete the result. Apply the same length guard as the duplicate allocator,
    and check the index as well as the filesystem so a stale owned key is not
    offered as free. Kept at 409 on exhaustion: that refusal already has a test.
    """
    if index is None:
        index = _read_index()
    for n in range(2, MAX_TOTAL_SKINS + 2):
        suffix = f"-{n}"
        stem = base[: MAX_SKIN_NAME_CHARS - len(suffix)]
        try:
            candidate = _guard_name(stem + suffix, field="resolved skin name")
        except HTTPException:
            continue
        if candidate in index or (skins_dir / f"{candidate}.yaml").exists():
            continue
        return candidate
    raise HTTPException(
        409, f"no free name left for '{base}' — delete a skin before importing more"
    )


def _pack_record(
    slug: str, name: str, author: str, members: list[str], *, created: str | None = None
) -> dict[str, Any]:
    return {
        "chroma_pack": PACK_FORMAT_VERSION,
        "slug": slug,
        "name": (name or "").strip() or slug,
        "author": (author or "").strip(),
        "created": created or datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "members": [str(m) for m in members],
        "categories": [],  # v1 carried empty; E4 owns real categories
    }


@router.get("/packs")
def list_packs() -> dict[str, Any]:
    """Every pack record, with its member count and which members are missing.

    A pack whose skins were individually deleted says so rather than lying: the
    members it names are checked against the files that should carry them."""
    skins_dir = _skins_dir()
    packs: list[dict[str, Any]] = []
    for path in sorted(_packs_dir().glob("*.json")):
        slug = path.stem
        try:
            record = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            # One malformed pack must not 500 the whole list — report and move on.
            logger.warning("chroma pack unreadable at %s: %s", path, exc)
            packs.append(
                {
                    "slug": slug,
                    "name": slug,
                    "author": "",
                    "created": "",
                    "count": 0,
                    "members": [],
                    "missing": [],
                    "unreadable": True,
                    "error": "pack record could not be read",
                }
            )
            continue
        if not isinstance(record, dict):
            packs.append(
                {
                    "slug": slug,
                    "name": slug,
                    "author": "",
                    "created": "",
                    "count": 0,
                    "members": [],
                    "missing": [],
                    "unreadable": True,
                    "error": "pack record is not a JSON object",
                }
            )
            continue
        members = record.get("members") if isinstance(record.get("members"), list) else []
        members = [str(m) for m in members]
        missing = [m for m in members if not (skins_dir / f"{m}.yaml").is_file()]
        packs.append(
            {
                "slug": record.get("slug") or slug,
                "name": record.get("name") or slug,
                "author": record.get("author") or "",
                "created": record.get("created") or "",
                "count": len(members),
                "members": members,
                "missing": missing,
            }
        )
    return {"ok": True, "count": len(packs), "packs": packs}


class PackExportRequest(BaseModel):
    name: str
    members: list[str] = []
    author: str = ""


@router.post("/packs/export")
def export_pack(req: PackExportRequest) -> dict[str, Any]:
    """Gather member skins' CURRENT palettes into one versioned bundle document.

    Also writes the pack record, so an exported pack appears in `GET /packs`.
    Returned as JSON rather than a raw download because the plugin's only channel
    to the pane is a JSON REST call (see `export_skins`); the pane turns the
    document into a file.

    A member whose file is missing is a 400 that NAMES it — a silently short pack
    would claim to carry a skin it does not."""
    name = (req.name or "").strip()
    slug = _slugify(name)
    if _is_unsafe_name(slug):
        raise HTTPException(400, "pack name must produce a slug (letters, digits, hyphens)")
    _check_pack_slug(slug)

    skins_dir = _skins_dir()
    index = _read_index()
    bundle_skins: list[dict[str, Any]] = []
    for member in req.members:
        clean = _guard_name(member, field="member name", allow_derived=True)
        path = skins_dir / f"{clean}.yaml"
        if not path.is_file():
            raise HTTPException(400, f"pack member '{clean}' has no skin file")
        _owned_record(clean, index)  # 404 when the skin is not one Chroma manages
        light, dark = _skin_palettes(path)
        entry: dict[str, Any] = {
            "name": clean,
            "label": index.get(clean, {}).get("label") or clean,
            "light": light,
            "dark": dark,
        }
        # Typography rides with the skin: a pack that exported the palettes and
        # dropped the fonts re-imported as a different-looking skin that still
        # reported success.
        typography = _read_skin_file(path).get("typography") or {}
        if typography:
            entry["typography"] = typography
        bundle_skins.append(entry)

    created = datetime.now(timezone.utc).isoformat(timespec="seconds")
    bundle = {
        "chroma_pack": PACK_FORMAT_VERSION,
        "name": name,
        "author": (req.author or "").strip(),
        "created": created,
        "categories": [],  # v1 export carries none; E4 owns category creation
        "skins": bundle_skins,
    }

    try:
        _atomic_write_text(
            _pack_path(slug),
            json.dumps(
                _pack_record(
                    slug, name, req.author, [s["name"] for s in bundle_skins], created=created
                ),
                indent=2,
                sort_keys=True,
            )
            + "\n",
        )
    except OSError as exc:
        raise HTTPException(
            500, _safe_error(exc, f"could not write the pack record {slug}.json")
        ) from exc

    logger.info("exported pack %s (%d skins)", slug, len(bundle_skins))
    return bundle


class PackImportRequest(BaseModel):
    """A pack bundle document plus the preview/confirm switch."""

    chroma_pack: int | None = None
    name: str = ""
    author: str = ""
    created: str = ""
    categories: list[Any] = []
    skins: list[Any] = []
    dryRun: bool = False


def _validate_bundle_skins(req: PackImportRequest) -> list[dict[str, Any]]:
    """Hostile validation of a bundle's skins. Raises, naming the offence.

    Every rule is a refusal: a wrong format version, a non-slug (or path) name, an
    unknown role, a non-#rrggbb colour. Nothing is dropped silently."""
    if req.chroma_pack != PACK_FORMAT_VERSION:
        raise HTTPException(
            400,
            f"unsupported pack format: expected chroma_pack {PACK_FORMAT_VERSION}, "
            f"got {req.chroma_pack!r}",
        )
    if not isinstance(req.skins, list):
        raise HTTPException(400, "a pack bundle must carry a 'skins' array")
    if len(req.skins) > MAX_PACK_SKINS:
        raise HTTPException(413, f"pack declares {len(req.skins)} skins (limit {MAX_PACK_SKINS})")

    parsed: list[dict[str, Any]] = []
    for entry in req.skins:
        if not isinstance(entry, dict):
            raise HTTPException(400, "every pack skin must be an object")
        raw_name = entry.get("name")
        if not isinstance(raw_name, str):
            raise HTTPException(400, "every pack skin needs a string 'name'")
        # A name is a slug, never a path fragment: `_editor_name` refuses '../x',
        # 'a/b', a reserved device name and a built-in.
        clean = _editor_name(
            raw_name, field="skin name", builtin_hint=False, allow_derived=False
        )
        light = _normalise_palette(entry.get("light") or {}, what=f"light palette of '{clean}'")
        dark = _normalise_palette(entry.get("dark") or {}, what=f"dark palette of '{clean}'")
        typography = _normalise_typography(entry.get("typography") or {})
        label = entry.get("label")
        label_text = clean
        if isinstance(label, str) and label.strip():
            try:
                label_text = _bounded_text(label, field="label", limit=MAX_TITLE_CHARS)
            except HTTPException as exc:
                raise HTTPException(400, f"skin '{clean}': {exc.detail}") from exc
        # A bundle may also carry a description of its own. It is a display string
        # just like the label, so it gets the same bound and the same named refusal
        # in the dry run — never a silent drop of an oversized field.
        description = entry.get("description")
        if isinstance(description, str) and description.strip():
            try:
                _bounded_text(description, field="description", limit=MAX_DESCRIPTION_CHARS)
            except HTTPException as exc:
                raise HTTPException(400, f"skin '{clean}': {exc.detail}") from exc
        # The label becomes the skin file's `description:` — and the writer
        # refuses a control character there. Refuse it HERE too, so the preview
        # (which writes nothing) is where the user learns the bundle is broken.
        _refuse_control_characters(label_text, "label")
        parsed.append(
            {
                "name": clean,
                "label": label_text,
                "light": light,
                "dark": dark,
                "typography": typography,
            }
        )
    return parsed


def _validate_bundle_categories(req: PackImportRequest) -> None:
    """Hostile validation of a bundle's `categories` array. Raises, naming the offence.

    Every rule is a refusal — a malformed entry, an id that is not a usable slug, or
    an id colliding with a built-in. Nothing is dropped silently: a bundle that would
    shadow a measured shelf is a broken bundle, not one to import partially."""
    cats = req.categories
    if cats is None:
        return
    if not isinstance(cats, list):
        raise HTTPException(400, "'categories' must be an array")
    for entry in cats:
        if not isinstance(entry, dict):
            raise HTTPException(400, "every category must be an object")
        raw_id = entry.get("id")
        if not isinstance(raw_id, str) or not raw_id.strip():
            raise HTTPException(400, "every category needs a non-empty string 'id'")
        cid = _slugify(raw_id)
        if not cid or _is_unsafe_name(cid):
            raise HTTPException(
                400, f"category id '{raw_id}' is not a usable slug — use letters, digits and hyphens"
            )
        if cid in BUILTIN_CATEGORY_IDS:
            raise HTTPException(
                400, f"category id '{cid}' collides with a built-in category and cannot be imported"
            )


def _bundle_category_records(req: PackImportRequest) -> list[dict[str, str]]:
    """The bundle's categories, normalised to `{id, title}` pairs. Assumes the array
    already passed `_validate_bundle_categories`."""
    records: list[dict[str, str]] = []
    for entry in req.categories or []:
        if not isinstance(entry, dict):
            continue
        cid = _slugify(str(entry.get("id") or ""))
        if not cid:
            continue
        title = _bounded_text(entry.get("title"), field="title", limit=MAX_TITLE_CHARS) or cid
        records.append({"id": cid, "title": title})
    return records


def _import_bundle_categories(
    bundle_cats: list[dict[str, str]],
    changes: list[str],
    conflicts: list[dict[str, str]],
) -> None:
    """Create the bundle's categories in ONE locked read-modify-write.

    Called INSIDE the pack-import transaction, before the skins are written, so a
    later failure removes exactly those ids with `_undo_imported_categories`. Idempotent: an id
    already present with the same title is a no-op. A DIFFERENT title for an id
    the user already has is a conflict and is left alone — the pane may have
    renamed it, and an import must never undo the user's wording. Conflicts are
    appended once per id for the import response. A built-in id never reaches
    here — the validator refuses it. The file is untouched when nothing is added.
    """
    if not bundle_cats:
        return
    with _categories_lock():
        try:
            categories = _read_categories_for_update()
        except IndexUnreadableError as exc:
            raise _category_error(exc) from exc
        conflicts.extend(_category_title_conflicts(bundle_cats, categories))
        known = _known_category_ids(categories)
        added: list[str] = []
        for cat in bundle_cats:
            cid = cat["id"]
            if cid in known:
                continue
            # No order here: the ONE owner assigns it after the whole merge.
            categories.append({"id": cid, "title": cat["title"]})
            known.add(cid)
            added.append(cid)
            changes.append(cid)
        if added:
            existing = [
                str(c.get("id"))
                for c in _sorted_categories(categories)
                if isinstance(c.get("id"), str) and str(c.get("id")) not in added
            ]
            ordered = _assign_dense_category_order(categories, existing + added)
            _write_categories_or_500(ordered)


def _undo_imported_categories(added: list[str]) -> None:
    """Remove exactly the categories a failed import created — nothing else.

    This replaced a byte-snapshot rollback, and the difference is data loss. The
    snapshot was read BEFORE `_categories_lock()` and written back after a later
    failure, so every category a user created while the import ran was erased,
    although its create had answered 200. Undo is now per-id, takes the same lock
    as the create it undoes, and renumbers through the one order owner.
    """
    if not added:
        return
    doomed = set(added)
    try:
        with _categories_lock():
            try:
                categories = _read_categories_for_update()
            except IndexUnreadableError as exc:
                logger.warning("chroma import undo skipped, categories unreadable: %s", exc)
                return
            kept = [c for c in categories if str(c.get("id")) not in doomed]
            if len(kept) == len(categories):
                return
            existing = [str(c.get("id")) for c in _sorted_categories(kept)]
            _write_categories_or_500(_assign_dense_category_order(kept, existing))
    except (OSError, HTTPException) as exc:
        logger.warning("chroma import undo failed, categories may keep an empty row: %s", exc)


# faris: no caller since the import undo became per-id (`_undo_imported_categories`).
# Kept as an unplug, not deleted: a byte-level restore is the right tool if a future
# caller needs to put a whole file back, and this one is already proven.
# def _restore_categories(original_text: str | None) -> None:
#     """Best-effort restore of the categories store to its prior bytes (or absence)."""
#     try:
#         if original_text is None:
#             _unlink_quietly(_categories_path())
#         else:
#             _atomic_write_text(_categories_path(), original_text)
#     except OSError as exc:
#         logger.warning("chroma restore categories failed: %s", exc)


def _restore_index(original_text: str | None) -> None:
    """Best-effort restore of the index to its prior bytes (or absence)."""
    try:
        if original_text is None:
            _unlink_quietly(_index_path())
        else:
            _atomic_write_text(_index_path(), original_text)
    except OSError as exc:
        logger.warning("chroma restore index failed: %s", exc)


@router.post("/packs/import")
def import_pack(req: PackImportRequest) -> dict[str, Any]:
    """Preview a bundle, then import it as ONE transaction against the index.

    `dryRun` writes nothing and returns, per skin, `new` / `identical` / `collides`
    with the resolved target name. On confirm, the whole import is one
    transaction: every file and the index; a failure part-way rolls back what it
    wrote, because a half-imported pack is the failure this rule exists to stop.
    The lock is held for the whole transaction, not per file."""
    oversized = _theme_too_large({"skins": req.skins, "categories": req.categories})
    if oversized:
        raise HTTPException(413, f"pack is too large: {oversized}")

    parsed = _validate_bundle_skins(req)
    _validate_bundle_categories(req)
    bundle_cats = _bundle_category_records(req)

    name = (req.name or "").strip()
    slug = _slugify(name)
    pack_slug = slug if slug and not _is_unsafe_name(slug) else ""
    _check_pack_slug(pack_slug)
    skins_dir = _skins_dir()

    if req.dryRun:
        # The preview must see the same two stores confirm writes to: a name
        # with a stale owned record is not free even when its file is gone.
        index = _read_index()
        entries: list[dict[str, Any]] = []
        for skin in parsed:
            target = skins_dir / f"{skin['name']}.yaml"
            record = index.get(skin["name"])
            stale_owned = (
                not target.is_file()
                and isinstance(record, dict)
                and bool(record.get("source"))
            )
            if stale_owned:
                status, resolved = "collides", _free_slug(skin["name"], skins_dir, index)
            elif not target.is_file():
                status, resolved = "new", skin["name"]
            else:
                existing_light, existing_dark = _skin_palettes(target)
                existing_typo = _read_skin_file(target).get("typography") or {}
                if (
                    existing_light == skin["light"]
                    and existing_dark == skin["dark"]
                    and existing_typo == skin["typography"]
                ):
                    status, resolved = "identical", skin["name"]
                else:
                    status, resolved = "collides", _free_slug(skin["name"], skins_dir, index)
            entries.append({"name": skin["name"], "status": status, "resolved": resolved})
        # The strict read, exactly as confirm does: a lenient read here previewed every
        # bundled category as "new" and then the real import answered 500.
        try:
            preview_categories = _read_categories_for_update()
        except IndexUnreadableError as exc:
            raise _category_error(exc) from exc
        known_cats = set(BUILTIN_CATEGORY_IDS) | _known_category_ids(preview_categories)
        cat_plan = [
            {
                "id": cat["id"],
                "title": cat["title"],
                "status": "existing" if cat["id"] in known_cats else "new",
            }
            for cat in bundle_cats
        ]
        title_conflicts = _category_title_conflicts(bundle_cats, preview_categories)
        return {
            "ok": True,
            "dryRun": True,
            "pack": pack_slug,
            "skins": entries,
            "categories": cat_plan,
            "category_conflicts": title_conflicts,
        }

    # ---- confirm: one transaction against the index -----------------------
    with _index_lock():
        try:
            index = _read_index_for_update()
        except IndexUnreadableError as exc:
            raise _index_error(exc) from exc

        index_path = _index_path()
        original_index = index_path.read_text(encoding="utf-8") if index_path.is_file() else None

        # One budget check for the whole bundle, counted only over the files the
        # loop will actually create (it skips byte-identical names), made under
        # the same lock that writes them.
        _assert_mint_capacity(
            sum(1 for skin in parsed if not (skins_dir / f"{skin['name']}.yaml").exists())
        )

        created: list[Path] = []
        imported: list[str] = []
        skipped: list[str] = []
        category_changes: list[str] = []
        category_conflicts: list[dict[str, str]] = []
        try:
            # Categories are created first so the skins' records reference an id that
            # already exists. A failure below unwinds this too, in the same rollback.
            _import_bundle_categories(bundle_cats, category_changes, category_conflicts)
            for skin in parsed:
                target = skins_dir / f"{skin['name']}.yaml"
                if target.exists():
                    existing_light, existing_dark = _skin_palettes(target)
                    existing_typo = _read_skin_file(target).get("typography") or {}
                    if (
                        existing_light == skin["light"]
                        and existing_dark == skin["dark"]
                        and existing_typo == skin["typography"]
                    ):
                        skipped.append(skin["name"])  # byte-identical: skip, do not rewrite
                        continue
                    # A different skin already holds this name. Refuse rather than
                    # overwrite: the preview resolved it to a new name, and the
                    # pane must import the renamed bundle.
                    raise HTTPException(
                        409,
                        f"'{skin['name']}' already exists with a different palette; the "
                        f"preview resolves this to a new name — import the renamed bundle",
                    )
                _refuse_stale_index_name(skin["name"], index, skins_dir)

                data: dict[str, Any] = {"name": skin["name"], "description": skin["label"]}
                if skin["light"]:
                    data["colors"] = skin["light"]
                    data["light_colors"] = skin["light"]
                if skin["dark"]:
                    data["dark_colors"] = skin["dark"]
                if skin["typography"]:
                    data["typography"] = skin["typography"]
                _atomic_write_text(target, _dump_skin_yaml(data))
                created.append(target)
                # A pack import writes real skins, so it mints their transports
                # here and now. Relying on the one-shot `_ensure_owned_pairs`
                # repair left every bundle imported after the pane's first
                # list without a gateway pair.
                _mint_owned_pair(
                    skin["name"], skin["light"], skin["dark"], skin["label"], created=created
                )
                index[skin["name"]] = _new_owned_record(
                    index,
                    label=skin["label"],
                    pack=pack_slug or None,
                    ts=datetime.now(timezone.utc).isoformat(timespec="seconds"),
                )
                gateway = _derive_gateway(skin["name"], skins_dir)
                if gateway:
                    index[skin["name"]]["gateway"] = gateway
                imported.append(skin["name"])

            if imported:
                _write_index(index)

            if pack_slug and imported:
                prior: list[str] = []
                record_path = _pack_path(pack_slug)
                if record_path.is_file():
                    try:
                        existing = json.loads(record_path.read_text(encoding="utf-8"))
                        if isinstance(existing, dict) and isinstance(existing.get("members"), list):
                            prior = [str(m) for m in existing["members"]]
                    except (OSError, ValueError):
                        prior = []
                merged = list(dict.fromkeys(prior + imported))
                existing_created = None
                if record_path.is_file():
                    try:
                        parsed_record = json.loads(record_path.read_text(encoding="utf-8"))
                        if isinstance(parsed_record, dict):
                            existing_created = parsed_record.get("created")
                    except (OSError, ValueError):
                        existing_created = None
                _atomic_write_text(
                    record_path,
                    json.dumps(
                        _pack_record(pack_slug, name, req.author, merged, created=existing_created),
                        indent=2,
                        sort_keys=True,
                    )
                    + "\n",
                )
        except HTTPException:
            for path in created:
                _unlink_quietly(path)
            _restore_index(original_index)
            _undo_imported_categories(category_changes)
            raise
        except OSError as exc:
            for path in created:
                _unlink_quietly(path)
            _restore_index(original_index)
            _undo_imported_categories(category_changes)
            raise HTTPException(
                500,
                _safe_error(
                    exc, "the pack import failed part-way; everything it wrote was rolled back"
                ),
            ) from exc

    _invalidate_owned_pairs_cache()
    logger.info(
        "imported pack %s: %d new, %d skipped", pack_slug or name, len(imported), len(skipped)
    )
    return {
        "ok": True,
        "dryRun": False,
        "pack": pack_slug,
        "imported": imported,
        "skipped": skipped,
        "categories": category_changes,
        "category_conflicts": category_conflicts,
    }


def _restore_trashed_members(trashed_members: list[tuple[Path, Path]]) -> list[str]:
    """Put trashed pack members back where they were. Returns the names that
    could not be restored — those are still in the trash, so they are
    recoverable by hand."""
    unrestored: list[str] = []
    for target, trashed in trashed_members:
        try:
            os.replace(trashed, target)
        except OSError as exc:
            logger.warning("chroma restore trashed member failed at %s: %s", target, exc)
            unrestored.append(target.stem)
    return unrestored


@router.delete("/packs/{slug}")
def delete_pack(slug: str, withSkins: bool = False) -> dict[str, Any]:
    """Drop a pack record.

    Default removes the RECORD ONLY — members are untouched. `withSkins=true` also
    deletes the member skins through the trash path (never an unlink), so a
    mistaken click is recoverable."""
    clean = (slug or "").strip().lower()
    if _is_unsafe_name(clean):
        raise HTTPException(400, "pack slug must be a slug (lower-case, hyphens)")

    path = _pack_path(clean)
    if not path.is_file():
        raise HTTPException(404, f"'{clean}' is not a pack Chroma manages")

    try:
        record = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise HTTPException(
            500, _safe_error(exc, f"the pack record {path.name} is unreadable")
        ) from exc
    members = record.get("members") if isinstance(record, dict) else []
    if not isinstance(members, list):
        members = []

    removed: list[str] = []
    if withSkins:
        with _index_lock():
            try:
                index = _read_index_for_update()
            except IndexUnreadableError as exc:
                raise _index_error(exc) from exc
            # (original path, trash path) for every file moved so ANY failure —
            # a locked transport or a failed index write — can undo the whole
            # operation. Without the transports in this journal, a pack delete
            # left each member's `-light`/`-dark` files as fake orphans.
            trashed_members: list[tuple[Path, Path]] = []
            swept: list[tuple[str, dict[str, Any], str]] = []

            def rollback_note() -> str:
                unrestored = _restore_trashed_members(trashed_members)
                return (
                    ""
                    if not unrestored
                    else f"; {len(unrestored)} member(s) could not be put back and are "
                    f"in the trash: {', '.join(unrestored)}"
                )

            try:
                for member in members:
                    member_name = str(member)
                    if _is_unsafe_name(member_name):
                        continue
                    # ONLY skins Chroma owns. `delete_skin` refuses anything without
                    # a provenance record, and this path must not take the pack
                    # record's member list on trust and trash a hand-written skin.
                    record = index.get(member_name)
                    if not isinstance(record, dict):
                        continue
                    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-%f")
                    moved = _trash_skin_group(member_name, stamp, record)
                    trashed_members.extend(moved)
                    swept.append((member_name, record, stamp))
                    index.pop(member_name, None)
                    if any(source.name == f"{member_name}.yaml" for source, _ in moved):
                        removed.append(member_name)
                _write_index(index)
                # One sweep owner for the whole footprint: a trashed member must
                # not remain in another pack, an override record or a transport.
                for member_name, member_record, member_stamp in swept:
                    _sweep_skin_everywhere(member_name, member_record, member_stamp)
            except HTTPException as exc:
                note = rollback_note()
                raise HTTPException(
                    500, f"could not delete the pack's skins: {exc.detail}{note}"
                ) from exc
            except OSError as exc:
                # The members are already in the trash but the index still names
                # them, so the skins would be gone from the CLI while the error
                # blamed the index alone. Put them ALL back before reporting.
                note = rollback_note()
                raise HTTPException(
                    500,
                    _safe_error(
                        exc,
                        "could not update the skin provenance index; fix free space or "
                        f"permissions and retry{note}.",
                    ),
                ) from exc
        _invalidate_owned_pairs_cache()

    try:
        path.unlink()
    except OSError as exc:
        raise HTTPException(
            500, _safe_error(exc, f"could not remove the pack record {path.name}")
        ) from exc

    logger.info("deleted pack %s (withSkins=%s, removed %d)", clean, withSkins, len(removed))
    return {"ok": True, "slug": clean, "removedSkins": removed}

_TRASH_STAMP_RE = re.compile(r"-(\d{8}-\d{6}-\d{6})$")


def _trashed_at(path: Path) -> float:
    """When this file entered the trash, in epoch seconds.

    The trash name carries the moment of trashing (`<name>-YYYYmmdd-HHMMSS-micro`),
    and the mover uses `os.replace`, which preserves the SOURCE mtime. Reading
    `st_mtime` therefore ages a freshly trashed old skin by its whole life and
    purges it immediately. Prefer the stamp in the name; fall back to mtime only
    for entries whose name carries no stamp (a hand-placed file).
    """
    match = _TRASH_STAMP_RE.search(path.stem)
    if match:
        try:
            stamped = datetime.strptime(match.group(1), "%Y%m%d-%H%M%S-%f")
        except ValueError:
            stamped = None
        if stamped is not None:
            return stamped.replace(tzinfo=timezone.utc).timestamp()
    try:
        return path.stat().st_mtime
    except OSError:
        return 0.0


@router.post("/trash/purge")
def purge_trash(retention_days: int = TRASH_RETENTION_DAYS) -> dict[str, Any]:
    # A negative retention makes every file older than the future cutoff, so a
    # typo destroys the WHOLE recoverable trash instead of the old tail. Refuse
    # it at the boundary; zero ("purge everything now") stays legal.
    if retention_days < 0 or retention_days > MAX_TRASH_RETENTION_DAYS:
        raise HTTPException(
            400,
            f"retention_days must be between 0 and {MAX_TRASH_RETENTION_DAYS} "
            f"(100 years); a negative value would purge the whole trash, and a "
            "larger one overflows the date arithmetic",
        )
    trash = _trash_dir()
    cutoff = datetime.now(timezone.utc).timestamp() - retention_days * 86400
    removed = 0
    for path in trash.iterdir():
        if not path.is_file():
            continue
        try:
            if _trashed_at(path) < cutoff:
                path.unlink()
                removed += 1
        except OSError as exc:
            logger.warning("chroma trash purge failed at %s: %s", path, exc)
    return {"ok": True, "removed": removed}


# --- delivery: the pending record and its ack (plan §5) --------------------
#
# The pane fetches this on mount and on `plugin.chroma.skins.changed`, applies
# through handThemeToProvider, then acks. Both routes are thin ON PURPOSE: the
# rule (the store's lock, the atomic write, corruption-is-not-fatal) lives in
# `chroma_skin_files` beside the record itself, and a route only answers "which
# profile, which skins dir". The gallery verb and Revert are P3c.


class PendingAckRequest(BaseModel):
    """One pane's ack. `profile` is the value GET /pending returned; a different
    one names a record this profile's store does not hold (404), never a target."""

    profile: str = ""
    name: str


@router.get("/pending")
def get_pending() -> dict[str, Any]:
    """This profile's newest delivery, acked or not, plus whether the file rotted.

    The record is returned as stored — `acked` included — so a pane that reloads
    after another window took the event does not re-apply a skin it must not.
    """
    profile = _profile_name()
    record, corrupt = _skin_files.pending_state(_skins_dir(), profile)
    return {"ok": True, "profile": profile, "pending": record, "corrupt": corrupt}


@router.post("/pending/ack")
def ack_pending(request: PendingAckRequest) -> dict[str, Any]:
    """Ack one delivery: 200 when there was one to ack, 200 when it was already
    acked (`acked: false` — idempotent, because two windows take one frame), 404
    when nothing matches: no record for this profile, or a record for another name.
    """
    name = request.name.strip()
    if not name:
        raise HTTPException(400, "name is required: the skin this ack is for")
    profile = _profile_name()
    requested = request.profile.strip()
    if requested and requested != profile:
        raise HTTPException(404, f"no pending skin '{name}' for profile '{requested}'")
    skins = _skins_dir()
    record = _skin_files.read_pending(skins, profile)
    if not isinstance(record, dict) or str(record.get("name") or "") != name:
        raise HTTPException(404, f"'{name}' is not awaiting an ack")
    # A pre-read so "nothing matches" (404) stays distinct from "already acked"
    # (200, acked false): `ack_pending` answers False for both, by design. A race
    # between the two reads can only turn a first ack into a second — still 200.
    with _http_refusals():
        acked = _skin_files.ack_pending(skins, profile, name)
    return {"ok": True, "acked": acked}
