"""P3a: `chroma_theme` — the tool that writes a real skin.

One test per promise, no network and no real Hermes home: every test pins the skins
directory with ``tmp_path`` + ``HERMES_HOME`` and calls the real handler.

* the tool registers with KEYWORDS and its schema is a closed, self-contained JSON Schema;
* the happy path lands the file, the index record and BOTH transports, with all 43
  editable keys authored in each palette and the file's `name` equal to its stem;
* one test per refusal code, each asserting the code AND the field that caused it;
* `apply: false` writes and reports not-applied;
* `apply: true` with no session id records the pending delivery and reports
  `"pending"` (the emit and the ack themselves are `tests/test_delivery.py`);
* `in_place` snapshots the original once, never overwrites it, and the snapshot reads
  back as the original skin — which is what makes `revert` possible;
* a category that matches nothing is written uncategorised with a real suggestion;
* the record's own provenance says the agent wrote it;
* the copied vocabulary (packs, category ids) still equals the sources it mirrors.

Run with: unset PYTHONPATH && python -m pytest tests/test_theme_tool.py -q
"""

from __future__ import annotations

import importlib.util
import json
import re
import shutil
import sys
from pathlib import Path

import pytest

import chroma
from chroma import chroma_store, chroma_tools, palette
from chroma.chroma_skin_files import read_skin_yaml
from chroma.chroma_tools import chroma_theme

ROOT = Path(__file__).resolve().parents[1]
SHIPPED = ROOT / "skins-v2" / "alabaster.yaml"

SEEDS = {
    "background": "#f2f6fa",
    "accent": "#3a6ea5",
    "secondary": "#7fa7c9",
    "foreground": "#101820",
}
LABEL = "Alpine Morning"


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
    """A Hermes home with a skins directory, resolvable by the store.

    The profile pins are cleared so the pending record's key is this temp home's
    own ("default"), whatever launcher started the test run.
    """
    home = tmp_path / "home"
    (home / "skins").mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.delenv("HERMES_PROFILE_NAME", raising=False)
    monkeypatch.delenv("HERMES_PROFILE", raising=False)
    return home


def _call(**overrides):
    args = {"name": LABEL, **SEEDS, **overrides}
    return chroma_theme(args)


def _decode(raw: str, what: str):
    """Parse a JSON body this test produced; when it is not JSON, show the body."""
    try:
        return json.loads(raw)
    except ValueError as exc:
        raise AssertionError(f"{what} is not JSON: {raw[:400]!r}") from exc


def _skin(home: Path, name: str) -> dict:
    return read_skin_yaml((home / "skins" / f"{name}.yaml").read_text(encoding="utf-8"))


def _index(home: Path) -> dict:
    raw = (home / "skins" / chroma_store.SIDECAR_DIRNAME / chroma_store.INDEX_FILENAME)
    return _decode(raw.read_text(encoding="utf-8"), str(raw))


# --- registration ----------------------------------------------------------

def _assert_closed_schema(schema: dict, required: set[str]) -> None:
    """Every tool the plugin registers declares itself closed and self-describing.

    One rule, applied to each tool: a model must be able to call it from the schema
    alone — no second document, no untyped field, no optional field whose omission
    is unexplained.
    """
    assert schema["type"] == "object"
    assert schema["additionalProperties"] is False
    assert set(schema["required"]) == required
    assert set(schema["required"]) <= set(schema["properties"])
    assert "$ref" not in json.dumps(schema), "a $ref would need a second document"
    for field, spec in schema["properties"].items():
        assert "type" in spec, f"{field} declares no type"
        assert spec.get("description"), f"{field} declares no description"
        if field not in schema["required"]:
            # An optional field must say what happens when it is omitted: either a
            # declared default, or a described derivation (a seed absent is derived).
            assert "default" in spec or "Default" in spec["description"], (
                f"optional field {field} does not say what omitting it does"
            )


def test_the_tool_registers_with_keywords_and_a_closed_schema():
    ctx = FakeContext()
    chroma.register(ctx)

    names = {kwargs["name"] for _args, kwargs in ctx.tools}
    assert names == {"chroma_gallery", "chroma_ping", "chroma_theme"}, f"unexpected tool set: {sorted(names)}"
    for args, kwargs in ctx.tools:
        assert args == (), f"{kwargs.get('name')}: register_tool took positional arguments {args!r}"
        assert kwargs["toolset"] == "chroma", kwargs.get("name")
        assert callable(kwargs["handler"]), kwargs.get("name")

    theme = next(kwargs for _args, kwargs in ctx.tools if kwargs["name"] == "chroma_theme")
    schema = theme["schema"]
    _assert_closed_schema(schema, {"name", "background", "accent"})
    assert schema["properties"]["pack"]["enum"] == list(chroma_tools.ASSIGNABLE_PACKS)
    assert schema["properties"]["energy"]["minimum"] == 0
    assert schema["properties"]["energy"]["maximum"] == 5

    gallery = next(kwargs for _args, kwargs in ctx.tools if kwargs["name"] == "chroma_gallery")
    _assert_closed_schema(gallery["schema"], {"action"})
    assert gallery["schema"]["properties"]["action"]["enum"] == [
        "list", "categories", "apply", "revert", "delete",
    ]
    assert "session_id" not in gallery["schema"]["properties"], "the host supplies it, not the model"


