"""chroma/palette.py — a stdlib-only OKLab/OKLCH colour engine.

Turns 2–4 seed colours into the full 43-key editable token set for both modes,
holding the WCAG floors recorded in docs/PLANS/PLAN-V2.3-AGENT-AUTHORED-THEMES.md §10.

Why this exists: the tool handler is Python, but the Desktop SDK's colour helpers
are JavaScript and cannot be imported across the process boundary. The maths is
therefore implemented here and paid for with a parity test against the SDK
(tests/fixtures/oklab-reference.mjs, tests/test_palette.py).

Reference maths — copied, not derived (see the fixture header for the full map):

  apps/desktop/src/sdk/index.ts:1932-1942   re-exports hexToOklch, maxChroma, oklchToHex
                                            from '@/themes/color'
  apps/desktop/src/sdk/index.ts:1979-1981   re-exports contrastRatio from '@hermes/shared/color'
  apps/desktop/src/themes/color.ts:84-216   linearize01/delinearize01, rgbToOklab,
                                            oklchToRgbRaw, inSrgbGamut, hexToOklch,
                                            oklchToHex, maxChroma
  apps/shared/src/color.ts:18-94            parseColor, toHex, channelLuminance,
                                            relativeLuminance, contrastRatio

OKLab matrices are Björn Ottosson's published sRGB/D65 constants
(https://bottosson.github.io/posts/oklab/). Token derivation follows
docs/THEME-PACK-CREATION.md §5 ("the other 33") and §6 (colour science).

Allowed imports: math, re, typing. Nothing from the plugin, the store, or the web.
"""

import math
import re

__all__ = [
    "hex_to_rgb", "rgb_to_hex", "relative_luminance", "contrast_ratio",
    "hex_to_oklab", "oklab_to_hex", "hex_to_oklch", "oklch_to_hex",
    "max_chroma", "derive", "derive_pair", "derive_report",
    "settle_background", "EDITABLE_KEYS",
]

# The real key set, in the order of chroma/dashboard/plugin_api.py:1594-1638.
# Duplicated as DATA (never imported) so this module stays importable in the
# admission probe, which must not pull in FastAPI (plan §3, §10).
EDITABLE_KEYS: tuple[str, ...] = (
    "background", "status_bar_bg", "completion_menu_bg", "ui_accent",
    "banner_accent", "banner_title", "ui_text", "banner_text",
    "status_bar_text", "banner_dim", "ui_border", "banner_border",
    "session_border", "completion_menu_current_bg", "completion_menu_meta_bg",
    "completion_menu_meta_current_bg", "selection_bg", "voice_status_bg",
    "ui_label", "status_bar_dim", "status_bar_strong", "session_label",
    "prompt", "shell_dollar", "ui_ok", "ui_warn", "ui_error", "ui_thinking",
    "ui_tool", "status_bar_good", "status_bar_warn", "status_bar_bad",
    "status_bar_critical", "syntax_comment", "syntax_keyword", "syntax_number",
    "syntax_string", "diff_added", "diff_added_word", "diff_removed",
    "diff_removed_word", "response_border", "input_rule",
)

_HEX_RE = re.compile(r"^#([0-9a-fA-F]{6})$")

# The desktop ink pair (apps/desktop/src/themes/color.ts:14) plus a quieter ink.
# Used as FIXED reference inks so settling is a function of (background, accent,
# mode) alone — the signature settle_background is required to have.
_INK = {"light": "#161616", "dark": "#fafafa"}
_DIM = {"light": "#4a4a4a", "dark": "#c9c9c9"}
_SIGNAL_HUE = {"ok": 145.0, "warn": 75.0, "error": 25.0}


# ─── sRGB primitives (mirror apps/shared/src/color.ts) ───────────────────────

def hex_to_rgb(value: str) -> tuple[int, int, int]:
    """Strict '#rrggbb' (case-insensitive). Anything else raises ValueError."""
    if not isinstance(value, str):
        raise ValueError(f"expected #rrggbb string, got {value!r}")
    match = _HEX_RE.fullmatch(value)
    if not match:
        raise ValueError(f"expected #rrggbb, got {value!r}")
    n = int(match.group(1), 16)
    return ((n >> 16) & 0xFF, (n >> 8) & 0xFF, n & 0xFF)


