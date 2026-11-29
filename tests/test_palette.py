"""P1 palette engine: SDK parity, WCAG floors, completeness, determinism, refusals, boundary.

The parity test is the price of the second colour implementation (plan §10): a
mid-tone background and every derived token must agree with the Desktop SDK's
own maths, not merely look plausible in Python.
"""

from __future__ import annotations

import ast
import json
import os
import random
import re
import subprocess
import sys
from pathlib import Path

import pytest

from chroma.palette import (
    EDITABLE_KEYS, contrast_ratio, derive, derive_pair, derive_report,
    hex_to_oklch, max_chroma, oklch_to_hex, rgb_to_hex, settle_background,
)

ROOT = Path(__file__).resolve().parent.parent
FIXTURE = ROOT / "tests" / "fixtures" / "oklab-reference.mjs"
PALETTE_SRC = ROOT / "chroma" / "palette.py"
PLUGIN_API_SRC = ROOT / "chroma" / "dashboard" / "plugin_api.py"


def _editable_keys_from_source() -> tuple[str, ...]:
    """Read the 43-key contract WITHOUT importing the sibling-owned plugin_api.

    Importing it would pull FastAPI into this test and break the dependency
    probe this phase exists to respect (plan §3/§10); parsing its source keeps
    the real constant as the oracle while the boundary stays clean.
    """
    tree = ast.parse(PLUGIN_API_SRC.read_text(encoding="utf-8"))
    for node in tree.body:
        if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            if node.target.id == "EDITABLE_SKIN_KEYS" and isinstance(node.value, ast.Tuple):
                keys = tuple(
                    element.value for element in node.value.elts
                    if isinstance(element, ast.Constant) and isinstance(element.value, str)
                )
                assert len(keys) == 43, len(keys)
                return keys
    raise AssertionError("EDITABLE_SKIN_KEYS not found in plugin_api.py source")

# The Hermes-bundled node is first on PATH and --check lies about ESM (contract §1),
# so the parity path names the SYSTEM node explicitly, with a portable fallback.
SYSTEM_NODE = r"C:\Program Files\nodejs\node.exe"
if not os.path.isfile(SYSTEM_NODE):
    SYSTEM_NODE = "node"

REFERENCE_INK = "#161616"  # the fixture's fixed contrast reference
HEX_RE = re.compile(r"^#[0-9a-f]{6}$")


def _json_or_fail(raw: str, where: str = "") -> dict:
    """Parse handler output, failing with the raw text when it is not JSON.

    A bare ``json.loads`` in a test reports a decode error and hides the
    payload that caused it; this keeps the offending output in the message.
    """
    try:
        return json.loads(raw)
    except ValueError as exc:
        raise AssertionError(f"{where or 'handler'} returned non-JSON: {raw!r}") from exc


def _random_hexes(rng: random.Random, count: int) -> list[str]:
    return [rgb_to_hex((rng.randrange(256), rng.randrange(256), rng.randrange(256)))
            for _ in range(count)]


def _sdk_rows(hexes: list[str]) -> list[dict]:
    proc = subprocess.run(
        [SYSTEM_NODE, str(FIXTURE)],
        input="\n".join(hexes) + "\n",
        capture_output=True, text=True, timeout=120, check=True,
    )
    rows = [_json_or_fail(line, 'reference fixture') for line in proc.stdout.splitlines() if line.strip()]
    assert len(rows) == len(hexes), (len(rows), len(hexes))
    return rows


def _hue_delta(a: float, b: float) -> float:
    return abs((a - b + 180) % 360 - 180)