# --- the happy path --------------------------------------------------------

def test_the_happy_path_writes_the_file_record_and_both_transports(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)

    result = _call(category="Cobalt", pack="earth", energy=4)

    assert result["ok"] is True, result
    assert result["name"] == "alpine-morning"
    assert result["label"] == LABEL
    assert result["category"] == "cobalt"
    assert result["pack"] == "earth"
    assert result["transport"] == ["alpine-morning-light", "alpine-morning-dark"]
    assert Path(result["path"]) == (home / "skins" / "alpine-morning.yaml").resolve()
    assert isinstance(result["corrections"], list)
    # The whole returned contract is JSON: no Path, no tuple, no set.
    assert _decode(json.dumps(result), "the result") == result

    skin = _skin(home, "alpine-morning")
    assert skin["name"] == "alpine-morning"          # the file's name IS its stem
    assert skin["label"] == LABEL
    assert skin["pack"] == "earth"
    assert skin["energy"] == "vivid"                  # 4 on the 0-5 scale
    assert skin["provenance"]["energy_level"] == 4    # the integer, kept verbatim
    assert skin["typography"]["fontSans"] and skin["typography"]["fontMono"]

    # 43 tokens per palette, in EDITABLE_KEYS order — an omitted role would show the
    # DEFAULT skin's colour through this one (skin_engine.py:396).
    for mode in ("light", "dark"):
        colors = skin[f"{mode}_colors"]
        assert tuple(colors) == palette.EDITABLE_KEYS, f"{mode} palette is not the full set"
        assert all(re.fullmatch(r"#[0-9a-f]{6}", value) for value in colors.values())

    # Both transports, each carrying ITS OWN palette (`colors`, which the Desktop reads).
    light = _skin(home, "alpine-morning-light")
    dark = _skin(home, "alpine-morning-dark")
    assert light["colors"] == skin["light_colors"]
    assert dark["colors"] == skin["dark_colors"]
    assert light["colors"] != dark["colors"]

    entry = _index(home)["alpine-morning"]
    assert entry["label"] == LABEL and entry["category"] == "cobalt"
    assert entry["pack"] == "earth" and entry["importedAt"]
    assert entry["source"] == "agent"


def test_apply_false_writes_and_does_not_apply(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)

    result = _call(apply=False)

    assert result["ok"] is True
    assert result["applied"] is False
    assert result["delivery"] == "skipped"
    assert result["pending"] is False
    assert (home / "skins" / "alpine-morning.yaml").is_file()
    assert not (home / "skins" / ".chroma" / "pending.json").exists(), (
        "apply: false must not leave a delivery the pane will try to take"
    )


def test_apply_true_records_the_pending_delivery_without_a_session(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)

    result = _call()

    assert result["ok"] is True
    assert (home / "skins" / "alpine-morning.yaml").is_file()
    # No session id, so there is nothing to emit to — but the delivery is real and
    # waiting in the sidecar, and `applied` still says nothing was painted: only the
    # pane's ack claims that (plan §5).
    assert result["delivery"] == "pending"
    assert result["pending"] is True
    assert result["applied"] is False
    record = _decode(
        (home / "skins" / ".chroma" / "pending.json").read_text(encoding="utf-8"),
        "pending.json",
    )["profiles"]["default"]
    assert record["name"] == "alpine-morning" and record["acked"] is False


def test_the_record_says_the_agent_wrote_it(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)

    _call()

    skin = _skin(home, "alpine-morning")
    assert skin["provenance"]["source"] == "agent"
    assert skin["provenance"]["tool"] == "chroma_theme"
    assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", skin["provenance"]["created"])
    assert skin["source"] == "agent"


# --- one test per refusal code ---------------------------------------------

def test_a_seed_that_is_not_a_hex_colour_is_refused(tmp_path, monkeypatch):
    _home(tmp_path, monkeypatch)

    result = _call(accent="blue")

    assert result["ok"] is False
    assert result["error"] == "invalid_hex"
    assert result["field"] == "accent"


