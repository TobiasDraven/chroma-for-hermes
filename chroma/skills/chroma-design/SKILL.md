---
name: chroma-design
description: Design rules for agent-authored Chroma skins
---

# Chroma design — the rules a generated skin must hold to

Chroma's skins are Hermes skins: the same files the CLI and Desktop read. A skin
is not a colour list — it carries both palettes, both fonts, a pack, a category
and provenance. Design within these rules and the store will accept the result.

## The ten surfaces (v2 contract)

Both `light_colors` and `dark_colors` author all ten. Everything else derives.

| key | it decides |
|---|---|
| `background` | the floor of the room |
| `status_bar_bg` | the raised surface |
| `ui_text` | the reading ink |
| `banner_dim` | the quiet ink |
| `ui_accent` | the one colour the skin is remembered by |
| `ui_border` | the seams |
| `ui_ok` | healthy |
| `ui_warn` | caution |
| `ui_error` | failure |
| `selection_bg` | what "selected" looks like |

One accent, used sparingly. `ui_error` is the most saturated signal and is never
a second accent. A missing token is not neutral: the host merges the skin over
the default skin, so an absent key shows another theme's colour.

## WCAG floors — non-negotiable

- body text (`ui_text` on `background`): **≥ 7:1**
- secondary text (`banner_dim` on `background`): **≥ 4.5:1**
- accent (`ui_accent` on `background`): **≥ 3:1**
- accent on a secondary surface: **≥ 4.5:1**

If a seed cannot meet a floor, move lightness with hue held, and say what moved.
Never report a skin as passing without measuring the pair.

## Categories — suggest, never invent

An existing category id or title may be assigned. If nothing matches, write the
skin uncategorised and offer the closest few titles plus one proposal; create a
category only when the user accepts. A taxonomy invented silently is a shelf the
user cannot explain.

## Names

A label is human text ("Alpine Morning"); the slug is minted, never chosen —
`dracula` becomes `dracula-2`. Names that end `-light`/`-dark` belong to the
per-mode transports.
