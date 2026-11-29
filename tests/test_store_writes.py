"""P2 store writes: the ordered write, and the two ways it must fail safely.

Four checks, one per behaviour, no network and no real Hermes home — every test
pins the skins directory with ``tmp_path`` and calls the store directly, which is
the point of the phase: the agent half must be able to create a skin without a
dashboard, and the write must be the same write the routes do.

* the happy path lands the record, the skin file and BOTH transports, with the
  light palette in the light transport (V2.3 §9: a skin with one palette is not
  a skin);
* a transport that fails takes back every file the call wrote AND puts the index
  back byte for byte — "partially written" is the state with no honest answer
  for the user;
* a built-in name is stepped around, never refused and never overwritten, so
  "Dracula" becomes ``dracula-2`` (V2.3 §6, "the plugin allocates, always");
* two processes cannot hold one name at once: the second waits for the store
  lock or refuses, and never writes through it.

Run with: unset PYTHONPATH && python -m pytest tests/test_store_writes.py -q
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from chroma import chroma_skin_files, chroma_store

ROOT = Path(__file__).resolve().parents[1]

LIGHT = {"ui_accent": "#4a7fb5", "background": "#f2f7fd"}
DARK = {"ui_accent": "#8fb8de", "background": "#0b1520"}


def _index_bytes(skins: Path) -> bytes:
    return (skins / chroma_store.SIDECAR_DIRNAME / chroma_store.INDEX_FILENAME).read_bytes()


def _index_json(raw: bytes) -> dict[str, object]:
    """Parse index bytes, keeping the payload in the failure message.

    A bare ``json.loads`` in an assertion reports "Expecting value: line 1
    column 1" and throws away the only useful evidence: what the file actually
    contains. This says so, and it is the one place the parse can fail.
    """
    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        raise AssertionError(f"the index is not valid JSON: {exc}\nraw bytes: {raw!r}") from exc


def _skin_files(skins: Path) -> dict[str, bytes]:
    """Every top-level skin file, by name — the tree a rollback must restore."""
    return {path.name: path.read_bytes() for path in sorted(skins.glob("*.yaml"))}


def test_write_owned_skin_writes_the_record_and_both_transports(tmp_path):
    """One call produces the file the engine reads, both transports and the record.

    The exact bytes are asserted, not just the presence of keys: the writer's key
    order is the file's shape (the plan's "byte for byte"), and a re-ordered
    rewrite would turn every later save into a whole-file diff.
    """
    skins = tmp_path / "skins"
    skins.mkdir()

    name, record = chroma_skin_files.write_owned_skin(
        skins, "Alpine Morning", LIGHT, DARK, label="Alpine Morning", category="calm"
    )

    assert name == "alpine-morning"
    assert (skins / "alpine-morning.yaml").read_text(encoding="utf-8") == (
        "name: 'alpine-morning'\n"
        "description: 'Alpine Morning'\n"
        "colors:\n"
        "  ui_accent: '#4a7fb5'\n"
        "  background: '#f2f7fd'\n"
    )
    # The Desktop's converter reads only `colors`, so each transport must carry
    # ITS OWN palette — the light one is not allowed to be the shared default.
    assert (skins / "alpine-morning-light.yaml").read_text(encoding="utf-8") == (
        "name: 'alpine-morning-light'\n"
        "description: 'Alpine Morning'\n"
        "colors:\n"
        "  ui_accent: '#4a7fb5'\n"
        "  background: '#f2f7fd'\n"
    )
    dark_text = (skins / "alpine-morning-dark.yaml").read_text(encoding="utf-8")
    assert "name: 'alpine-morning-dark'" in dark_text
    assert dark_text.count("#8fb8de") == 1 and "#4a7fb5" not in dark_text

    index = _index_json(_index_bytes(skins))
    assert list(index) == ["alpine-morning"]
    assert index["alpine-morning"] == record
    assert record["source"] == "chroma"
    assert record["label"] == "Alpine Morning"
    assert record["category"] == "calm"
    assert record["importedAt"]


def test_a_failed_transport_write_rolls_everything_back(tmp_path, monkeypatch):
    """A transport that fails leaves the tree byte-identical to before the call.

    The failure is injected on the ``-dark`` file only, so the main skin file,
    the index and the light transport have all landed by the time it raises —
    exactly the half-written state the rollback exists to remove.
    """
    skins = tmp_path / "skins"
    skins.mkdir()
    chroma_skin_files.write_owned_skin(skins, "seeded", LIGHT, DARK, label="Seeded")
    index_before = _index_bytes(skins)
    files_before = _skin_files(skins)

    real_write = chroma_skin_files.atomic_write_text

    def flaky(path, text):
        if str(path).endswith("-dark.yaml"):
            raise OSError("disk full (simulated)")
        return real_write(path, text)

    monkeypatch.setattr(chroma_skin_files, "atomic_write_text", flaky)

    with pytest.raises(OSError) as caught:
        chroma_skin_files.write_owned_skin(skins, "second", LIGHT, DARK, label="Second")

    # The useful cause survives the rollback, named for the file that failed.
    assert "second-dark.yaml" in str(caught.value)
    assert _skin_files(skins) == files_before, "a file from the failed call was left behind"
    assert _index_bytes(skins) == index_before, "the index was not restored byte for byte"
    assert "second" not in _index_json(index_before)


def test_a_core_name_is_stepped_around_not_refused(tmp_path):
    """A built-in name is allocated around, and the existing file is not touched.

    ``dracula`` is a core id, so a 409 is the right answer for a route that is
    about to overwrite something the user named. A mint is the other case: the
    caller asked for a theme "like Dracula" and the honest answer is the next
    free fork, with the shipped skin's bytes untouched.
    """
    skins = tmp_path / "skins"
    skins.mkdir()
    existing = skins / "dracula.yaml"
    existing.write_text("name: 'dracula'\ndescription: 'the built-in'\n", encoding="utf-8")
    before = existing.read_bytes()

    name, _record = chroma_skin_files.write_owned_skin(skins, "Dracula", LIGHT, DARK, label="Dracula")

    assert name == "dracula-2"
    assert (skins / "dracula-2.yaml").is_file()
    assert (skins / "dracula-2-light.yaml").is_file()
    assert existing.read_bytes() == before
    assert list(_index_json(_index_bytes(skins))) == ["dracula-2"]


def _child_program() -> str:
    """The child that takes the store's lock and holds it until told to stop.

    It prints from INSIDE the lock, so the parent's "HELD" is proof the lock is
    held rather than proof a process started. Everything it needs comes from
    argv and the store: no temp file, no heredoc, no shell quoting.
    """
    return "\n".join(
        [
            "import sys",
            "from pathlib import Path",
            "from chroma import chroma_store",
            "",
            "fd = chroma_store.acquire_file_lock(Path(sys.argv[1]))",
            "print('HELD', flush=True)",
            "sys.stdin.readline()",
            "chroma_store.release_file_lock(fd)",
            "print('RELEASED', flush=True)",
        ]
    )


def _wait_for(lines: list[str], needle: str, child, timeout: float = 10.0) -> None:
    """Wait for a line from the child, bounded, and fail with its stderr if it died.

    A bare ``readline()`` on a dead child hangs the suite instead of reporting
    anything; the bound is generous because the assertion in these tests is on
    ORDER, never on a wall-clock duration.
    """
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if needle in lines:
            return
        if child.poll() is not None and needle not in lines:
            break
        time.sleep(0.02)
    stderr = child.stderr.read() if child.poll() is not None else "(still running)"
    raise AssertionError(f"the child never printed {needle!r}; lines={lines!r} stderr={stderr}")


def test_two_processes_cannot_hold_the_name_at_once(tmp_path):
    """A writer in another process holding the lock blocks this one's write.

    The parent must either wait and then succeed, or refuse with
    ``StoreRefused`` — what it must never do is write while the child holds the
    lock, because two writers that each read the index and then choose a name
    choose the same name, and the loser's record disappears under the winner's
    with no error at all.
    """
    skins = tmp_path / "skins"
    skins.mkdir()
    # The same lock file `index_lock()` takes: `index_path()` with its sibling
    # name. Pinned here so the child holds EXACTLY that lock (the name is the
    # contract; the assertion below fails loudly if it ever stops matching).
    lock_path = chroma_store.index_path(skins).with_name("chroma-atomic.lock")

    env = {key: value for key, value in os.environ.items() if key != "PYTHONPATH"}
    env["PYTHONIOENCODING"] = "utf-8"
    child = subprocess.Popen(
        [sys.executable, "-c", _child_program(), str(lock_path)],
        cwd=str(ROOT),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        env=env,
    )
    lines: list[str] = []

    def pump() -> None:
        for line in child.stdout:
            lines.append(line.strip())

    threading.Thread(target=pump, daemon=True).start()

    outcome: dict[str, object] = {}

    def attempt() -> None:
        try:
            outcome["value"] = chroma_skin_files.write_owned_skin(
                skins, "shared", LIGHT, DARK, label="Shared"
            )
        except BaseException as exc:  # noqa: BLE001 - the type is the assertion
            outcome["error"] = exc

    try:
        _wait_for(lines, "HELD", child)

        worker = threading.Thread(target=attempt, daemon=True)
        worker.start()

        # While the child holds the lock nothing may appear. Sample for a
        # moment so a writer that ignores the lock is caught in the act rather
        # than inferred from a timing measurement.
        deadline = time.monotonic() + 1.0
        while time.monotonic() < deadline:
            assert not (skins / "shared.yaml").exists(), (
                "a write landed while another process held the store lock"
            )
            time.sleep(0.05)
        assert worker.is_alive(), "write_owned_skin returned while the lock was held"

        assert child.stdin is not None
        child.stdin.write("\n")
        child.stdin.flush()
        _wait_for(lines, "RELEASED", child)
        worker.join(10.0)
        assert not worker.is_alive(), "write_owned_skin did not finish after the lock was released"
    finally:
        if child.poll() is None:
            child.kill()
        child.wait(timeout=10)
        if child.stdin is not None:
            child.stdin.close()
        child.stdout.close()
        child.stderr.close()

    assert lock_path.is_file(), "the store's lock file is not the one the child held"
    if "error" in outcome:
        # The allowed second answer: a bounded wait that gave up, refusing.
        assert isinstance(outcome["error"], chroma_store.StoreRefused)
        assert not (skins / "shared.yaml").exists()
    else:
        value = outcome.get("value")
        assert isinstance(value, tuple), f"the write neither returned nor refused: {outcome!r}"
        name, _record = value
        assert name == "shared"
        assert (skins / "shared.yaml").is_file()
        assert (skins / "shared-dark.yaml").is_file()
