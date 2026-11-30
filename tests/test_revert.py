"""P4: POST /skins/{name}/revert — the pane reaches the agent's first-edit snapshot.

Fixture: tests/test_plugin_api.py's pattern — a backend loaded by path with
`HERMES_HOME` pinned to a temp dir and the real router behind a TestClient.
One snapshot, two edit paths, one shared restore; no helper is mocked except
where a write is made to fail on purpose (the last test).
"""

from __future__ import annotations

import importlib.util
import os
import shutil
import sys
from pathlib import Path

import pytest

from chroma.chroma_skin_files import read_skin_yaml
from chroma.chroma_tools import chroma_theme

ROOT = Path(__file__).resolve().parents[1]
API_PATH = ROOT / "chroma" / "dashboard" / "plugin_api.py"
SHIPPED = ROOT / "skins-v2" / "alabaster.yaml"
THEME = {"colors": {"background": "#101010", "foreground": "#eeeeee", "primary": "#ff0000"}}


@pytest.fixture
def api(tmp_path, monkeypatch):
    """A fresh backend instance over a temp Hermes home (test_plugin_api.py:51)."""
    home = tmp_path / "home"
    (home / "skins").mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.delenv("HERMES_PROFILE_NAME", raising=False)
    monkeypatch.delenv("HERMES_PROFILE", raising=False)
    spec = importlib.util.spec_from_file_location("chroma_plugin_api_revert_under_test", API_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    module.HERMES_HOME = home
    return module


@pytest.fixture
def client(api):
    """Exercise the real route, not just the decorated Python function."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    app = FastAPI()
    app.include_router(api.router)
    return TestClient(app, raise_server_exceptions=False)


def _import(api, name="mine"):
    api.import_skin(api.ImportRequest(name=name, theme=THEME, description=f"TweakCN {name}"))
    target = api._skins_dir() / f"{name}.yaml"
    snapshot = api._skins_dir() / ".chroma" / "_originals" / f"{name}.yaml"
    return target, target.read_bytes(), snapshot


def _tool_edit(name="alabaster"):
    """A shipped skin edited in place by the agent, which snapshots it once."""
    target = Path(os.environ["HERMES_HOME"]) / "skins" / f"{name}.yaml"
    shutil.copyfile(SHIPPED, target)
    original = target.read_bytes()
    result = chroma_theme({
        "name": "Alabaster", "background": "#fff8f0", "accent": "#b5651d",
        "in_place": True, "base": name, "apply": False,
    })
    assert result["ok"] is True, result
    return target, original


# --- one snapshot, two edit paths -------------------------------------------

def test_a_pane_edit_uses_the_shared_snapshot_writer_and_the_route_restores(api, client):
    target, original, snapshot = _import(api)
    assert not snapshot.is_file(), "an import is creation, not an edit: no snapshot yet"
    # Prove the EDIT route delegates to the same writer, not just that a file
    # appears: one trigger, the first save, whatever made the skin.
    calls = []
    real = api._skin_files.snapshot_original

    def recording(skins, name):
        calls.append((Path(skins), name))
        return real(skins, name)

    api._skin_files.snapshot_original = recording
    try:
        saved = client.put("/skins/mine", json={"light": {"ui_accent": "#abcdef"}})
    finally:
        api._skin_files.snapshot_original = real
    assert saved.status_code == 200, saved.text
    assert calls == [(target.parent, "mine")], calls
    assert snapshot.read_bytes() == original, "the first save did not keep the first state"

    reverted = client.post("/skins/mine/revert")
    assert reverted.status_code == 200, reverted.text
    assert reverted.json() == {"ok": True, "name": "mine", "restored": True}
    assert target.read_bytes() == original
    assert snapshot.is_file(), "a revert keeps its snapshot"


def test_a_tool_edit_is_reverted_by_the_same_route(api, client):
    target, original = _tool_edit()
    snapshot = api._skins_dir() / ".chroma" / "_originals" / "alabaster.yaml"
    assert snapshot.read_bytes() == original, "the tool's edit took the shared snapshot"
    reverted = client.post("/skins/alabaster/revert")
    assert reverted.status_code == 200, reverted.text
    assert target.read_bytes() == original
    assert reverted.json()["name"] == "alabaster"


# --- the first state keeps winning ------------------------------------------

def test_a_second_edit_after_a_revert_does_not_replace_the_snapshot(api, client):
    target, original, snapshot = _import(api)
    assert client.put("/skins/mine", json={"light": {"ui_accent": "#111111"}}).status_code == 200
    assert client.post("/skins/mine/revert").status_code == 200
    assert client.put("/skins/mine", json={"light": {"ui_accent": "#222222"}}).status_code == 200
    assert snapshot.read_bytes() == original, "the reverted state is not a new original"
    assert client.post("/skins/mine/revert").status_code == 200
    assert target.read_bytes() == original
    assert snapshot.read_bytes() == original


# --- the module's error shapes ----------------------------------------------

def test_no_snapshot_is_a_404_with_the_modules_error_shape(api, client):
    # A tool-created skin is never snapshotted at creation (chroma_skin_files.py:
    # write_skin_record), so it is the natural no-snapshot case.
    created = chroma_theme({
        "name": "Fresh Skin", "background": "#f2f6fa", "accent": "#3a6ea5", "apply": False,
    })
    assert created["ok"] is True, created
    response = client.post("/skins/fresh-skin/revert")
    assert response.status_code == 404
    assert response.json() == {"detail": "no snapshot for fresh-skin"}


def test_an_unknown_name_gets_the_other_skin_routes_404(api, client):
    response = client.post("/skins/ghost/revert")
    assert response.status_code == 404
    assert response.json() == {"detail": "'ghost' is not a skin Chroma manages"}


# --- re-registering the restored identity -----------------------------------

def test_revert_reregisters_the_label_after_a_rename(api, client):
    created = chroma_theme({
        "name": "Alpha Quarry", "background": "#f2f6fa", "accent": "#3a6ea5", "apply": False,
    })
    assert created["ok"] is True, created
    assert api.rename_skin(api.RenameRequest(source="alpha-quarry", target="quarry"))["ok"] is True
    # The snapshot is taken AFTER the rename, so it carries the renamed identity.
    edited = chroma_theme({
        "name": "Quarry", "background": "#101010", "accent": "#6b8e23",
        "in_place": True, "base": "quarry", "apply": False,
    })
    assert edited["ok"] is True, edited
    snapshot = api._skins_dir() / ".chroma" / "_originals" / "quarry.yaml"
    original_label = read_skin_yaml(snapshot.read_text(encoding="utf-8"))["label"]
    before = api._read_index()["quarry"]

    assert client.put("/skins/quarry", json={"label": "Renamed by the pane"}).status_code == 200
    assert api._read_index()["quarry"]["label"] == "Renamed by the pane"
    assert client.post("/skins/quarry/revert").status_code == 200
    entry = api._read_index()["quarry"]
    assert entry["label"] == original_label, "the index kept the edit the file lost"
    assert entry["source"] == before["source"] and entry["importedAt"] == before["importedAt"]


# --- the write the gateway watcher broadcasts happens once ------------------

def test_the_revert_performs_exactly_one_atomic_skin_write(api, client):
    """No in-process emitter exists: one atomic file write IS the broadcast
    (plugin_api.py:5-9); the restored bytes are the payload."""
    target, original, _ = _import(api)
    assert client.put("/skins/mine", json={"light": {"ui_accent": "#abcdef"}}).status_code == 200
    calls, index_calls = [], []
    real, real_index = api._atomic_write_text, api.write_index

    def recording(path, text):
        calls.append((Path(path), text))
        return real(path, text)

    def recording_index(skins, index):
        index_calls.append(dict(index))
        return real_index(skins, index)

    api._atomic_write_text, api.write_index = recording, recording_index
    try:
        response = client.post("/skins/mine/revert")
    finally:
        api._atomic_write_text, api.write_index = real, real_index

    assert response.status_code == 200, response.text
    skin_writes = [text for path, text in calls if path == target]
    assert len(skin_writes) == 1, calls
    assert skin_writes[0] == original.decode("utf-8")
    assert len(index_calls) == 1, index_calls


# --- a failed write cannot half-apply ---------------------------------------

def test_a_refused_skin_write_leaves_the_index_untouched(api, client):
    """Directories are not write-protected on Windows and POSIX replace ignores
    a file's mode, so the store's real guarantee is pinned with the same failed
    write injection as tests/test_plugin_api.py:1156: nothing is half-applied."""
    target, original, snapshot = _import(api)
    assert client.put("/skins/mine", json={"light": {"ui_accent": "#abcdef"}}).status_code == 200
    edited = target.read_bytes()
    index_bytes = api._index_path().read_bytes()
    real = api._atomic_write_text

    def read_only(path, text):
        if Path(path) == target:
            raise OSError(13, "Permission denied")
        return real(path, text)

    api._atomic_write_text = read_only
    try:
        response = client.post("/skins/mine/revert")
    finally:
        api._atomic_write_text = real

    assert response.status_code == 500, response.text
    assert "could not restore" in response.json()["detail"]
    assert target.read_bytes() == edited
    assert api._index_path().read_bytes() == index_bytes
    assert snapshot.read_bytes() == original