def test_a_name_that_is_not_usable_is_refused(tmp_path, monkeypatch):
    _home(tmp_path, monkeypatch)

    empty = _call(name="   ")
    assert (empty["error"], empty["field"]) == ("invalid_name", "name")

    unusable = _call(name="!!!")
    assert (unusable["error"], unusable["field"]) == ("invalid_name", "name")

    overlong = _call(name="x" * (chroma_store.MAX_SKIN_NAME_CHARS + 1))
    assert (overlong["error"], overlong["field"]) == ("invalid_name", "name")

    control = _call(name="Alpine\nMorning")
    assert (control["error"], control["field"]) == ("invalid_name", "name")


def test_a_base_that_names_nothing_is_refused(tmp_path, monkeypatch):
    _home(tmp_path, monkeypatch)

    result = _call(in_place=True, base="no-such-skin")

    assert result["ok"] is False
    assert result["error"] == "unknown_base"
    assert result["field"] == "base"


def test_in_place_without_a_base_is_refused(tmp_path, monkeypatch):
    _home(tmp_path, monkeypatch)

    result = _call(in_place=True)

    assert result["ok"] is False
    assert result["error"] == "in_place_without_base"
    assert result["field"] == "in_place"


def test_an_unreachable_palette_floor_is_refused(tmp_path, monkeypatch):
    _home(tmp_path, monkeypatch)

    real_pair = palette.derive_pair

    def flat_pair(seeds):
        """A derivation that cannot hold its floors: the ink IS the background."""
        pair = real_pair(seeds)
        for mode in ("light", "dark"):
            pair[mode]["ui_text"] = pair[mode]["background"]
        return pair

    monkeypatch.setattr(chroma_tools.palette, "derive_pair", flat_pair)

    result = _call()

    assert result["ok"] is False
    assert result["error"] == "palette_floor_unreachable"
    assert result["field"] == "ui_text"
    assert "7.0:1" in result["message"]


def test_a_missing_skins_directory_is_refused(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "no-such-home"))

    result = _call()

    assert result["ok"] is False
    assert result["error"] == "store_unavailable"
    assert result["field"] is None


def test_an_unexpected_failure_is_internal_error_not_a_raise(tmp_path, monkeypatch):
    _home(tmp_path, monkeypatch)

    def explode(*_args, **_kwargs):
        raise RuntimeError("the store fell over")

    monkeypatch.setattr(chroma_tools, "write_skin_record", explode)

    result = _call()

    assert result["ok"] is False
    assert result["error"] == "internal_error"
    assert result["field"] is None
    assert "RuntimeError" in result["message"]


def test_the_core_pack_is_refused_rather_than_written(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)

    result = _call(pack="core")

    assert result["ok"] is False
    assert result["error"] == "invalid_argument"
    assert result["field"] == "pack"
    assert "core" in result["message"]
    assert not (home / "skins" / "alpine-morning.yaml").exists()


# --- in place --------------------------------------------------------------

def test_in_place_snapshots_once_and_the_snapshot_reads_back_as_the_original(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)
    skins = home / "skins"
    shutil.copyfile(SHIPPED, skins / "alabaster.yaml")   # a copy of a shipped skin
    original_bytes = (skins / "alabaster.yaml").read_bytes()
    originals = skins / chroma_store.SIDECAR_DIRNAME / chroma_tools.ORIGINALS_DIRNAME

    first = _call(name="Alabaster", background="#fff8f0", accent="#b5651d",
                  in_place=True, base="alabaster", category="Rose")
    assert first["ok"] is True, first
    assert first["name"] == "alabaster"                  # its OWN name, not a fork
    assert len(list(originals.glob("*.yaml"))) == 1
    snapshot = originals / "alabaster.yaml"
    assert snapshot.read_bytes() == original_bytes, "the snapshot is not the original bytes"

    edited = _skin(home, "alabaster")
    assert edited["label"] == "Alabaster"
    assert edited["pack"] == "earth"                     # inherited from the base
    assert edited["typography"] == read_skin_yaml(original_bytes.decode("utf-8"))["typography"]
    assert edited["light_colors"]["background"] != read_skin_yaml(
        original_bytes.decode("utf-8"))["light_colors"]["background"]
    assert len(list(skins.glob("alabaster-*.yaml"))) == 2   # the transports were re-minted

    second = _call(name="Alabaster", background="#f0f8ff", accent="#1d5fb5",
                   in_place=True, base="Alabaster")
    assert second["ok"] is True, second
    assert snapshot.read_bytes() == original_bytes, "a second edit overwrote the snapshot"
    assert len(list(originals.glob("*.yaml"))) == 1
    assert _skin(home, "alabaster")["light_colors"]["background"] != edited["light_colors"]["background"]

    # Revert = put the snapshot back. It must read as the skin that was there first.
    shutil.copyfile(snapshot, skins / "alabaster.yaml")
    restored = _skin(home, "alabaster")
    assert restored["label"] == "Alabaster"
    assert restored["light_colors"]["background"] == read_skin_yaml(
        original_bytes.decode("utf-8"))["light_colors"]["background"]
    assert restored["provenance"].get("source") != "agent"   # the shipped record again


