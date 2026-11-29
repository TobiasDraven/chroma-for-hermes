"""chroma/chroma_tools.py — the agent's write path: seeds in, a real skin out.

``chroma_theme`` validates, derives both palettes with `chroma.palette`, assembles the
FULL record ``skins-v2/alabaster.yaml`` describes, and writes it through the store's
ordered write. It never raises: a refusal is JSON with a machine code, a sentence a model
can act on, and the field that caused it. The JSON Schema lives with the registration
(``chroma/__init__.py``).

``build_skin`` is pure — seeds in, a record out, no I/O. Delivery lives in
``chroma_delivery``: it records the pending entry, nudges the session that asked
and returns the honest outcome, so ``apply: true`` never claims a repaint on the
strength of a socket (plan §5).

Standard library plus ``chroma.palette`` and the store modules only: the admission probe
imports this module where no FastAPI and no Hermes packages exist.
"""

from __future__ import annotations

import json
import logging
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from . import palette
from .chroma_delivery import deliver
from .chroma_skin_files import (atomic_write_text, dump_skin_yaml, mint_owned_pair,
                                pending_corrupt, read_skin_yaml, refuse_control_characters,
                                write_skin_record)
from .chroma_store import (MAX_SKIN_NAME_CHARS, SIDECAR_DIRNAME, IndexUnreadableError,
                           StoreRefused, index_lock, index_path, read_index_for_update,
                           skins_dir as store_skins_dir, slugify, write_index)

logger = logging.getLogger(__name__)

__all__ = ["build_skin", "chroma_theme", "handle_theme", "deliver"]

# The catalogue's vocabulary, copied as DATA and pinned by tests/test_theme_tool.py.
# Never imported from `plugin_api`: that module needs FastAPI, absent where this runs.
PACKS: tuple[str, ...] = ("core", "earth", "cyberpunk", "zen", "retro", "noir", "studio")
ASSIGNABLE_PACKS: tuple[str, ...] = tuple(pack for pack in PACKS if pack != "core")
BUILTIN_CATEGORY_IDS: tuple[str, ...] = (
    "persimmon", "apricot", "amber", "gold", "lemon", "fern",
    "teal", "cobalt", "indigo", "violet", "rose", "neutral",
)
ENERGY_WORDS: tuple[str, ...] = ("quiet", "balanced", "vivid")

# The pane's fallback stacks (`desktop/plugin.template.js:160-161`), so a skin that
# states no typography still names real fonts instead of inheriting the default's.
_EMOJI = '"Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji", emoji'
FONT_SANS = ('"Segoe WPC", "Segoe UI", -apple-system, BlinkMacSystemFont, '
             '"SF Pro Text", "SF Pro Display", system-ui, sans-serif, ' + _EMOJI)
FONT_MONO = 'Menlo, Monaco, "SF Mono", "Courier Prime", monospace, ' + _EMOJI

ORIGINALS_DIRNAME = "_originals"
_HEX_RE = re.compile(r"^#([0-9a-fA-F]{6})$")
# Floors are measured on rounded hex: 4.49 after a 4.5 walk is arithmetic, not failure.
FLOOR_EPSILON = 0.01


def _refusal(code: str, message: str, field: str | None = None) -> dict[str, Any]:
    """The one refusal shape: never raise, always name the culprit."""
    return {"ok": False, "error": code, "message": message, "field": field}


def _now_z() -> str:
    """ISO-8601 UTC with a `Z`, the form the shipped provenance block records."""
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _energy_word(energy: int) -> str:
    """0-1 quiet, 2-3 balanced, 4-5 vivid — the catalogue's only three words.

    `check-packs.py` refuses a fourth, so six integers cannot map one-to-one. The exact
    integer survives in ``provenance.energy_level`` rather than as an invented scale.
    """
    if energy <= 1:
        return "quiet"
    return "vivid" if energy >= 4 else "balanced"