def _octet(value: float) -> int:
    """JS Math.round then clamp, as toHex's clampChannel does."""
    if not math.isfinite(value):
        return 0
    return max(0, min(255, math.floor(value + 0.5)))


def rgb_to_hex(rgb: tuple[int, int, int]) -> str:
    """Canonical lowercase '#rrggbb'."""
    r, g, b = rgb
    return "#%02x%02x%02x" % (_octet(r), _octet(g), _octet(b))


def _channel_luminance(value: int) -> float:
    c = value / 255
    # shared/color.ts:70 uses 0.03928 (WCAG 2.0 threshold), NOT OKLab's 0.04045.
    return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4


def relative_luminance(value: str) -> float:
    """WCAG relative luminance of a '#rrggbb' hex, in [0, 1]."""
    r, g, b = hex_to_rgb(value)
    return (0.2126 * _channel_luminance(r)
            + 0.7152 * _channel_luminance(g)
            + 0.0722 * _channel_luminance(b))


def contrast_ratio(a: str, b: str) -> float:
    """WCAG contrast ratio, order-independent. Floors are checked on these values."""
    la = relative_luminance(a)
    lb = relative_luminance(b)
    hi, lo = (la, lb) if la >= lb else (lb, la)
    return (hi + 0.05) / (lo + 0.05)


# ─── OKLab / OKLCH (mirror apps/desktop/src/themes/color.ts) ─────────────────

def _linearize01(c: float) -> float:
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def _delinearize01(c: float) -> float:
    return c * 12.92 if c <= 0.0031308 else 1.055 * c ** (1 / 2.4) - 0.055


def hex_to_oklab(value: str) -> tuple[float, float, float]:
    """8-bit sRGB hex -> OKLab [L, a, b] (Ottosson matrices, sRGB D65)."""
    r, g, b = hex_to_rgb(value)
    rl, gl, bl = _linearize01(r / 255), _linearize01(g / 255), _linearize01(b / 255)
    l = math.cbrt(0.4122214708 * rl + 0.5363325363 * gl + 0.0514459929 * bl)
    m = math.cbrt(0.2119034982 * rl + 0.6806995451 * gl + 0.1073969566 * bl)
    s = math.cbrt(0.0883024619 * rl + 0.2817188376 * gl + 0.6299787005 * bl)
    return (
        0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
        1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
        0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    )


def _oklab_to_oklch(lab: tuple[float, float, float]) -> tuple[float, float, float]:
    lightness, a, b = lab
    return (lightness, math.hypot(a, b),
            (math.degrees(math.atan2(b, a)) + 360) % 360)


def hex_to_oklch(value: str) -> tuple[float, float, float]:
    """8-bit sRGB hex -> OKLCH (L, C, h_degrees)."""
    return _oklab_to_oklch(hex_to_oklab(value))


def _oklch_to_rgb_raw(lightness: float, chroma: float,
                      hue: float) -> tuple[float, float, float]:
    rad = math.radians(hue)
    a = chroma * math.cos(rad)
    b = chroma * math.sin(rad)
    l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3
    m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3
    s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3
    return (
        4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    )


def _in_gamut(rgb: tuple[float, float, float]) -> bool:
    return all(-0.001 <= c <= 1.001 for c in rgb)


def oklch_to_hex(lightness: float, chroma: float, hue: float) -> str:
    """OKLCH -> '#rrggbb'. Gamut-map by binary-searching chroma; never raise."""
    raw = _oklch_to_rgb_raw(lightness, chroma, hue)
    if not _in_gamut(raw):
        lo, hi = 0.0, chroma
        for _ in range(24):
            mid = (lo + hi) / 2
            if _in_gamut(_oklch_to_rgb_raw(lightness, mid, hue)):
                lo = mid
            else:
                hi = mid
        raw = _oklch_to_rgb_raw(lightness, lo, hue)
    return rgb_to_hex(tuple(_delinearize01(c) * 255 for c in raw))


def oklab_to_hex(lab: tuple[float, float, float]) -> str:
    """OKLab -> '#rrggbb' via the same chroma-preserving gamut fit."""
    return oklch_to_hex(*_oklab_to_oklch(lab))


