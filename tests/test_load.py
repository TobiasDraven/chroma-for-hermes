"""Load-shape tests for Chroma's skin store.

These tests assert SHAPE, not speed: a ratio between a 100-skin and a 300-skin
store (50/150 when one creation is slower than 50 ms). Absolute millisecond
budgets flake across CI runners, so the numbers are printed for the next hand
but only the ratios decide PASS/FAIL.

The store is built once per module through the real import route, so the
provenance index, skin files and gateway transports stay consistent. Nothing
here mocks the filesystem — the filesystem is what we are measuring.
"""

from __future__ import annotations

import hashlib
import importlib.util
import os
import statistics
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

API_PATH = Path(
    os.environ.get("CHROMA_API_PATH")
    or (Path(__file__).resolve().parents[1] / "chroma" / "dashboard" / "plugin_api.py")
)

SAMPLES = 9               # an odd count, so the median is a real sample
# ~3x is linear growth for 3x the store, ~9x is quadratic. 8.0 still catches a
# quadratic route while tolerating a noisy runner: the observed spread on one
# box was 1.5x-4.6x run to run, and a tripwire that fires on noise gets deleted
# by the next hand instead of trusted.
RATIO_LIMIT = 8.0
GET_LIST_FRACTION = 0.1   # a single get must not cost a tenth of a full list
SLOW_CREATE_MS = 50.0
SMALL_SIZES = (100, 300)
REDUCED_SIZES = (50, 150)