def _categories(skins: Path) -> list[dict[str, str]]:
    """Every category the store knows, built-ins first.

    Lenient like the index's display read: a corrupt categories file means we suggest from
    the twelve built-ins and write uncategorised, never a crash on the way to a skin the
    user asked for.
    """
    known = [{"id": cid, "title": cid.capitalize()} for cid in BUILTIN_CATEGORY_IDS]
    try:
        parsed = json.loads((skins / SIDECAR_DIRNAME / "categories.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return known
    entries = parsed.get("categories") if isinstance(parsed, dict) else None
    for entry in entries if isinstance(entries, list) else []:
        cid = str(entry.get("id") or "").strip() if isinstance(entry, dict) else ""
        if cid and not any(c["id"] == cid for c in known):
            known.append({"id": cid, "title": str(entry.get("title") or cid).strip() or cid})
    return known


def _words(text: str) -> set[str]:
    return {token for token in re.split(r"[^a-z0-9]+", text.lower()) if token}


def _suggest_category(value: str, categories: list[dict[str, str]]) -> dict[str, Any]:
    """Closest existing shelves by token overlap, plus ONE proposal (never written).

    Entries are `{id, title}` because the id is the value the caller must send back; a bare
    title it cannot resolve is a dead end for a model. Creating a shelf is the user's call
    (§8.4), so this only ever suggests.
    """
    wanted = _words(value)
    ranked = sorted(categories, key=lambda c: -len(wanted & (_words(c["title"]) | _words(c["id"]))))
    title = value.strip() or "New category"
    return {"closest": [dict(category) for category in ranked[:3]],
            "proposed": {"title": title, "id": slugify(title) or slugify(value)}}


def _provenance(pack: str, energy: int, base: str) -> dict[str, object]:
    """The provenance block, in the shipped file's snake_case key style.

    Strings and integers only: `dump_skin_yaml` writes scalars and one level of
    map, and it keeps an int an int, so `energy_level` stays the number the
    caller asked for. A null or a list has no scalar form and is refused upstream.
    """
    block = {"source": "agent", "tool": "chroma_theme", "created": _now_z(),
             "pack": pack, "energy_level": energy}
    if base:
        block["base"] = base
    return block


def build_skin(*, label: str, background: str, accent: str, secondary: str | None = None,
               foreground: str | None = None, description: str = "", category: str = "",
               pack: str = "studio", energy: int = 2) -> dict[str, Any]:
    """Assemble the FULL skin record from seeds — pure, no I/O.

    Key order is `skins-v2/alabaster.yaml`'s: the file is diffed and hand-edited, and a
    re-ordered rewrite turns every later save into a whole-file diff.
    """
    seeds: dict[str, str] = {"background": background, "accent": accent}
    if secondary is not None:
        seeds["secondary"] = secondary
    if foreground is not None:
        seeds["foreground"] = foreground

    pair = palette.derive_pair(seeds)
    clean = label.strip()
    return {
        "schema_version": 2,
        "design_spec": "v2",
        "name": slugify(clean),
        "label": clean,
        "description": (description or "").strip() or clean,
        "category": category,
        "pack": pack,
        "source": "agent",
        "light_colors": pair["light"],
        "dark_colors": pair["dark"],
        "provenance": _provenance(pack, energy, ""),
        "energy": _energy_word(energy),
        "typography": {"fontSans": FONT_SANS, "fontMono": FONT_MONO},
    }


def _floor_failure(pair: dict[str, dict[str, str]]) -> tuple[str, str] | None:
    """The first token whose WCAG floor does not hold, or None.

    `derive` walks lightness to hold these, so a failure means the seeds are outside what
    the engine can settle and the file would ship unreadable.
    """
    checks = (("ui_text", "background", 7.0), ("banner_dim", "background", 4.5),
              ("ui_accent", "background", 3.0), ("ui_accent", "status_bar_bg", 4.5))
    for mode in ("light", "dark"):
        colors = pair.get(mode) or {}
        for token, on, floor in checks:
            try:
                ratio = palette.contrast_ratio(colors[token], colors[on])
            except (KeyError, ValueError):
                return token, f"{mode} palette has no usable {token!r} on {on!r}"
            if ratio < floor - FLOOR_EPSILON:
                return token, f"{mode}: {token} on {on} is {ratio:.2f}:1, under {floor:.1f}:1"
    return None


def _find_skin(skins: Path, base: str) -> tuple[Path, str] | None:
    """The file `base` names, or None.

    A label slugifies to the name its file already has (the writer mints one from the
    other), so slug-then-literal covers both spellings a caller uses. A `-light`/`-dark`
    stem is a transport, never a skin to edit.
    """
    slug = slugify(base)
    if slug.endswith(("-light", "-dark")):
        return None
    for candidate in (slug, base.strip()):
        path = skins / f"{candidate}.yaml"
        if candidate and path.is_file():
            return path, candidate
    return None


def _write_in_place(
    skins: Path, name: str, path: Path, record: dict[str, Any], *, label: str, category: str
) -> dict[str, Any]:
    """Rewrite an existing skin, snapshotting the original exactly once.

    The snapshot is taken BEFORE the file moves and only when there is none: three edits
    then a revert must return the FIRST state. It is the original BYTES, not a re-dump —
    a revert that re-serialised would come back in a different key order.
    """
    snapshot = skins / SIDECAR_DIRNAME / ORIGINALS_DIRNAME / f"{name}.yaml"
    with index_lock(skins):
        try:
            index = read_index_for_update(skins)
        except IndexUnreadableError as exc:
            raise StoreRefused(
                500,
                "the skin index is unreadable, so this edit's provenance could not be "
                "recorded; nothing was written. Repair or remove the index file, then retry",
            ) from exc

        index_file = index_path(skins)
        prior_index = index_file.read_bytes() if index_file.is_file() else None
        prior_text = path.read_text(encoding="utf-8")
        if not snapshot.is_file():
            snapshot.parent.mkdir(parents=True, exist_ok=True)
            atomic_write_text(snapshot, prior_text)

        skin = dict(record)
        skin["name"] = name
        atomic_write_text(path, dump_skin_yaml(skin))

        prior_entry = index.get(name)
        entry: dict[str, Any] = dict(prior_entry) if isinstance(prior_entry, dict) else {}
        entry.update({"source": str(skin.get("source") or entry.get("source") or "chroma"),
                      "label": label, "category": category,
                      "importedAt": entry.get("importedAt") or _now_z(),
                      "pack": str(skin.get("pack") or entry.get("pack") or "")})
        index[name] = entry
        try:
            write_index(skins, index)
        except OSError:
            atomic_write_text(path, prior_text)
            raise

        created: list[Path] = []
        try:
            mint_owned_pair(skins, name, skin.get("light_colors") or {},
                            skin.get("dark_colors") or {}, label, created=created)
        except BaseException:
            for written in reversed(created):
                try:
                    written.unlink()
                except OSError:
                    pass
            if prior_index is None:
                index_file.unlink(missing_ok=True)
            else:
                atomic_write_text(index_file, prior_index.decode("utf-8"))
            atomic_write_text(path, prior_text)
            raise

    return entry


def _layer(path: Path, name: str, seeds: dict[str, str], label: str, description: str,
           category: str, pack: str, energy: int) -> dict[str, Any]:
    """New seeds OVER the base's record: palettes derived, metadata inherited.

    What the seeds do not speak to — fonts, pack, shelf, energy — stays the base's own, so
    an in-place edit restyles a skin instead of replacing what the user chose.
    """
    base_record = read_skin_yaml(path.read_text(encoding="utf-8"))
    base_label = str(base_record.get("label") or name).strip() or name
    # The slug stays the base's. The LABEL only moves when the caller named the skin
    # something else, which is an explicit relabel rather than a side effect.
    use_label = label if label.lower() != base_label.lower() else base_label
    fonts = base_record.get("typography")
    inherited_pack = str(base_record.get("pack") or "")
    inherited_energy = str(base_record.get("energy") or "")
    record = build_skin(
        label=use_label,
        background=seeds["background"],
        accent=seeds["accent"],
        secondary=seeds.get("secondary"),
        foreground=seeds.get("foreground"),
        description=description or str(base_record.get("description") or ""),
        category=category or str(base_record.get("category") or ""),
        pack=inherited_pack if inherited_pack in ASSIGNABLE_PACKS else pack,
        energy=ENERGY_WORDS.index(inherited_energy) * 2 if inherited_energy in ENERGY_WORDS else energy,
    )
    if isinstance(fonts, dict) and fonts:
        record["typography"] = {str(k): str(v) for k, v in fonts.items()}
    # New provenance: a full both-mode palette derived HERE is not the base file's
    # origin, so its `light_file`/`derived` block would describe a file that no longer
    # exists in that form.
    record["provenance"] = _provenance(record["pack"], energy, base_label)
    return record


def _validated(params: dict[str, Any]) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    """(arguments, refusal) — every refusal names the field that caused it."""
    label = params.get("name")
    if not isinstance(label, str) or not label.strip():
        return None, _refusal("invalid_name", "name is required: the label the user will see", "name")
    label = label.strip()
    try:
        refuse_control_characters(label, "name")
    except StoreRefused as exc:
        return None, _refusal("invalid_name", exc.detail, "name")
    if not slugify(label):
        return None, _refusal(
            "invalid_name", f"'{label}' does not reduce to a usable file name; use letters or digits", "name"
        )
    if len(slugify(label)) > MAX_SKIN_NAME_CHARS:
        return None, _refusal("invalid_name", f"the slug exceeds {MAX_SKIN_NAME_CHARS} characters", "name")

    description = params.get("description") or ""
    if not isinstance(description, str):
        return None, _refusal("invalid_name", "description must be a string", "description")
    try:
        refuse_control_characters(description, "description")
    except StoreRefused as exc:
        return None, _refusal("invalid_name", exc.detail, "description")

    seeds: dict[str, str] = {}
    for key in ("background", "accent", "secondary", "foreground"):
        value = params.get(key)
        if value is None or value == "":
            if key in ("background", "accent"):
                return None, _refusal("invalid_hex", f"{key} is required: a seed as '#rrggbb'", key)
            continue
        if not isinstance(value, str) or not _HEX_RE.match(value.strip()):
            return None, _refusal("invalid_hex", f"{key} must be '#rrggbb', got {value!r}", key)
        seeds[key] = value.strip()

    mode = params.get("mode") or "both"
    if mode not in ("dark", "light", "both"):
        return None, _refusal("invalid_argument", f"mode must be dark, light or both, got {mode!r}", "mode")
    pack = params.get("pack") or "studio"
    if not isinstance(pack, str) or pack not in ASSIGNABLE_PACKS:
        return None, _refusal(
            "invalid_argument",
            f"pack must be one of {', '.join(ASSIGNABLE_PACKS)}; 'core' is the built-in catalogue "
            f"and cannot be assigned (got {pack!r})",
            "pack",
        )
    energy = params.get("energy", 2)
    if isinstance(energy, bool) or not isinstance(energy, int) or not 0 <= energy <= 5:
        return None, _refusal("invalid_argument", f"energy must be an integer 0-5, got {energy!r}", "energy")
    for flag, default in (("in_place", False), ("apply", True)):
        if not isinstance(params.get(flag, default), bool):
            return None, _refusal("invalid_argument", f"{flag} must be true or false", flag)

    base = params.get("base")
    if base is not None and not isinstance(base, str):
        return None, _refusal("invalid_argument", "base must be a skin label or slug", "base")
    in_place = params.get("in_place", False)
    if in_place and not (base or "").strip():
        return None, _refusal(
            "in_place_without_base", "in_place edits an existing skin and needs 'base' to name it", "in_place"
        )

    return {
        "label": label, "description": description, "seeds": seeds, "pack": pack,
        "energy": energy, "in_place": in_place, "apply": params.get("apply", True),
        "base": (base or "").strip(), "category": str(params.get("category") or "").strip(),
    }, None


def _run(params: dict[str, Any], *, session_id: str = "") -> dict[str, Any]:
    """Validate, build, write, answer. One skin per call."""
    args, refusal = _validated(params)
    if refusal is not None:
        return refusal

    skins = store_skins_dir()
    if not skins.is_dir() or not os.access(skins, os.R_OK):
        return _refusal("store_unavailable",
                        f"the skins directory {skins} is missing or unreadable; nothing was written", None)

    requested = args["category"]
    categories = _categories(skins)
    probe = requested.strip().lower()
    category = next((c["id"] for c in categories
                     if probe and probe in (c["id"].lower(), c["title"].lower())), "")
    suggestion = _suggest_category(requested, categories) if requested and not category else None

    try:
        if args["in_place"]:
            found = _find_skin(skins, args["base"])
            if found is None:
                return _refusal("unknown_base",
                                f"{args['base']!r} is not a skin in {skins}; nothing was edited", "base")
            path, name = found
            record = _layer(path, name, args["seeds"], args["label"], args["description"],
                            category, args["pack"], args["energy"])
        else:
            record = build_skin(
                label=args["label"], background=args["seeds"]["background"],
                accent=args["seeds"]["accent"], secondary=args["seeds"].get("secondary"),
                foreground=args["seeds"].get("foreground"), description=args["description"],
                category=category, pack=args["pack"], energy=args["energy"],
            )

        failed = _floor_failure({"light": record["light_colors"], "dark": record["dark_colors"]})
        if failed is not None:
            return _refusal("palette_floor_unreachable",
                            f"the engine cannot hold a WCAG floor for these seeds: {failed[1]}",
                            failed[0])

        if args["in_place"]:
            entry = _write_in_place(skins, name, path, record,
                                    label=record["label"], category=record["category"])
            granted = name
        else:
            granted, entry = write_skin_record(skins, record, label=args["label"], category=category)
    except StoreRefused as exc:
        if exc.status == 400:
            return _refusal("invalid_name", exc.detail, "name")
        return _refusal("store_unavailable", exc.detail, None)
    except OSError as exc:
        return _refusal("store_unavailable",
                        f"the skin store could not be written: {exc}; nothing was left half-written", None)

    # Read the bookkeeping BEFORE delivery repairs it: the caller must be told the
    # sidecar it found was corrupt, not shown the good file this call just wrote.
    corrupt = pending_corrupt(skins) if args["apply"] else False
    delivery = deliver(granted, session_id=session_id) if args["apply"] else "skipped"
    return {
        "ok": True,
        "name": granted,
        "label": str(record.get("label") or args["label"]),
        "path": str((skins / f"{granted}.yaml").resolve()),
        # `applied` is the pane's ack, and nothing here waits for one: an emit the
        # host accepted is a frame a viewer took, not a repaint anyone saw (§5).
        "applied": False,
        "delivery": delivery,
        "pending": delivery != "skipped",
        "pending_corrupt": corrupt,
        "pack": str(record.get("pack") or args["pack"]),
        "category": str(entry.get("category") or ""),
        "transport": [f"{granted}-light", f"{granted}-dark"],
        "corrections": [{**entry, "mode": mode} for mode in ("light", "dark")
                        for entry in palette.derive_report(args["seeds"], mode)],
        "category_suggestion": suggestion,
    }


def chroma_theme(args: dict[str, Any] | None = None, *,
                 session_id: str | None = None, **kwargs: Any) -> dict[str, Any]:
    """The tool: seeds in, a written skin and its contract JSON out.

    Hermes dispatches ``handler(args, **context)`` (``tools/registry.py:1099``) while the
    tool's fields are keyword arguments (plan §4), so both shapes are merged; the host's
    ``session_id``/``conversation_id`` arrive in ``kwargs`` and it is ``session_id`` that
    the delivery emit targets — there is no ``ctx.session_id`` to read
    (``model_tools.py:853-854``). ``session_id`` is declared so a caller can pass it
    without the name being swallowed by the merge, and a registered handler that drops
    it would deliver nothing. NEVER raises: an unexpected exception is `internal_error`
    carrying its class, because a raise here is a dead turn for the user.
    """
    params: dict[str, Any] = dict(args or {})
    for key, value in kwargs.items():
        params.setdefault(key, value)
    try:
        return _run(params, session_id=session_id if isinstance(session_id, str) else "")
    except StoreRefused as exc:
        return _refusal("store_unavailable", exc.detail, None)
    except OSError as exc:
        return _refusal("store_unavailable", f"the skin store could not be written: {exc}", None)
    except Exception as exc:  # noqa: BLE001 - the handler contract: JSON, never a raise
        logger.exception("chroma_theme failed")
        return _refusal("internal_error", f"{type(exc).__name__}: {exc}", None)


def handle_theme(args: dict[str, Any] | None = None, **kwargs: Any) -> str:
    """The registration adapter: the contract dict, serialised as the host wants.

    Hermes requires a STRING result — ``registry._normalize_handler_result`` turns any other
    type into a `tool_result_contract` error before the model sees it
    (``tools/registry.py:1059-1074``), so a dict-returning handler would be a dead tool.
    """
    try:
        return json.dumps(chroma_theme(args, **kwargs), ensure_ascii=False)
    except Exception as exc:  # noqa: BLE001 - a serialiser failure is still a refusal
        return json.dumps(_refusal("internal_error", f"{type(exc).__name__}: {exc}", None))