def max_chroma(lightness: float, hue: float) -> float:
    """Largest in-gamut chroma at (L, h), from a 20-step 0..0.4 search."""
    lo, hi = 0.0, 0.4
    for _ in range(20):
        mid = (lo + hi) / 2
        if _in_gamut(_oklch_to_rgb_raw(lightness, mid, hue)):
            lo = mid
        else:
            hi = mid
    return lo


# ─── internal helpers for derivation ─────────────────────────────────────────

def _check_mode(mode: str) -> None:
    if mode not in ("light", "dark"):
        raise ValueError(f"mode must be 'light' or 'dark', got {mode!r}")


def _check_seeds(seeds: dict) -> None:
    if not isinstance(seeds, dict):
        raise ValueError(f"seeds must be a dict, got {seeds!r}")
    for key in ("background", "accent"):
        if key not in seeds:
            raise ValueError(f"missing required seed: {key!r}")
    for key in ("background", "accent", "secondary", "foreground"):
        if key in seeds and seeds[key] is not None:
            try:
                hex_to_rgb(seeds[key])
            except ValueError as exc:
                raise ValueError(f"seed {key!r}: {exc}") from exc


def _clamp(value: float, low: float = 0.0, high: float = 1.0) -> float:
    return max(low, min(high, value))


def _mix(a: str, b: str, amount: float) -> str:
    """OKLab lerp — SDK mixOklab (themes/color.ts:266-279)."""
    la = hex_to_oklab(a)
    lb = hex_to_oklab(b)
    t = _clamp(amount)
    return oklab_to_hex(tuple(la[i] + (lb[i] - la[i]) * t for i in range(3)))


def _meets(hex_value: str, background: str, floor: float,
           surface: str | None = None, surface_floor: float = 0.0) -> bool:
    if contrast_ratio(hex_value, background) < floor:
        return False
    return surface is None or contrast_ratio(hex_value, surface) >= surface_floor


def _walk_to_contrast(lch: tuple[float, float, float], background: str,
                      floor: float, pole: float,
                      surface: str | None = None,
                      surface_floor: float = 0.0) -> str:
    """Move L toward `pole` (lightness end that raises contrast) until floors hold."""
    lightness, chroma, hue = lch
    if _meets(oklch_to_hex(*lch), background, floor, surface, surface_floor):
        return oklch_to_hex(*lch)
    # `lightness` is the failing end (checked above); `pole` always passes.
    failing, passing = lightness, pole
    for _ in range(24):
        mid = (failing + passing) / 2
        if _meets(oklch_to_hex(mid, chroma, hue), background, floor,
                  surface, surface_floor):
            passing = mid
        else:
            failing = mid
    return oklch_to_hex(passing, chroma, hue)


def _walk_toward_background(lch: tuple[float, float, float],
                            background: str, floor: float) -> str:
    """Recede L toward the background until contrast is *just* above `floor`."""
    lightness, chroma, hue = lch
    bg_l = hex_to_oklch(background)[0]
    if contrast_ratio(oklch_to_hex(*lch), background) <= floor:
        return oklch_to_hex(*lch)
    failing, passing = bg_l, lightness
    for _ in range(24):
        mid = (failing + passing) / 2
        if contrast_ratio(oklch_to_hex(mid, chroma, hue), background) >= floor:
            passing = mid
        else:
            failing = mid
    return oklch_to_hex(passing, chroma, hue)


def derived_surface(background: str, mode: str,
                    secondary: str | None = None) -> str:
    """The raised surface: background lightness stepped by a visible amount,
    with the secondary seed's hue/chroma (its lightness is not trusted)."""
    bg_l, bg_c, bg_h = hex_to_oklch(background)
    if secondary:
        _, c, h = hex_to_oklch(secondary)
    else:
        c, h = bg_c, bg_h
    step = -0.03 if mode == "light" else 0.035
    return oklch_to_hex(_clamp(bg_l + step), c, h)