def _load_api(home: Path):
    """Load the shipped module and pin its per-request home to a temp dir."""
    spec = importlib.util.spec_from_file_location("chroma_load_api_under_test", API_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    module.HERMES_HOME = home
    return module


def _theme(i: int) -> dict:
    accent = f"#{(i * 7919) % 0xFFFFFF:06x}"
    return {
        "colors": {
            "background": "#101010",
            "foreground": "#eeeeee",
            "primary": accent,
            "accent": "#334455",
            "border": "#555555",
            "muted": "#888888",
        },
        "darkColors": {
            "background": "#000000",
            "foreground": "#dddddd",
            "primary": accent,
        },
    }


def _create(client: TestClient, name: str, i: int) -> None:
    response = client.post("/import", json={"name": name, "theme": _theme(i)})
    assert response.status_code == 200, f"create {name} failed: {response.status_code} {response.text}"


def _median_ms(client: TestClient, url: str) -> float:
    """Median of SAMPLES route calls, excluding any construction or warm-up."""
    samples: list[float] = []
    for _ in range(SAMPLES):
        started = time.perf_counter()
        response = client.get(url)
        samples.append((time.perf_counter() - started) * 1000.0)
        assert response.status_code == 200, f"{url}: {response.status_code} {response.text}"
    return statistics.median(samples)


def _snapshot(root: Path) -> dict[str, tuple[int, str]]:
    """Every file's mtime and content hash: a rewrite with identical bytes still counts."""
    return {
        str(path.relative_to(root)).replace("\\", "/"): (
            path.stat().st_mtime_ns,
            hashlib.sha256(path.read_bytes()).hexdigest(),
        )
        for path in sorted(root.rglob("*"))
        if path.is_file()
    }


INDEX_REL = "skins/.chroma/index.json"


@dataclass
class LoadStore:
    client: TestClient
    api: object
    home: Path
    names: list[str]
    small: int
    large: int
    probe_create_ms: float
    list_median_small: float
    list_median_large: float
    get_median_small: float
    get_median_large: float


@pytest.fixture(scope="module")
def store():
    """Build the store once; measure both sizes before any test mutates it."""
    with tempfile.TemporaryDirectory() as tmp:
        home = Path(tmp)
        api = _load_api(home)
        previous_home = os.environ.get("HERMES_HOME")
        os.environ["HERMES_HOME"] = str(home)
        app = FastAPI()
        app.include_router(api.router)
        try:
            with TestClient(app) as client:
                names: list[str] = []

                # The first real creation doubles as the size-budget probe.
                probe_name = "load-skin-0000"
                started = time.perf_counter()
                _create(client, probe_name, 0)
                probe_ms = (time.perf_counter() - started) * 1000.0
                names.append(probe_name)
                small, large = SMALL_SIZES if probe_ms <= SLOW_CREATE_MS else REDUCED_SIZES
                print(
                    f"\nload sizes: {small}/{large}; one create: {probe_ms:.2f} ms"
                    + (" (reduced: >50 ms create)" if (small, large) == REDUCED_SIZES else "")
                )

                for i in range(1, small):
                    name = f"load-skin-{i:04d}"
                    _create(client, name, i)
                    names.append(name)

                target = names[small // 2]
                # Prime the one-shot owned-pair repair so it is not timed.
                assert client.get("/skins").status_code == 200
                list_small = _median_ms(client, "/skins")
                get_small = _median_ms(client, f"/skins/{target}")
                print(f"list median @ {small}: {list_small:.3f} ms; get: {get_small:.3f} ms")

                for i in range(small, large):
                    name = f"load-skin-{i:04d}"
                    _create(client, name, i)
                    names.append(name)

                # Same priming at the larger size; every other sample is steady state.
                assert client.get("/skins").status_code == 200
                list_large = _median_ms(client, "/skins")
                get_large = _median_ms(client, f"/skins/{target}")
                print(f"list median @ {large}: {list_large:.3f} ms; get: {get_large:.3f} ms")

                yield LoadStore(
                    client=client,
                    api=api,
                    home=home,
                    names=names,
                    small=small,
                    large=large,
                    probe_create_ms=probe_ms,
                    list_median_small=list_small,
                    list_median_large=list_large,
                    get_median_small=get_small,
                    get_median_large=get_large,
                )
        finally:
            if previous_home is None:
                os.environ.pop("HERMES_HOME", None)
            else:
                os.environ["HERMES_HOME"] = previous_home


def test_store_creation_completes_with_exact_count_and_order(store: LoadStore):
    """300 (or 150) creations land: exact count, no duplicates, deterministic order."""
    response = store.client.get("/skins")
    assert response.status_code == 200, response.text
    body = response.json()
    names = [row["name"] for row in body["skins"]]
    assert body["count"] == store.large, f"count={body['count']}, expected {store.large}"
    assert len(names) == store.large, f"{len(names)} rows for {store.large} skins"
    assert len(set(names)) == len(names), "duplicate skin names in the listing"
    assert names == sorted(names), "the listing's name order is not deterministic"
    assert set(names) == set(store.names), "created skins do not match the listing"


def test_list_does_not_grow_superlinearly(store: LoadStore):
    ratio = store.list_median_large / store.list_median_small if store.list_median_small else float("inf")
    assert ratio < RATIO_LIMIT, (
        f"LIST: {store.small} skins {store.list_median_small:.3f} ms, "
        f"{store.large} skins {store.list_median_large:.3f} ms, ratio {ratio:.2f}x "
        f"(limit {RATIO_LIMIT:g}x). Suspect: GET /skins re-reads each skin file via "
        f"_read_skin_file/_row_palettes on every request."
    )


def test_single_get_does_not_read_the_whole_store(store: LoadStore):
    ratio = store.get_median_large / store.get_median_small if store.get_median_small else float("inf")
    assert ratio < RATIO_LIMIT, (
        f"GET one: {store.small} skins {store.get_median_small:.3f} ms, "
        f"{store.large} skins {store.get_median_large:.3f} ms, ratio {ratio:.2f}x "
        f"(limit {RATIO_LIMIT:g}x). Suspect: _owned_record re-reads the full index."
    )
    fraction = store.get_median_large / store.list_median_large if store.list_median_large else float("inf")
    assert fraction < GET_LIST_FRACTION, (
        f"GET one @ {store.large}: {store.get_median_large:.3f} ms vs LIST "
        f"{store.list_median_large:.3f} ms, fraction {fraction:.3f} "
        f"(limit {GET_LIST_FRACTION:g}). Suspect: GET /skins/{{name}} walks every skin."
    )


def test_put_touches_one_skin_and_its_index_only(store: LoadStore):
    """A save must not rewrite the directory: one skin, its transports, the index.

    Since V2.3 the FIRST save also keeps that skin's first state, so it adds
    exactly one file — `_originals/<name>.yaml` — which is part of THIS skin's
    footprint. The invariant is unchanged in spirit and now sharper: the added
    set is pinned exactly, the snapshot must hold the bytes the save replaced,
    and a SECOND save may add nothing and must not disturb the first state.
    """
    target = store.names[-1]
    skin_rel = f"skins/{target}.yaml"
    original_rel = f"skins/.chroma/_originals/{target}.yaml"
    # The two derived single-mode transports are part of THIS skin's footprint
    # (the Desktop reads only `colors`); the defect this catches is a save that
    # touches somebody else's skin or every file in the store.
    expected = {
        INDEX_REL,
        skin_rel,
        f"skins/{target}-light.yaml",
        f"skins/{target}-dark.yaml",
        original_rel,
    }
    before = _snapshot(store.home)
    response = store.client.put(
        f"/skins/{target}",
        json={
            "light": {"ui_accent": "#123456", "banner_title": "#abcdef"},
            "dark": {"ui_accent": "#654321"},
        },
    )
    assert response.status_code == 200, f"PUT {target}: {response.status_code} {response.text}"
    after = _snapshot(store.home)
    changed = {path for path in before.keys() | after.keys() if before.get(path) != after.get(path)}

    unexpected = changed - expected
    assert not unexpected, (
        f"PUT rewrote {len(unexpected)} file(s) outside {target}'s footprint: "
        f"{sorted(unexpected)[:10]}"
    )
    assert INDEX_REL in changed, "the provenance index did not change"
    assert skin_rel in changed, f"the skin file for {target} did not change"

    added = set(after) - set(before)
    assert added == {original_rel}, f"the first save added {sorted(added)}"
    assert after[original_rel][1] == before[skin_rel][1], (
        "the snapshot is not the state the save replaced"
    )

    second = store.client.put(f"/skins/{target}", json={"light": {"ui_accent": "#0f0f0f"}})
    assert second.status_code == 200, second.text
    third = _snapshot(store.home)
    assert set(third) == set(after), "a second save added or removed a file in the store"
    assert third[original_rel] == after[original_rel], "a second save replaced the first state"
