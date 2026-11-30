"""P3: `chroma_gallery` — browse, apply and revert the skins already in the store.

One test per promise, no network and no real Hermes home: every test pins the skins
directory with ``tmp_path`` + ``HERMES_HOME`` and calls the real tool. The store is
written by the real writers (``chroma_theme``, ``write_index``), never by a mock.

* ``list`` reads the index, skips an unreadable file, filters, sorts and clamps;
* ``categories`` keeps the built-ins first and counts what the store holds;
* ``apply`` resolves a label, delivers through the real seam and leaves a pending
  record that the store's own reader can see;
* ``revert`` restores the first-edit snapshot's bytes and keeps the snapshot;
* ``delete`` is refused by design and writes nothing;
* every refusal carries a stable code, and the registered handler returns JSON for
  success and failure alike — it never raises.

Run with: unset PYTHONPATH && python -m pytest tests/test_gallery.py -q
"""

from __future__ import annotations

import inspect
import json
import shutil
from pathlib import Path

import chroma
from chroma import chroma_store, chroma_tools
from chroma.chroma_gallery import GALLERY_SCHEMA, GALLERY_TOOL_NAME, chroma_gallery
from chroma.chroma_pending import read_pending
from chroma.chroma_skin_files import atomic_write_text, dump_skin_yaml, read_skin_yaml
from chroma.chroma_store import write_index
from chroma.chroma_tools import chroma_theme

ROOT = Path(__file__).resolve().parents[1]
SHIPPED = ROOT / "skins-v2" / "alabaster.yaml"


class FakeContext:
    """A ctx that records HOW it was called — positionals included."""

    def __init__(self) -> None:
        self.tools: list[tuple[tuple, dict]] = []
        self.skills: list[tuple[tuple, dict]] = []

    def register_tool(self, *args, **kwargs):
        self.tools.append((args, kwargs))

    def register_skill(self, *args, **kwargs):
        self.skills.append((args, kwargs))


def _home(tmp_path: Path, monkeypatch) -> Path:
    """A Hermes home with a skins directory, resolvable by the store."""
    home = tmp_path / "home"
    (home / "skins").mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.delenv("HERMES_PROFILE_NAME", raising=False)
    monkeypatch.delenv("HERMES_PROFILE", raising=False)
    return home


def _decode(raw: str, what: str) -> dict:
    try:
        return json.loads(raw)
    except ValueError as exc:
        raise AssertionError(f"{what} is not JSON: {raw[:400]!r}") from exc


def _create(*, name: str, pack: str = "studio", category: str = "", **extra) -> dict:
    args = {
        "name": name,
        "background": "#f2f6fa",
        "accent": "#3a6ea5",
        "pack": pack,
        "category": category,
        "apply": False,
        **extra,
    }
    result = chroma_theme(args)
    assert result["ok"] is True, result
    return result


def _three() -> None:
    """Three real skins: two on cobalt, one on teal, three different packs."""
    _create(name="Zeta", pack="zen", category="Teal")
    _create(name="alpha", pack="earth", category="Cobalt")
    _create(name="Mid", pack="studio", category="Cobalt")


# --- list -------------------------------------------------------------------

def test_list_returns_sorted_skins_with_modes_and_no_edit_flag(tmp_path, monkeypatch):
    _home(tmp_path, monkeypatch)
    _three()

    result = chroma_gallery("list")

    assert result["ok"] is True and result["action"] == "list"
    assert result["count"] == 3 and result["total"] == 3
    assert [row["name"] for row in result["skins"]] == ["alpha", "mid", "zeta"]
    assert [row["label"] for row in result["skins"]] == ["alpha", "Mid", "Zeta"]
    for row in result["skins"]:
        assert set(row) == {"name", "label", "category", "pack", "modes", "edited", "author"}
        assert row["modes"] == ["dark", "light"]
        assert row["edited"] is False, "nothing was edited through the tool yet"
        assert row["author"] == "agent"
    # The whole answer is JSON: no Path, no tuple, no set.
    assert _decode(json.dumps(result), "the list result") == result


def test_list_filters_by_pack_and_by_category(tmp_path, monkeypatch):
    _home(tmp_path, monkeypatch)
    _three()

    by_pack = chroma_gallery("list", pack="earth")
    assert by_pack["count"] == 1 and by_pack["total"] == 1
    assert [row["name"] for row in by_pack["skins"]] == ["alpha"]

    by_category = chroma_gallery("list", category="cobalt")
    assert by_category["count"] == 2 and by_category["total"] == 2
    assert [row["name"] for row in by_category["skins"]] == ["alpha", "mid"]

    empty = chroma_gallery("list", pack="noir")
    assert empty["ok"] is True
    assert empty["count"] == 0 and empty["total"] == 0 and empty["skins"] == []


