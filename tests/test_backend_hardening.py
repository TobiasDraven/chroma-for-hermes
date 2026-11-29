"""R3 backend hardening: multi-file transactions and script gates.

Every case here uses a temporary HERMES_HOME loaded into a fresh copy of the
backend module; the real home is never touched. Run with:

    unset PYTHONPATH && python -m pytest tests/test_backend_hardening.py -q
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import shutil
import sys
from pathlib import Path

import pytest
import yaml
from fastapi import HTTPException

ROOT = Path(__file__).resolve().parents[1]
API_PATH = ROOT / "chroma" / "dashboard" / "plugin_api.py"
THEME = {"colors": {"background": "#101010", "foreground": "#eeeeee", "primary": "#ff0000"}}


def load_api(home: Path):
    spec = importlib.util.spec_from_file_location(
        f"chroma_hardening_{abs(hash(str(home)))}", API_PATH
    )
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    module.HERMES_HOME = home
    return module


@pytest.fixture()
def api(tmp_path):
    return load_api(tmp_path / "hermes-home")


def skin_text(name: str, *, light: str, dark: str) -> str:
    return (
        f"name: '{name}'\n"
        f"description: '{name}'\n"
        "colors:\n"
        f"  background: '{light}'\n"
        "light_colors:\n"
        f"  background: '{light}'\n"
        "dark_colors:\n"
        f"  background: '{dark}'\n"
    )


def seed_unindexed_trio(api, name: str = "foo") -> Path:
    sd = api._skins_dir()
    sd.mkdir(parents=True, exist_ok=True)
    (sd / f"{name}.yaml").write_text(
        skin_text(name, light="#ffffff", dark="#000000"), encoding="utf-8"
    )
    for mode, colour in (("light", "#ffffff"), ("dark", "#000000")):
        (sd / f"{name}-{mode}.yaml").write_text(
            api._dump_skin_yaml({"name": f"{name}-{mode}", "colors": {"background": colour}}),
            encoding="utf-8",
        )
    return sd


def fork_with_pair(api, name: str = "fork") -> Path:
    api.duplicate_skin(
        api.DuplicateRequest(
            to=name,
            light={"ui_accent": "#00ff00"},
            dark={"ui_accent": "#0000ff"},
        )
    )
    return api._skins_dir()


def write_pack(api, slug: str, members: list[str]) -> Path:
    path = api._pack_path(slug)
    path.write_text(json.dumps({"chroma_pack": 1, "slug": slug, "name": slug, "members": members}), encoding="utf-8")
    return path


def names_in_list(api) -> list[str]:
    return [row["name"] for row in api.list_chroma_skins()["skins"]]


# --- H1: an orphan's derived transports are not separate orphans --------------

def test_unindexed_skin_transports_are_excluded_from_orphan_listing(api):
    seed_unindexed_trio(api)
    assert names_in_list(api) == ["foo"]
    assert api._owned_skin_count() == 1


def test_force_deleting_an_unindexed_skin_trashes_its_transports(api):
    sd = seed_unindexed_trio(api)
    result = api.delete_skin("foo", force=True)
    assert result["ok"] is True and result["deleted"] is True
    assert sorted(p.name for p in sd.glob("*.yaml")) == []
    assert len(list(api._trash_dir().glob("foo-*.yaml"))) == 3
    assert names_in_list(api) == []


# --- H2: failed index write after a rename ------------------------------------

def test_rename_index_failure_restores_main_transports_and_gateway(api):
    sd = fork_with_pair(api)
    original = (sd / "fork.yaml").read_bytes()

    write = api._write_index

    def boom(index):
        raise OSError("disk full (simulated)")

    api._write_index = boom
    try:
        with pytest.raises(HTTPException) as caught:
            api.rename_skin(api.RenameRequest(source="fork", target="renamed"))
    finally:
        api._write_index = write

    assert caught.value.status_code == 500
    assert sorted(p.name for p in sd.glob("*.yaml")) == [
        "fork-dark.yaml", "fork-light.yaml", "fork.yaml"
    ]
    assert (sd / "fork.yaml").read_bytes() == original
    index = api._read_index()
    assert sorted(index) == ["fork"]
    assert index["fork"]["gateway"] == {"light": "fork-light", "dark": "fork-dark"}
    assert names_in_list(api) == ["fork"]


def test_successful_rename_rewrites_the_index_gateway_names(api):
    sd = fork_with_pair(api)
    api.rename_skin(api.RenameRequest(source="fork", target="renamed"))
    assert sorted(p.name for p in sd.glob("*.yaml")) == [
        "renamed-dark.yaml", "renamed-light.yaml", "renamed.yaml"
    ]
    assert api._read_index()["renamed"]["gateway"] == {
        "light": "renamed-light", "dark": "renamed-dark"
    }
    assert names_in_list(api) == ["renamed"]


# --- H3: failed transport move during rename ----------------------------------

def test_rename_transport_move_failure_rolls_back_all_moves(api):
    sd = fork_with_pair(api)
    originals = {p.name: p.read_bytes() for p in sd.glob("*.yaml")}

    replace = api.os.replace

    def flaky(src, dst):
        if str(src).endswith("fork-light.yaml"):
            raise OSError("transport move failed (simulated)")
        return replace(src, dst)

    api.os.replace = flaky
    try:
        with pytest.raises(HTTPException) as caught:
            api.rename_skin(api.RenameRequest(source="fork", target="renamed"))
    finally:
        api.os.replace = replace

    assert caught.value.status_code == 500
    assert "fork-light.yaml" in str(caught.value.detail)
    assert sorted(p.name for p in sd.glob("*.yaml")) == [
        "fork-dark.yaml", "fork-light.yaml", "fork.yaml"
    ]
    assert {p.name: p.read_bytes() for p in sd.glob("*.yaml")} == originals
    assert sorted(api._read_index()) == ["fork"]
    assert names_in_list(api) == ["fork"]


def test_rename_refuses_to_clobber_a_stale_transport_target(api):
    sd = fork_with_pair(api)
    (sd / "renamed-light.yaml").write_text("name: 'hand written'\n", encoding="utf-8")
    with pytest.raises(HTTPException) as caught:
        api.rename_skin(api.RenameRequest(source="fork", target="renamed"))
    assert caught.value.status_code == 500
    assert "renamed-light.yaml" in str(caught.value.detail)
    assert (sd / "fork.yaml").is_file() and (sd / "fork-light.yaml").is_file()
    assert (sd / "renamed.yaml").exists() is False
    assert (sd / "renamed-light.yaml").read_text(encoding="utf-8") == "name: 'hand written'\n"
    assert sorted(api._read_index()) == ["fork"]


# --- H4: duplicate's mint is one transaction ----------------------------------

def test_duplicate_partial_mint_failure_leaves_no_file_or_record(api):
    atomic = api._atomic_write_text

    def flaky(path, text):
        if str(path).endswith("fork-dark.yaml"):
            raise OSError("dark transport write failed (simulated)")
        return atomic(path, text)

    api._atomic_write_text = flaky
    try:
        with pytest.raises(HTTPException) as caught:
            fork_with_pair(api)
    finally:
        api._atomic_write_text = atomic

    assert caught.value.status_code == 500
    assert "rolled back 2 file(s)" in str(caught.value.detail)
    assert "dark transport write failed" not in str(caught.value.detail)
    assert list(api._skins_dir().glob("fork*.yaml")) == []
    assert api._read_index() == {}
    assert names_in_list(api) == []


# --- H5: pack deletion trashes every member transport -------------------------

def test_delete_pack_with_skins_trashes_all_member_files(api):
    api.import_skin(api.ImportRequest(name="member", theme=THEME))
    sd = api._skins_dir()
    assert sorted(p.name for p in sd.glob("member*.yaml")) == [
        "member-dark.yaml", "member-light.yaml", "member.yaml"
    ]
    write_pack(api, "p1", ["member"])

    result = api.delete_pack("p1", withSkins=True)
    assert result["ok"] is True and result["removedSkins"] == ["member"]
    assert list(sd.glob("member*.yaml")) == []
    assert len(list(api._trash_dir().glob("member-*.yaml"))) == 3
    assert names_in_list(api) == []


def test_delete_pack_index_failure_restores_all_member_files(api):
    api.import_skin(api.ImportRequest(name="member", theme=THEME))
    sd = api._skins_dir()
    originals = {p.name: p.read_bytes() for p in sd.glob("member*.yaml")}
    record = write_pack(api, "p1", ["member"])
    record_text = record.read_text(encoding="utf-8")

    write = api._write_index

    def boom(index):
        raise OSError("disk full (simulated)")

    api._write_index = boom
    try:
        with pytest.raises(HTTPException) as caught:
            api.delete_pack("p1", withSkins=True)
    finally:
        api._write_index = write

    assert caught.value.status_code == 500
    assert {p.name: p.read_bytes() for p in sd.glob("member*.yaml")} == originals
    assert "member" in api._read_index()
    assert record.read_text(encoding="utf-8") == record_text
    assert names_in_list(api) == ["member"]


# --- M1: pack import mints transports without the one-shot repair --------------

def test_pack_import_mints_member_transports_after_initial_list(api):
    api.list_chroma_skins()  # a pane load sets the one-shot repair flag
    api.import_pack(
        api.PackImportRequest(
            chroma_pack=1,
            name="P",
            skins=[{
                "name": "bundled",
                "label": "Bundled",
                "light": {"ui_accent": "#00ff00"},
                "dark": {"ui_accent": "#0000ff"},
            }],
        )
    )
    sd = api._skins_dir()
    assert sorted(p.name for p in sd.glob("bundled*.yaml")) == [
        "bundled-dark.yaml", "bundled-light.yaml", "bundled.yaml"
    ]
    assert api._read_index()["bundled"]["gateway"] == {
        "light": "bundled-light", "dark": "bundled-dark"
    }
    assert names_in_list(api) == ["bundled"]


def test_pack_import_transport_failure_rolls_back_everything(api):
    atomic = api._atomic_write_text

    def flaky(path, text):
        if str(path).endswith("bundled-dark.yaml"):
            raise OSError("dark transport write failed (simulated)")
        return atomic(path, text)

    api._atomic_write_text = flaky
    try:
        with pytest.raises(HTTPException) as caught:
            api.import_pack(
                api.PackImportRequest(
                    chroma_pack=1,
                    name="P",
                    skins=[{
                        "name": "bundled",
                        "label": "Bundled",
                        "light": {"ui_accent": "#00ff00"},
                        "dark": {"ui_accent": "#0000ff"},
                    }],
                )
            )
    finally:
        api._atomic_write_text = atomic

    assert caught.value.status_code == 500
    assert list(api._skins_dir().glob("bundled*.yaml")) == []
    assert api._read_index() == {}
    assert names_in_list(api) == []


# --- M2/M3: delete's remaining branches never strand a transport --------------

def test_vanished_skin_delete_sweeps_its_leftover_transports(api):
    sd = fork_with_pair(api)
    (sd / "fork.yaml").unlink()
    result = api.delete_skin("fork")
    assert result["ok"] is True and result["deleted"] is False
    assert list(sd.glob("fork*.yaml")) == []
    assert "fork" not in api._read_index()
    assert len(list(api._trash_dir().glob("fork-*.yaml"))) == 2


def test_owned_delete_transport_failure_keeps_skin_and_index(api):
    sd = fork_with_pair(api)
    originals = {p.name: p.read_bytes() for p in sd.glob("*.yaml")}

    replace = api.os.replace

    def flaky(src, dst):
        if str(src).endswith("fork-light.yaml"):
            raise OSError("transport locked (simulated)")
        return replace(src, dst)

    api.os.replace = flaky
    try:
        with pytest.raises(HTTPException) as caught:
            api.delete_skin("fork")
    finally:
        api.os.replace = replace

    assert caught.value.status_code == 500
    assert "fork-light.yaml" in str(caught.value.detail)
    assert {p.name: p.read_bytes() for p in sd.glob("*.yaml")} == originals
    assert "fork" in api._read_index()


# --- M4: purge retention -------------------------------------------------------

@pytest.mark.parametrize("days", [-1, -30])
def test_purge_trash_rejects_negative_retention(api, days):
    trash = api._trash_dir()
    keep = trash / "keep.yaml"
    keep.write_text("recoverable", encoding="utf-8")
    with pytest.raises(HTTPException) as caught:
        api.purge_trash(retention_days=days)
    assert caught.value.status_code in (400, 422)
    assert keep.is_file() and keep.read_text(encoding="utf-8") == "recoverable"


def test_unbounded_inputs_are_refused_without_leaking_a_path(api):
    """R1-F2/F3 — an overflowing retention and an overlength pack slug both
    surfaced as 500s; the pack one echoed the absolute home path to the client."""
    from fastapi import HTTPException

    with pytest.raises(HTTPException) as purge:
        api.purge_trash(retention_days=10**400)
    assert purge.value.status_code == 400
    assert "36500" in str(purge.value.detail), purge.value.detail

    for call in (
        lambda: api.export_pack(api.PackExportRequest(name="p" * 300, members=[])),
        lambda: api.import_pack(
            api.PackImportRequest(chroma_pack=1, name="p" * 300, skins=[], dryRun=True)
        ),
    ):
        with pytest.raises(HTTPException) as caught:
            call()
        assert caught.value.status_code == 400, caught.value.detail
        assert "slug" in str(caught.value.detail).lower()
        assert str(api._home()) not in str(caught.value.detail)


# --- M5/M7: script gates actually assert what they document -------------------

def load_script(path: Path, label: str):
    spec = importlib.util.spec_from_file_location(label, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def fake_package(tmp_path: Path) -> tuple[Path, Path]:
    root = tmp_path / "fake-repo"
    (root / "scripts").mkdir(parents=True)
    (root / "chroma" / "desktop").mkdir(parents=True)
    (root / "chroma" / "dashboard").mkdir(parents=True)
    (root / "skins-v2").mkdir()
    shutil.copy2(ROOT / "scripts" / "check-package.py", root / "scripts" / "check-package.py")
    (root / "VERSION").write_text("9.9.9\n", encoding="utf-8")
    fields = {
        "name": "chroma", "version": "9.9.9", "description": "A test package",
        "author": "tester", "license": "MIT", "homepage": "https://example.invalid",
        "requires_hermes": ">=0.19",
    }
    (root / "chroma" / "plugin.yaml").write_text(
        "".join(f"{key}: {value}\n" for key, value in fields.items()), encoding="utf-8"
    )
    (root / "chroma" / "dashboard" / "manifest.json").write_text(
        json.dumps({"version": "9.9.9"}), encoding="utf-8"
    )
    (root / "chroma" / "dashboard" / "plugin_api.py").write_text("# stub\n", encoding="utf-8")
    build = root / "chroma" / "desktop" / "plugin.js"
    build.write_text("const BUILD_STAMP = '9.9.9';\nexport default { id: 'chroma' };\n", encoding="utf-8")
    (root / "skins-v2" / "demo.yaml").write_text("name: demo\n", encoding="utf-8")
    return root, build


def run_main(module, argv: list[str]) -> tuple[int, str]:
    out = io.StringIO()
    old_argv = sys.argv
    sys.argv = argv
    try:
        with contextlib.redirect_stdout(out):
            code = module.main()
    finally:
        sys.argv = old_argv
    return code, out.getvalue()


def test_check_package_fails_when_the_build_has_no_plugin_export(tmp_path):
    root, build = fake_package(tmp_path)
    module = load_script(root / "scripts" / "check-package.py", "check_package_hardening")
    module.ROOT = root
    module.PACKAGE = root / "chroma"

    code, output = run_main(module, ["check-package.py"])
    assert code == 0, output

    build.write_text(build.read_text(encoding="utf-8").replace("export default {", "// gone"), encoding="utf-8")
    code, output = run_main(module, ["check-package.py"])
    assert code == 1, output
    assert "export" in output.lower()


def test_check_packs_reports_bad_hex_and_corrupt_yaml_instead_of_tracing(tmp_path):
    root = tmp_path / "fake-repo"
    (root / "scripts").mkdir(parents=True)
    shutil.copy2(ROOT / "scripts" / "check-packs.py", root / "scripts" / "check-packs.py")
    shutil.copy2(ROOT / "scripts" / "taxonomy.json", root / "scripts" / "taxonomy.json")
    module = load_script(root / "scripts" / "check-packs.py", "check_packs_hardening")
    module.ROOT = root

    skins = tmp_path / "skins"
    skins.mkdir()
    valid = yaml.safe_load((ROOT / "skins-v2" / "dark-nord.yaml").read_text(encoding="utf-8"))
    (skins / "dark-nord.yaml").write_text(yaml.safe_dump(valid, sort_keys=False), encoding="utf-8")

    bad_hex = dict(valid)
    bad_hex["name"] = "bad-hex"
    bad_hex["light_colors"] = dict(valid["light_colors"], ui_accent="not-a-colour")
    (skins / "bad-hex.yaml").write_text(yaml.safe_dump(bad_hex, sort_keys=False), encoding="utf-8")

    nameless = dict(valid)
    nameless.pop("name")
    (skins / "nameless.yaml").write_text(yaml.safe_dump(nameless, sort_keys=False), encoding="utf-8")

    (skins / "broken.yaml").write_text(":\n  bad\n", encoding="utf-8")
    (skins / "stray.yml").write_text("name: stray\n", encoding="utf-8")

    code, output = run_main(module, ["check-packs.py", "--dir", str(skins)])
    assert code == 1, output
    assert "hex" in output.lower(), output
    assert "name" in output.lower(), output
    assert "broken.yaml" in output, output
    assert "traceback" not in output.lower(), output