def _background_holds(background: str, mode: str,
                      accent_lch: tuple[float, float, float]) -> bool:
    """Every floor the background itself is responsible for, on the ROUNDED hex."""
    if contrast_ratio(_INK[mode], background) < 7.0:
        return False
    if contrast_ratio(_DIM[mode], background) < 4.5:
        return False
    # The accent must be able to clear its own two floors once pushed to the
    # text pole; this is monotone in the background lightness, so it is safe to
    # fold into the same binary search.
    a_l, a_c, a_h = accent_lch
    pole = 0.0 if mode == "light" else 1.0
    extreme = oklch_to_hex(pole, a_c, a_h)
    surface = derived_surface(background, mode)
    return (contrast_ratio(extreme, surface) >= 4.5
            and contrast_ratio(extreme, background) >= 3.0)


def settle_background(background: str, accent: str,
                      mode: str) -> tuple[str, bool, float, float]:
    """(new_hex, moved, from_L, to_L).

    When the requested background cannot hold the floors, move its LIGHTNESS
    toward the mode's safe end (white in light, black in dark), keeping hue and
    chroma. The move is monotone, so a binary search finds the nearest L that
    holds every floor on the rounded hex.
    """
    _check_mode(mode)
    bg_hex = rgb_to_hex(hex_to_rgb(background))
    accent_lch = hex_to_oklch(rgb_to_hex(hex_to_rgb(accent)))
    from_l, chroma, hue = hex_to_oklch(bg_hex)
    if _background_holds(bg_hex, mode, accent_lch):
        return bg_hex, False, from_l, from_l
    pole = 1.0 if mode == "light" else 0.0
    # `from_l` is the failing end (checked above); the mode pole always passes.
    failing, passing = from_l, pole
    for _ in range(24):
        mid = (failing + passing) / 2
        if _background_holds(oklch_to_hex(mid, chroma, hue), mode, accent_lch):
            passing = mid
        else:
            failing = mid
    return oklch_to_hex(passing, chroma, hue), True, from_l, passing


def _signal(hue: float, base_l: float, accent_c: float,
            background: str, surface: str, mode: str) -> str:
    pole = 0.0 if mode == "light" else 1.0
    chroma = min(accent_c * 0.9, max_chroma(base_l, hue) * 0.9)
    return _walk_to_contrast((base_l, chroma, hue), background, 4.5, pole)