def test_list_limit_clamps_to_one_and_two_hundred(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)
    skins = home / "skins"
    index: dict[str, dict] = {}
    for i in range(205):
        name = f"bulk-{i:03d}"
        record = {"name": name, "label": f"Bulk {i:03d}", "category": "neutral", "pack": "studio"}
        atomic_write_text(skins / f"{name}.yaml", dump_skin_yaml(record))
        index[name] = {"label": record["label"], "category": "neutral", "pack": "studio"}
    write_index(skins, index)

    low = chroma_gallery("list", limit=0)
    assert low["count"] == 1 and low["total"] == 205, "limit 0 must clamp to 1"

    high = chroma_gallery("list", limit=500)
    assert high["count"] == 200 and high["total"] == 205, "limit 500 must clamp to 200"


def test_list_skips_an_unreadable_skin_file_without_raising(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)
    _three()
    (home / "skins" / "mid.yaml").write_bytes(b"\xff\xfe\x00 not utf-8")

    result = chroma_gallery("list")

    assert result["ok"] is True
    assert result["count"] == 2 and result["total"] == 2
    assert [row["name"] for row in result["skins"]] == ["alpha", "zeta"]


# --- categories -------------------------------------------------------------

def test_categories_keeps_builtins_first_and_counts_the_store(tmp_path, monkeypatch):
    _home(tmp_path, monkeypatch)
    _three()

    result = chroma_gallery("categories")

    assert result["ok"] is True and result["action"] == "categories"
    categories = result["categories"]
    assert [entry["id"] for entry in categories[:12]] == list(chroma_tools.BUILTIN_CATEGORY_IDS)
    counts = {entry["id"]: entry["count"] for entry in categories}
    assert counts["cobalt"] == 2
    assert counts["teal"] == 1
    assert counts["rose"] == 0
    assert all(set(entry) == {"id", "title", "count"} for entry in categories)


# --- apply ------------------------------------------------------------------

def test_apply_delivers_the_skin_and_records_a_pending_entry(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)
    _create(name="Alpine Morning")
    skins = home / "skins"
    assert read_pending(skins, "default") is None, "a saved-but-not-applied skin is not pending"

    result = chroma_gallery("apply", name="Alpine Morning")

    assert result["ok"] is True and result["action"] == "apply"
    assert result["name"] == "alpine-morning"
    assert result["label"] == "Alpine Morning"
    assert isinstance(result["delivery"], str) and result["delivery"]
    pending = read_pending(skins, "default")
    assert pending is not None, "apply must leave a delivery the pane can take"
    assert pending["name"] == "alpine-morning" and pending["acked"] is False


def test_apply_on_an_unknown_name_refuses_not_found(tmp_path, monkeypatch):
    _home(tmp_path, monkeypatch)

    result = chroma_gallery("apply", name="no-such-skin")

    assert result["ok"] is False
    assert result["action"] == "apply"
    assert result["code"] == "not_found"
    assert isinstance(result["error"], str) and result["error"]


# --- revert -----------------------------------------------------------------

def test_revert_restores_the_original_bytes_and_keeps_the_snapshot(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)
    skins = home / "skins"
    shutil.copyfile(SHIPPED, skins / "alabaster.yaml")
    original = (skins / "alabaster.yaml").read_bytes()
    originals = skins / chroma_store.SIDECAR_DIRNAME / chroma_tools.ORIGINALS_DIRNAME

    _create(name="Alabaster", background="#fff8f0", accent="#b5651d",
            in_place=True, base="alabaster")
    assert (skins / "alabaster.yaml").read_bytes() != original, "the edit did not land"
    snapshot = originals / "alabaster.yaml"
    assert snapshot.read_bytes() == original

    result = chroma_gallery("revert", name="alabaster")

    assert result["ok"] is True and result["action"] == "revert"
    assert result["name"] == "alabaster" and result["restored"] is True
    assert result["delivery"] in {"emitted", "pending", "no_session"}, result["delivery"]
    assert (skins / "alabaster.yaml").read_bytes() == original, "revert is not the original bytes"
    assert snapshot.is_file(), "revert must keep the snapshot"

    again = chroma_gallery("revert", name="alabaster")
    assert again["ok"] is True and (skins / "alabaster.yaml").read_bytes() == original


