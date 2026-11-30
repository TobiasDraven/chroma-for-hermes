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

## Seeds in, record out

`chroma_theme` takes seeds — `background` and `accent`, optionally `secondary` and
`foreground` — and returns a written skin: both palettes derived to the floors above,
the fonts, pack, energy and provenance, plus a `corrections` list naming every role
whose lightness had to move and why. You do not author 43 tokens by hand and you do
not pick a filename: the slug is minted from the label and the file's `name` always
equals its stem. A `category` that matches an existing title or id is assigned; one
that matches nothing is never created — the skin is written uncategorised and the
result carries `category_suggestion`. `in_place: true` with a `base` restyles that
skin and snapshots the original once, before the first change, so `revert` has
somewhere to return to.

Refusals are JSON, never a crash, and each names the field at fault: `invalid_hex`
(a seed is not `#rrggbb`), `invalid_name` (empty, unsafe or over 64 characters),
`invalid_argument` (a bad `pack`, `mode`, `energy` or flag — `core` is the built-in
catalogue and is never assignable), `unknown_base` (`base` names no skin),
`in_place_without_base`, `palette_floor_unreachable` (the named token cannot hold its
floor for these seeds), `store_unavailable` (no readable skins directory) and
`internal_error` (anything unexpected; the message carries the exception class).
Read the refusal, fix that field, call again — do not retry unchanged.

`apply` defaults to true: a successful call records the delivery in the pending sidecar
and nudges the session, then reports the honest outcome in `delivery` — `emitted` (a live
viewer took the frame), `pending` (recorded; nobody has taken it yet) or `no_session` (this
process holds no plugin context to emit through). `applied` stays false in every case:
only the pane's ack sets it, and the skin is on disk either way.

The sidecar is `<skins>/.chroma/pending.json`, keyed by profile; pending is
not a renderer storage key. The event is `plugin.chroma.skins.changed`. The
pane drains pending on mount, acks only after a paint that did not fail
(a refused paint stays pending), and leaves an unseen badge on a live
delivery until the user looks at it — with a header indicator when the card
is off screen. `applied` never becomes true from a tool call.

## Browsing and applying (chroma_gallery)

`chroma_gallery` works the existing store; it never writes a skin of its own.

- `list` returns `name`, `label`, `category` and `pack`; filter by `pack` and
  `category`, cap with `limit` (1..200).
- `categories` returns each shelf with its id, title and skin count.
- `apply` hands the skin to the host — Chroma paints nothing itself.
- `revert` restores the first-edit snapshot and re-registers the restored
  identity; a skin with no snapshot is refused by name. The pane offers Revert
  only for records with `source == 'agent'`.

Deletion is not available from the tool: open the Chroma pane to delete a skin.