def _build(seeds: dict, mode: str,
           report: list[dict]) -> dict[str, str]:
    """One mode, derived from the seeds alone; appends corrections to `report`."""
    _check_mode(mode)
    _check_seeds(seeds)
    pole = 0.0 if mode == "light" else 1.0

    requested_bg = rgb_to_hex(hex_to_rgb(seeds["background"]))
    requested_accent = rgb_to_hex(hex_to_rgb(seeds["accent"]))
    background, moved, from_l, to_l = settle_background(
        requested_bg, requested_accent, mode)
    if moved:
        report.append({
            "token": "background", "requested": requested_bg,
            "delivered": background,
            "reason": (f"lightness {from_l:.4f}->{to_l:.4f} toward "
                       f"{'white' if mode == 'light' else 'black'} to hold "
                       "body/secondary/accent floors"),
        })

    secondary = seeds.get("secondary")
    surface = derived_surface(background, mode, secondary)
    if secondary is not None:
        sec_hex = rgb_to_hex(hex_to_rgb(secondary))
        if sec_hex != surface:
            report.append({
                "token": "status_bar_bg", "requested": sec_hex,
                "delivered": surface,
                "reason": "secondary seed lightness replaced by the mode's "
                          "surface step so the accent floor can hold",
            })

    # Reading ink: the foreground seed, or the mode's default ink, walked away
    # from the background until 7:1 holds on the rounded hex.
    foreground = seeds.get("foreground")
    text_seed = (rgb_to_hex(hex_to_rgb(foreground)) if foreground is not None
                 else _INK[mode])
    text_lch = hex_to_oklch(text_seed)
    text = _walk_to_contrast(text_lch, background, 7.0, pole)
    if text != text_seed:
        report.append({
            "token": "ui_text", "requested": text_seed, "delivered": text,
            "reason": "lightness moved toward the text pole to reach 7:1",
        })

    # Quiet ink: recede from the reading ink until contrast is just >= 4.5.
    dim = _walk_toward_background(hex_to_oklch(text), background, 4.5)
    if dim != text:
        report.append({
            "token": "banner_dim", "requested": text, "delivered": dim,
            "reason": "receded toward the background to reach 4.5:1",
        })

    # Accent: two floors, the secondary surface being the stricter one.
    a_l, a_c, a_h = hex_to_oklch(requested_accent)
    accent = _walk_to_contrast((a_l, a_c, a_h), background, 3.0, pole,
                               surface, 4.5)
    if accent != requested_accent:
        report.append({
            "token": "ui_accent", "requested": requested_accent,
            "delivered": accent,
            "reason": "lightness moved to reach 3:1 on background and 4.5:1 "
                      "on the secondary surface",
        })

    if mode == "light":
        signal_base = {"ok": 0.22, "warn": 0.25, "error": 0.18}
    else:
        signal_base = {"ok": 0.82, "warn": 0.86, "error": 0.76}
    signals = {
        name: _signal(_SIGNAL_HUE[name], signal_base[name], a_c,
                      background, surface, mode)
        for name in ("ok", "warn", "error")
    }
    for name, value in signals.items():
        nominal = oklch_to_hex(signal_base[name], a_c, _SIGNAL_HUE[name])
        if value != nominal:
            report.append({
                "token": f"ui_{name}", "requested": nominal, "delivered": value,
                "reason": "signal lightness walked to clear 4.5:1",
            })

    border = _mix(background, text, 0.20)
    selection_mix = 0.22 if mode == "light" else 0.30
    critical = _mix(signals["error"], text, 0.12)

    # All 43 keys, in EDITABLE_KEYS order. Derivations are docs/THEME-PACK-CREATION.md §5.
    palette: dict[str, str] = {
        "background": background,
        "status_bar_bg": surface,
        "completion_menu_bg": surface,
        "ui_accent": accent,
        "banner_accent": accent,
        "banner_title": text,
        "ui_text": text,
        "banner_text": text,
        "status_bar_text": text,
        "banner_dim": dim,
        "ui_border": border,
        "banner_border": border,
        "session_border": border,
        "completion_menu_current_bg": _mix(accent, surface, 0.18),
        "completion_menu_meta_bg": _mix(surface, text, 0.06),
        "completion_menu_meta_current_bg": _mix(accent, surface, 0.26),
        "selection_bg": _mix(accent, background, selection_mix),
        "voice_status_bg": surface,
        "ui_label": dim,
        "status_bar_dim": dim,
        "status_bar_strong": text,
        "session_label": accent,
        "prompt": text,
        "shell_dollar": accent,
        "ui_ok": signals["ok"],
        "ui_warn": signals["warn"],
        "ui_error": signals["error"],
        "ui_thinking": dim,
        "ui_tool": accent,
        "status_bar_good": signals["ok"],
        "status_bar_warn": signals["warn"],
        "status_bar_bad": signals["error"],
        "status_bar_critical": critical,
        "syntax_comment": dim,
        "syntax_keyword": accent,
        "syntax_number": _mix(accent, text, 0.14),
        "syntax_string": signals["ok"],
        "diff_added": signals["ok"],
        "diff_added_word": _mix(signals["ok"], surface, 0.45),
        "diff_removed": signals["error"],
        "diff_removed_word": _mix(signals["error"], surface, 0.45),
        "response_border": _mix(accent, surface, 0.55),
        "input_rule": accent,
    }
    if tuple(palette) != EDITABLE_KEYS:
        raise AssertionError("palette keys drifted from EDITABLE_KEYS")
    return palette


def derive(seeds: dict, mode: str) -> dict[str, str]:
    """Derive the full 43-key palette for one mode from the same seeds."""
    return _build(seeds, mode, [])


def derive_report(seeds: dict, mode: str) -> list[dict]:
    """Corrections applied in `derive`, beside the palette rather than in it."""
    report: list[dict] = []
    _build(seeds, mode, report)
    return [{"token": entry["token"], "requested": entry["requested"],
             "delivered": entry["delivered"], "reason": entry["reason"]}
            for entry in report]


def derive_pair(seeds: dict) -> dict[str, dict[str, str]]:
    """Both modes, derived independently from the same seeds — never inverted."""
    return {"light": derive(seeds, "light"), "dark": derive(seeds, "dark")}