def test_revert_points_the_index_back_at_the_original_identity(tmp_path, monkeypatch):
    """A revert that leaves the index describing the edit is not a revert (plan §7)."""
    home = _home(tmp_path, monkeypatch)
    skins = home / "skins"
    _create(name="Alpha Quarry", background="#fff8f0", accent="#b5651d")
    _create(name="Alpha Quarry", background="#101010", accent="#6b8e23",
            in_place=True, base="alpha-quarry")
    originals = skins / chroma_store.SIDECAR_DIRNAME / chroma_tools.ORIGINALS_DIRNAME
    original_label = read_skin_yaml(
        (originals / "alpha-quarry.yaml").read_text(encoding="utf-8")
    )["label"]

    # The drift a rename leaves behind: the file AND the index both say the new name.
    path = skins / "alpha-quarry.yaml"
    edited = read_skin_yaml(path.read_text(encoding="utf-8"))
    edited["label"] = "Alpha Renamed"
    path.write_text(dump_skin_yaml(edited), encoding="utf-8")
    with chroma_store.index_lock(skins):
        index = chroma_store.read_index_for_update(skins)
        index["alpha-quarry"]["label"] = "Alpha Renamed"
        write_index(skins, index)

    assert chroma_gallery("revert", name="alpha-quarry")["ok"] is True

    assert chroma_store.read_index(skins)["alpha-quarry"]["label"] == original_label, "index kept the edit"
    assert read_skin_yaml(path.read_text(encoding="utf-8"))["label"] == original_label


def test_revert_without_a_snapshot_refuses_no_snapshot(tmp_path, monkeypatch):
    _home(tmp_path, monkeypatch)
    _create(name="Alpine Morning")

    result = chroma_gallery("revert", name="alpine-morning")

    assert result["ok"] is False
    assert result["action"] == "revert"
    assert result["code"] == "no_snapshot"
    assert result["error"] == (
        "no snapshot for alpine-morning: only edits made through the chroma_theme tool write one"
    )


# --- delete -----------------------------------------------------------------

def test_delete_is_refused_by_design_and_leaves_the_file(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)
    _create(name="Alpine Morning")
    path = home / "skins" / "alpine-morning.yaml"
    assert path.is_file()

    result = chroma_gallery("delete", name="alpine-morning")

    assert result == {
        "ok": False,
        "action": "delete",
        "code": "delete_not_available",
        "error": "deletion stays in the picker: the active-skin guard and the transport sweep live there",
        "hint": "open the Chroma pane to delete a skin",
    }
    assert path.is_file(), "delete is refused, so the skin must still be on disk"


# --- refusals and the handler contract --------------------------------------

def test_an_unknown_action_refuses_bad_action(tmp_path, monkeypatch):
    _home(tmp_path, monkeypatch)

    result = chroma_gallery("explode")

    assert result["ok"] is False
    assert result["action"] == "explode"
    assert result["code"] == "bad_action"
    assert isinstance(result["error"], str) and result["error"]


def test_the_handler_returns_store_error_json_when_the_store_is_unreadable(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    (home / "skins").write_text("a file where the skins directory should be", encoding="utf-8")
    monkeypatch.setenv("HERMES_HOME", str(home))

    raw = chroma._gallery({"action": "list"})

    assert isinstance(raw, str), "the registry rejects a dict result"
    payload = _decode(raw, "the gallery handler")
    assert payload["ok"] is False
    assert payload["action"] == "list"
    assert payload["code"] == "store_error"
    assert isinstance(payload["error"], str) and payload["error"]


# --- registration -----------------------------------------------------------

def test_register_adds_the_gallery_with_keyword_arguments_only():
    ctx = FakeContext()

    chroma.register(ctx)

    names = {kwargs["name"] for _args, kwargs in ctx.tools}
    assert names == {"chroma_theme", GALLERY_TOOL_NAME}
    for args, kwargs in ctx.tools:
        assert args == (), f"{kwargs.get('name')}: register_tool took positionals {args!r}"

    gallery = next(kwargs for _args, kwargs in ctx.tools if kwargs["name"] == GALLERY_TOOL_NAME)
    assert gallery["toolset"] == "chroma"
    assert gallery["schema"] is GALLERY_SCHEMA
    assert callable(gallery["handler"])
    assert gallery["description"] == "List, search, apply or revert an existing Chroma skin."
    assert gallery["emoji"] == "🎨"
    assert gallery["schema"]["name"] == GALLERY_TOOL_NAME
    assert gallery["schema"]["parameters"]["required"] == ["action"]
    assert "session_id" not in gallery["schema"]["parameters"]["properties"]

    signature = inspect.signature(chroma_gallery)
    assert signature.parameters["session_id"].kind is inspect.Parameter.KEYWORD_ONLY