def test_parity_with_sdk():
    """200 fixed pseudo-random seeds agree with the SDK on L/C/h, hex, maxC, contrast."""
    rng = random.Random(0xC0FFEE)
    hexes = _random_hexes(rng, 200)
    rows = _sdk_rows(hexes)

    worst_l = worst_c = worst_h = worst_max_c = worst_contrast = 0.0
    hex_mismatches = 0
    for hex_value, row in zip(hexes, rows):
        lightness, chroma, hue = hex_to_oklch(hex_value)
        jl, jc, jh = (float(row["oklch"][key]) for key in ("l", "c", "h"))

        worst_l = max(worst_l, abs(lightness - jl))
        worst_c = max(worst_c, abs(chroma - jc))
        worst_h = max(worst_h, _hue_delta(hue, jh))
        worst_max_c = max(worst_max_c,
                          abs(max_chroma(lightness, hue) - float(row["maxChroma"])))
        worst_contrast = max(worst_contrast,
                             abs(contrast_ratio(hex_value, REFERENCE_INK)
                                 - float(row["contrast"])))

        # The SDK's oklchToHex and ours must land on the SAME 8-bit hex.
        python_hex = oklch_to_hex(jl, jc, jh)
        if python_hex != row["roundtrip"] or python_hex != hex_value:
            hex_mismatches += 1

    print(f"\nparity: seeds={len(hexes)} worst dL={worst_l:.3e} "
          f"dC={worst_c:.3e} dh={worst_h:.3e}deg "
          f"dMaxC={worst_max_c:.3e} dContrast={worst_contrast:.3e} "
          f"hex_mismatches={hex_mismatches}")

    assert worst_l <= 0.002
    assert worst_c <= 0.004
    assert worst_h <= 0.5
    assert hex_mismatches == 0
    assert worst_max_c <= 1e-6
    assert worst_contrast <= 1e-9


def test_floors_property():
    """1200 seeds x both modes: all four floors hold on the rounded hexes."""
    rng = random.Random(20261129)
    seeds_checked = 0
    violations: list[str] = []
    for index in range(1200):
        seeds = {
            "background": rgb_to_hex((rng.randrange(256), rng.randrange(256), rng.randrange(256))),
            "accent": rgb_to_hex((rng.randrange(256), rng.randrange(256), rng.randrange(256))),
        }
        if index % 2 == 0:
            grey = rng.randrange(256)
            seeds["secondary"] = rgb_to_hex((grey, grey, grey))
        if index % 3 == 0:
            seeds["foreground"] = rgb_to_hex((rng.randrange(256), rng.randrange(256), rng.randrange(256)))

        pair = derive_pair(seeds)
        seeds_checked += 1
        for mode in ("light", "dark"):
            palette = pair[mode]
            bg = palette["background"]
            body = contrast_ratio(palette["ui_text"], bg)
            secondary = contrast_ratio(palette["banner_dim"], bg)
            accent_bg = contrast_ratio(palette["ui_accent"], bg)
            accent_surface = contrast_ratio(palette["ui_accent"], palette["status_bar_bg"])
            if not (body >= 7.0 and secondary >= 4.5
                    and accent_bg >= 3.0 and accent_surface >= 4.5):
                violations.append(
                    f"#{index} {mode} bg={bg} body={body:.3f} dim={secondary:.3f} "
                    f"accent/bg={accent_bg:.3f} accent/surface={accent_surface:.3f}"
                )

    print(f"\nfloors: seeds={seeds_checked} modes=light,dark "
          f"derivations={seeds_checked * 2} violations={len(violations)}")
    if violations:
        print("\n".join(violations[:10]))
    assert seeds_checked >= 1000
    assert not violations


def test_completeness():
    """Every editable key is present in both modes, always, as a valid #rrggbb."""
    seeds = {"background": "#808080", "accent": "#3a6ea5",
             "secondary": "#d0d0d0", "foreground": "#1a1a1a"}
    editable_keys = _editable_keys_from_source()
    assert EDITABLE_KEYS == editable_keys
    for candidate in (seeds, {"background": "#ffffff", "accent": "#ff0000"},
                      {"background": "#000000", "accent": "#00ff80"}):
        pair = derive_pair(candidate)
        assert set(pair) == {"light", "dark"}
        for mode in ("light", "dark"):
            palette = pair[mode]
            assert tuple(palette) == editable_keys
            assert len(palette) == 43
            for key, value in palette.items():
                assert HEX_RE.fullmatch(value), f"{mode}:{key}={value!r}"
    # The palette is only str->str tokens: no report object stuffed into it.
    assert all(isinstance(key, str) and isinstance(value, str)
               for key, value in derive(seeds, "light").items())


