"""Property tests for the two allocators every other route depends on (lane T1).

No new dependency: stdlib ``random.Random(SEED)`` plus a hand-written corpus.
Every generated case carries an id, and every failed check prints the seed and
that case index. Run from the repo root::

    unset PYTHONPATH && python -m pytest tests/test_properties.py -q

Each test gets a fresh module load and a temp HERMES_HOME. The filesystem is
real: the allocators are checked against actual files in a temp skins dir, not
a mock. No network.

Findings recorded here (an invariant that fails is not softened):
  F1  CLOSED -- ``_slugify`` did not truncate (``"a"*65`` yielded 65 chars), so a
      300-character title minted a 300-character id. The cap now lives in
      ``_slugify_id``, which is what mints a NEW id; ``_slugify`` stays unbounded
      on purpose, because a lookup normaliser that shortens an id orphans it.
      Both halves assert over the whole corpus.
  F2  invariant 10 as literally worded cannot hold for a 64-char base: the stem
      MUST be truncated to fit the 64-char budget, so it is a PREFIX of
      ``_slugify(base)``, not a string that starts with the full slug.
  F3  invariants 9/12 as literally worded ("N calls on one state") fail for a
      pure proposal: neither allocator reserves the name it returns. With each
      returned name reserved -- what a real write does -- all ten are distinct.
"""

from __future__ import annotations

import importlib.util
import json
import os
import random
import re
import subprocess
import sys
import uuid
from pathlib import Path

import pytest
from fastapi import HTTPException

ROOT = Path(__file__).resolve().parents[1]
API_PATH = ROOT / "chroma" / "dashboard" / "plugin_api.py"


@pytest.fixture()
def fails() -> CaseFailures:
    return CaseFailures()


@pytest.fixture()
def api(tmp_path):
    """A fresh copy of the backend pinned to a temp HERMES_HOME per test."""
    home = tmp_path / "hermes-home"
    home.mkdir(parents=True, exist_ok=True)
    spec = importlib.util.spec_from_file_location(
        f"chroma_properties_{uuid.uuid4().hex}", API_PATH
    )
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    module.HERMES_HOME = home
    module._skins_dir().mkdir(parents=True, exist_ok=True)
    return module


def safe_bases(api):
    """Slugified corpus/random values the name gate actually accepts as bases."""
    bases = []
    for case_id, value in CASES:
        base = api._slugify(value)
        if not base or len(base) > MAX_CHARS:
            continue
        try:
            api._guard_name(base, field="probe")
        except HTTPException:
            continue  # reserved / core / derived name: refused by design
        bases.append((case_id, base))
    return bases


from tests.property_cases import (  # noqa: E402 - after sys.path is set by pytest
    CASES,
    CORPUS,
    CaseFailures,
    MAX_CHARS,
    SEED,
    SLUG_RE,
    TOTAL_CASES,
    parse_json,
)

# --- _slugify ----------------------------------------------------------------

def test_slugify_idempotent(api, fails):
    for case_id, value in CASES:
        once = api._slugify(value)
        twice = api._slugify(once)
        fails.check(twice == once, case_id, value, f"idempotence: {once!r} -> {twice!r}")
    assert not fails.items, fails.report()

def test_slugify_alphabet(api, fails):
    for case_id, value in CASES:
        result = api._slugify(value)
        fails.check(
            result == "" or bool(SLUG_RE.fullmatch(result)),
            case_id,
            value,
            f"alphabet: {result!r}",
        )
    assert not fails.items, fails.report()

def test_slugify_bounded_when_input_fits(api, fails):
    """The achievable half of invariant 3: inputs that fit cannot expand."""
    for case_id, value in CASES:
        if len(value) > MAX_CHARS:
            continue
        result = api._slugify(value)
        fails.check(len(result) <= MAX_CHARS, case_id, value, f"length={len(result)}")
    assert not fails.items, fails.report()

def test_slugify_id_is_bounded_over_the_whole_corpus(api, fails):
    """Invariant 3, moved to the function that MINTS an id -- F1 is CLOSED there.

    `_slugify` is deliberately unbounded now (it normalises ids that already
    exist), so the cap lives in `_slugify_id`. Asserting it on the wrong function
    would have been a test that passes on broken code.
    """
    for case_id, value in CASES:
        result = api._slugify_id(value)
        fails.check(len(result) <= MAX_CHARS, case_id, value, f"length={len(result)}")
        fails.check(
            result == "" or bool(SLUG_RE.fullmatch(result)),
            case_id,
            value,
            f"truncation must not leave a trailing hyphen: {result!r}",
        )
    assert not fails.items, fails.report()