def test_the_skin_a_new_edit_names_keeps_its_own_slug(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)
    shutil.copyfile(SHIPPED, home / "skins" / "alabaster.yaml")

    result = _call(name="Alabaster", background="#fff8f0", accent="#b5651d",
                   in_place=True, base="alabaster")

    assert result["ok"] is True
    assert result["name"] == "alabaster"
    assert not (home / "skins" / "alabaster-2.yaml").exists()


# --- categories ------------------------------------------------------------

def test_a_declined_category_writes_uncategorised_and_suggests_a_real_one(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)

    result = _call(category="Teal Nature")

    assert result["ok"] is True
    assert result["category"] == ""
    assert _skin(home, "alpine-morning")["category"] == ""
    assert _index(home)["alpine-morning"]["category"] == ""

    suggestion = result["category_suggestion"]
    assert suggestion is not None
    ids = [entry["id"] for entry in suggestion["closest"]]
    assert ids and all(cid in chroma_tools.BUILTIN_CATEGORY_IDS for cid in ids)
    assert ids[0] == "teal", f"token overlap did not find 'teal' first: {ids}"
    assert suggestion["proposed"] == {"title": "Teal Nature", "id": "teal-nature"}


def test_a_category_title_from_the_users_own_file_is_matched(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)
    sidecar = home / "skins" / chroma_store.SIDECAR_DIRNAME
    sidecar.mkdir(parents=True, exist_ok=True)
    (sidecar / "categories.json").write_text(
        json.dumps({"categories": [{"id": "studio-warm", "title": "Studio Warm", "order": 0}]}),
        encoding="utf-8",
    )

    result = _call(category="studio warm")

    assert result["ok"] is True
    assert result["category"] == "studio-warm"
    assert result["category_suggestion"] is None


def test_creating_a_category_never_happens(tmp_path, monkeypatch):
    home = _home(tmp_path, monkeypatch)

    _call(category="Teal Nature")

    assert not (home / "skins" / chroma_store.SIDECAR_DIRNAME / "categories.json").exists()


# --- the host seam ---------------------------------------------------------

def test_the_adapter_returns_json_text_not_a_dict(tmp_path, monkeypatch):
    _home(tmp_path, monkeypatch)

    raw = chroma_tools.handle_theme({"name": LABEL, **SEEDS})

    assert isinstance(raw, str), "the registry rejects a dict result (registry.py:1059)"
    payload = _decode(raw, "the tool's answer")
    assert payload["ok"] is True
    assert payload["name"] == "alpine-morning"


# --- the copied vocabulary cannot drift ------------------------------------

def _backend_constant(name: str):
    """Read a constant off the backend by PATH: `chroma/dashboard/` has no `__init__.py`."""
    path = ROOT / "chroma" / "dashboard" / "plugin_api.py"
    spec = importlib.util.spec_from_file_location("chroma_plugin_api_vocabulary", path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return getattr(module, name)


def test_the_category_ids_still_match_the_backend():
    assert chroma_tools.BUILTIN_CATEGORY_IDS == _backend_constant("BUILTIN_CATEGORY_IDS")


def test_the_packs_still_match_the_shipped_catalogue():
    found = set()
    for path in (ROOT / "skins-v2").glob("*.yaml"):
        match = re.search(r"^pack:\s*(\S+)\s*$", path.read_text(encoding="utf-8"), re.MULTILINE)
        assert match, f"{path.name} declares no pack"
        found.add(match.group(1))

    assert found == set(chroma_tools.PACKS)
    assert "core" not in chroma_tools.ASSIGNABLE_PACKS


# --- the file keeps the types its record declared ---------------------------

def test_the_written_scalars_keep_their_types(tmp_path, monkeypatch):
    """`schema_version` is an INTEGER in the schema, not the string '2'.

    Three validators in this repo (`check-packs.py`, `generate-gallery.py`,
    `regenerate.py`) compare it with `!= 2`, so a quoted '2' is refused as a
    different format. A writer that str()s every scalar hides that until the
    day someone runs a validator over the skins directory.
    """
    home = _home(tmp_path, monkeypatch)

    assert _call()["ok"] is True
    written = _skin(home, "alpine-morning")

    assert written["schema_version"] == 2
    assert isinstance(written["schema_version"], int), (
        f"schema_version came back as {type(written['schema_version']).__name__}"
    )
    assert isinstance(written["design_spec"], str)
    assert all(isinstance(value, str) for value in written["light_colors"].values())