def test_determinism():
    """Two calls, byte-identical JSON, in both modes."""
    seeds = {"background": "#5b6b7c", "accent": "#c4553a", "foreground": "#101820"}
    first = json.dumps(derive_pair(seeds), sort_keys=True, separators=(",", ":"))
    second = json.dumps(derive_pair(seeds), sort_keys=True, separators=(",", ":"))
    assert first.encode() == second.encode()
    # settle_background is part of the same deterministic contract.
    settled = settle_background("#f5f3ee", "#3a6ea5", "dark")
    assert settled == settle_background("#f5f3ee", "#3a6ea5", "dark")
    assert settled[1] is True and settled[2] > settled[3]
    assert HEX_RE.fullmatch(settled[0])


def test_report():
    """Every correction is reported beside the palette, not stuffed into it."""
    seeds = {"background": "#808080", "accent": "#3a6ea5",
             "secondary": "#d0d0d0", "foreground": "#1a1a1a"}
    for mode in ("light", "dark"):
        report = derive_report(seeds, mode)
        assert report, mode
        tokens = {entry["token"] for entry in report}
        # The two seeds that must move for a mid-tone background are always
        # reported; ink corrections appear only when that seed actually moved.
        assert {"background", "ui_accent"} <= tokens
        for entry in report:
            assert set(entry) == {"token", "requested", "delivered", "reason"}
            assert HEX_RE.fullmatch(entry["requested"]), entry
            assert HEX_RE.fullmatch(entry["delivered"]), entry
            assert entry["reason"], entry
        # The delivered values are the ones actually in the palette.
        palette = derive(seeds, mode)
        for entry in report:
            assert palette[entry["token"]] == entry["delivered"], entry


@pytest.mark.parametrize("seeds,mode,needle", [
    ({"background": "nope", "accent": "#000000"}, "light", "'nope'"),
    ({"background": "#000000", "accent": "#12345"}, "light", "'#12345'"),
    ({"background": "#000000\n", "accent": "#000000"}, "light", "'#000000\\n'"),
    ({"background": "#000000", "accent": "#000000", "secondary": "red"}, "light", "'red'"),
    ({"background": "#000000", "accent": "#000000", "foreground": 123}, "light", "123"),
    ({"accent": "#000000"}, "light", "'background'"),
    ({"background": "#000000"}, "light", "'accent'"),
    ({"background": "#000000", "accent": "#000000"}, "sepia", "'sepia'"),
])
def test_refusals(seeds, mode, needle):
    """A malformed seed or mode raises ValueError naming the offending value."""
    with pytest.raises(ValueError) as exc:
        derive(seeds, mode)
    assert needle in str(exc.value), str(exc.value)


def test_import_boundary():
    """palette.py imports only stdlib math/re/typing: no plugin_api, no fastapi."""
    tree = ast.parse(PALETTE_SRC.read_text(encoding="utf-8"))
    roots: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            roots.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            roots.add(node.module.split(".")[0])
    assert roots <= {"math", "re", "typing"}, roots
    for forbidden in ("plugin_api", "fastapi", "numpy", "chroma_store", "colour", "chroma"):
        assert forbidden not in roots

    # Independent proof: import in an isolated interpreter with site-packages
    # stripped from sys.path. The module must still load and pull in neither
    # FastAPI nor the sibling-owned plugin_api.
    code = (
        "import sys\n"
        "sys.path[:] = [p for p in sys.path if p and "
        "'site-packages' not in p and 'dist-packages' not in p] + [sys.argv[1]]\n"
        "import chroma.palette\n"
        "assert 'fastapi' not in sys.modules\n"
        "assert not any(m == 'plugin_api' or m.endswith('.plugin_api') "
        "for m in sys.modules)\n"
        "print(chroma.palette.hex_to_oklch('#ff0000')[0])\n"
    )
    proc = subprocess.run(
        [sys.executable, "-I", "-c", code, str(ROOT)],
        capture_output=True, text=True, timeout=60,
    )
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout.strip().startswith("0.6279")