def test_slugify_itself_never_truncates_so_lookups_survive(api, fails):
    """The complement, and the reason the cap moved: an id minted before the cap
    must still normalise to itself, or no route can address it."""
    long_value = "x" * (MAX_CHARS + 6)
    fails.check(
        api._slugify(long_value) == long_value,
        "long",
        long_value,
        "_slugify truncated a lookup normaliser",
    )
    assert not fails.items, fails.report()

def test_slugify_deterministic_same_interpreter(api, fails):
    for case_id, value in CASES:
        fails.check(
            api._slugify(value) == api._slugify(value),
            case_id,
            value,
            "two calls in one interpreter differed",
        )
    assert not fails.items, fails.report()

def test_slugify_deterministic_fresh_interpreter(api, fails, tmp_path):
    """Invariant 4 across processes, with PYTHONPATH removed for the child.

    The payload travels on STDIN, parsed by `json.load`, so a malformed payload
    fails inside the child and surfaces through `stderr` on the assertion below
    rather than being swallowed by a parent-side parse.
    """
    payload = tmp_path / "values.txt"
    payload.write_text(repr([value for _, value in CASES]), encoding="utf-8")
    script = (
        "import ast, importlib.util, json, sys\n"
        "from pathlib import Path\n"
        "spec = importlib.util.spec_from_file_location('chroma_prop_child', sys.argv[1])\n"
        "m = importlib.util.module_from_spec(spec)\n"
        "sys.modules[spec.name] = m\n"
        "spec.loader.exec_module(m)\n"
        # The encoding is explicit on both ends. Reading STDIN as text would use
        # the console codec: on a Windows runner that is cp1252, and the payload
        # arrives mangled with a UnicodeEncodeError at compile time (it did).
        "values = ast.literal_eval(Path(sys.argv[2]).read_text(encoding='utf-8'))\n"
        "print(json.dumps([m._slugify(v) for v in values]))\n"
    )
    env = {key: val for key, val in os.environ.items() if key != "PYTHONPATH"}
    env["HERMES_HOME"] = str(tmp_path / "child-home")
    env["PYTHONIOENCODING"] = "utf-8"  # the child's stdout must not depend on the OS locale
    child = subprocess.run(
        [sys.executable, "-c", script, str(API_PATH), str(payload)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=env,
        timeout=60,
    )
    assert child.returncode == 0, f"fresh interpreter failed: {child.stderr}"
    produced = parse_json(child.stdout.strip().splitlines()[-1], "the child's stdout")
    assert len(produced) == TOTAL_CASES
    for (case_id, value), expected in zip(CASES, produced):
        fails.check(
            api._slugify(value) == expected,
            case_id,
            value,
            f"fresh-interpreter mismatch: {expected!r}",
        )
    assert not fails.items, fails.report()

def test_slugify_total_function(api, fails):
    """Fallback branch: empty / symbol-only / control-only inputs yield ''."""
    probes = (
        ("empty", ""),
        ("symbols-only", "!!!///---___###"),
        ("controls", "\x00\x01\t\n\r"),
        ("long-300", "a" * 300),
    )
    for case_id, value in probes:
        try:
            result = api._slugify(value)
        except Exception as exc:
            print(f"PROPERTY FAIL seed={SEED} case={case_id} raised {exc!r}")
            raise
        fails.check(isinstance(result, str), case_id, value, "must return a str, never raise")
        if case_id != "long-300":
            fails.check(result == "", case_id, value, f"fallback branch: {result!r}")
    assert not fails.items, fails.report()

# --- _free_slug --------------------------------------------------------------

def test_free_slug_passes_guard_and_length(api, fails):
    bases = safe_bases(api)
    fails.check(len(bases) >= 100, "setup", None, f"only {len(bases)} usable bases")
    skins = api._skins_dir()
    for case_id, base in bases:
        result = api._free_slug(base, skins, {})
        fails.check(len(result) <= MAX_CHARS, case_id, base, f"length={len(result)}")
        fails.check(
            api._guard_name(result, field="result") == result,
            case_id,
            base,
            f"guard refused its own proposal: {result!r}",
        )
    assert not fails.items, fails.report()

def test_free_slug_never_derived(api, fails):
    skins = api._skins_dir()
    for case_id, base in safe_bases(api):
        result = api._free_slug(base, skins, {})
        fails.check(
            not result.endswith(("-light", "-dark")),
            case_id,
            base,
            f"R3 violation: {result!r}",
        )
        try:
            api._refuse_derived_name(result, "result")
        except HTTPException as exc:
            fails.check(False, case_id, base, f"derived gate refused {result!r}: {exc}")
    assert not fails.items, fails.report()

def test_free_slug_avoids_index_and_disk(api, fails):
    skins = api._skins_dir()
    for case_id, base in safe_bases(api):
        case_dir = skins / f"case-{case_id.replace('[', '_').replace(']', '_')}"
        case_dir.mkdir(parents=True, exist_ok=True)
        index = {f"{base}-2": {}, f"{base}-3": {}}
        (case_dir / f"{base}-4.yaml").write_text("name: x\n", encoding="utf-8")
        result = api._free_slug(base, case_dir, index)
        fails.check(result not in index, case_id, base, f"index collision: {result!r}")
        fails.check(
            not (case_dir / f"{result}.yaml").exists(),
            case_id,
            base,
            f"disk collision: {result!r}",
        )
    assert not fails.items, fails.report()

def test_free_slug_stem_matches_slug_when_untruncated(api, fails):
    for case_id, base in safe_bases(api):
        if len(base) >= MAX_CHARS:
            continue  # truncation is covered by the two dedicated tests below
        result = api._free_slug(base, api._skins_dir(), {})
        stem = result.rsplit("-", 1)[0]
        fails.check(
            stem == api._slugify(base),
            case_id,
            base,
            f"stem {stem!r} is not the requested slug {api._slugify(base)!r}",
        )
    assert not fails.items, fails.report()

def test_free_slug_stem_is_prefix_of_slug_when_truncated(api, fails):
    """The achievable form of invariant 10 under the 64-char budget."""
    base = "a" * MAX_CHARS
    result = api._free_slug(base, api._skins_dir(), {})
    stem = result.rsplit("-", 1)[0]
    fails.check(len(result) <= MAX_CHARS, "long-base", base, f"length={len(result)}")
    fails.check(
        api._slugify(base).startswith(stem),
        "long-base",
        base,
        f"stem {stem!r} is not a prefix of the requested slug",
    )
    assert not fails.items, fails.report()

@pytest.mark.xfail(
    strict=True,
    reason="F2: invariant 10 literal wording conflicts with the 64-char cap",
)
def test_free_slug_stem_startswith_full_slug_for_long_base(api, fails):
    base = "a" * MAX_CHARS
    result = api._free_slug(base, api._skins_dir(), {})
    stem = result.rsplit("-", 1)[0]
    fails.check(
        stem.startswith(api._slugify(base)),
        "long-base-literal-10",
        base,
        f"stem={stem!r} slug={api._slugify(base)!r}",
    )
    assert not fails.items, fails.report()

def test_free_slug_ten_distinct_with_reservation(api, fails):
    """Invariant 9 over one store: each returned name is taken before the next call."""
    skins = api._skins_dir()
    index = {}
    results = []
    for _ in range(10):
        result = api._free_slug("brand", skins, index)
        results.append(result)
        index[result] = {}
        (skins / f"{result}.yaml").write_text(f"name: {result}\n", encoding="utf-8")
    fails.check(len(set(results)) == 10, "reservation-loop", "brand", f"duplicates: {results}")
    assert not fails.items, fails.report()

@pytest.mark.xfail(
    strict=True,
    reason="F3: _free_slug is a deterministic proposal; without reservation it repeats",
)
def test_free_slug_ten_calls_unmodified_state_are_distinct(api, fails):
    """Invariant 9 read literally: no reservation between the ten calls."""
    skins = api._skins_dir()
    index = {}
    results = [api._free_slug("brand", skins, index) for _ in range(10)]
    fails.check(len(set(results)) == 10, "literal-invariant-9", "brand", f"results: {results}")
    assert not fails.items, fails.report()

# --- _free_duplicate_name ----------------------------------------------------

@pytest.mark.parametrize("taken", [False, True], ids=["free", "taken"])
@pytest.mark.parametrize("size", [64, 65])
def test_free_duplicate_name_bounded_64(api, fails, size, taken):
    """Invariant 11: the suffix is inside the budget, not appended after it."""
    base = "a" * size
    index = {base: {}} if taken else {}
    if taken:
        (api._skins_dir() / f"{base}.yaml").write_text("name: x\n", encoding="utf-8")
    result, _renamed = api._free_duplicate_name(base, index, api._skins_dir())
    fails.check(
        len(result) <= MAX_CHARS,
        f"size={size},taken={taken}",
        base,
        f"length={len(result)} result={result!r}",
    )
    assert not fails.items, fails.report()

def test_free_duplicate_differs_when_taken_and_ten_distinct(api, fails):
    """Invariant 12 over one store: each granted name is reserved before the next call."""
    skins = api._skins_dir()
    index = {"brand": {}}
    (skins / "brand.yaml").write_text("name: brand\n", encoding="utf-8")
    results = []
    for _ in range(10):
        result, _renamed = api._free_duplicate_name("brand", index, skins)
        fails.check(result != "brand", "taken-base", "brand", "returned the taken base")
        results.append(result)
        index[result] = {}
        (skins / f"{result}.yaml").write_text(f"name: {result}\n", encoding="utf-8")
    fails.check(len(set(results)) == 10, "ten-distinct", "brand", f"duplicates: {results}")
    assert not fails.items, fails.report()

@pytest.mark.xfail(
    strict=True,
    reason="F3: _free_duplicate_name is a pure allocator; without reservation it repeats",
)
def test_free_duplicate_ten_calls_unmodified_state_are_distinct(api, fails):
    """Invariant 12 read literally: no reservation between the ten calls."""
    skins = api._skins_dir()
    index = {"brand": {}}
    (skins / "brand.yaml").write_text("name: brand\n", encoding="utf-8")
    results = [api._free_duplicate_name("brand", index, skins)[0] for _ in range(10)]
    fails.check(len(set(results)) == 10, "literal-invariant-12", "brand", f"results: {results}")
    assert not fails.items, fails.report()

# --- both allocators, adversarial corpus as raw bases ------------------------

def test_allocators_return_guarded_names_or_clean_refusals(api, fails):
    """Every adversarial base: a guarded name, or an HTTPException -- never a 500.

    An over-long base is not a refusal: both allocators truncate it to fit, so
    the universal property is about the RESULT, not about the base passing the
    same gate a user-entered name must pass.
    """
    skins = api._skins_dir()
    for case_id, base in CASES[: len(CORPUS)]:
        for label, allocate in (
            ("_free_slug", lambda b=base: api._free_slug(b, skins, {})),
            ("_free_duplicate_name", lambda b=base: api._free_duplicate_name(b, {}, skins)[0]),
        ):
            try:
                result = allocate()
            except HTTPException:
                continue  # the name gate refused: an honest 400/409
            except Exception as exc:
                fails.check(
                    False,
                    case_id,
                    base,
                    f"{label} raised {type(exc).__name__}: {exc}",
                )
                continue
            fails.check(isinstance(result, str), case_id, base, f"{label} non-str result")
            fails.check(len(result) <= MAX_CHARS, case_id, base, f"{label} length={len(result)}")
            try:
                api._guard_name(result, field="result")
            except HTTPException as exc:
                fails.check(
                    False,
                    case_id,
                    base,
                    f"{label} returned a name the guard refuses: {result!r} ({exc})",
                )
    assert not fails.items, fails.report()

@pytest.mark.parametrize("size", [65, 300])
def test_allocators_truncate_overlong_bases(api, fails, size):
    """Both allocators repair an over-long base by truncation to the budget."""
    base = "a" * size
    for label, allocate in (
        ("_free_slug", lambda: api._free_slug(base, api._skins_dir(), {})),
        ("_free_duplicate_name", lambda: api._free_duplicate_name(base, {}, api._skins_dir())[0]),
    ):
        result = allocate()
        stem = result.rsplit("-", 1)[0]
        fails.check(len(result) <= MAX_CHARS, f"overlong-{size}", base, f"{label} length={len(result)}")
        fails.check(
            api._slugify(base).startswith(stem),
            f"overlong-{size}",
            base,
            f"{label} stem {stem!r} is not a prefix of the requested slug",
        )
    assert not fails.items, fails.report()
