# Plan — V2.4: the feature release

**Status:** planned, not started. **Depends on:** V2.2 (`2.11.0`, categories lifecycle and a
hardened base) and V2.3 (`2.12.0`, the palette engine and the agent tools).
**Release:** `2.13.0` (label "V2.4"). The Captain's call, 2026-11-28: a **bigger** release
than normal, carrying every feature we judged worth building.

## Intent

By V2.3 a user can ask for a theme and get one. V2.4 makes the plugin worth *living in*: a
palette that can be reshaped in two moves instead of forty-three, a grid that survives a
hundred skins, and skins that arrive from where the user already lives — VS Code, a pack, a
CSS file.

## Scope, and the one thing each feature must not become

| # | Feature | Must not become |
|---|---|---|
| F1 | `/chroma` slash command | a second UI with its own state |
| F2 | Derive a full palette from seeds, in the editor | a second colour engine |
| F3 | Randomise / variations ("surprise me") | random noise that fails legibility |
| F4 | Search, filter, and a legibility badge | a client-side scan of every file |
| F5 | Bulk operations on many skins | a loop that leaves half the batch changed |
| F6 | VS Code / CSS import, completed | a parser rewrite |

## Dependencies this plan refuses to duplicate

- **`chroma/palette.py`** (V2.3 P1) — the OKLab/OKLCH + WCAG engine, and its parity test
  against the SDK helpers. F2, F3, F4 and F6 all call it. If V2.3 slips, V2.4 slips; there
  is no second engine.
- **`chroma/chroma_store.py`** (V2.3 P0) — atomic write, the ordered write-then-index
  sequence, the allocator, the `_originals` snapshot and the sweep. F5 and F6 write through
  it.
- **Post-V2.2 category lifecycle** — rename, reorder, safe delete. F5's bulk categorise
  needs a category model that can be renamed without orphaning assignments.

## F1 — `/chroma`

`ctx.register_command` (`hermes_cli/plugins_context.py:470`) with `ctx.ask_choice`
(`:439`) for a picker.

```
/chroma                      the current skin, and the count by pack
/chroma list                 names, one line each, grouped by category
/chroma <name>               apply it (the same path as the tool's action:"apply")
/chroma revert <name>        restore the original (V2.3 §7)
/chroma new <description>    hand the sentence to the agent path, unchanged
```

Rules:

1. **One code path.** Every verb calls the same function the `chroma_gallery` tool calls.
   A command that reimplements apply is a second apply, and the two will drift.
2. **`new` does not invent a pipeline.** It passes the description to the model through the
   ordinary conversation; the tool does the work. A command that builds themes itself would
   duplicate V2.3.
3. **No state.** No command stores its own "current" anything; the skin store is the state.
4. Unknown verb → one line of help, never a stack trace.

**Acceptance:** each verb exercised in a live session with a pane open and closed; `list`
truncates at a stated count with a "… and N more"; an unknown name suggests the three
closest by edit distance.

## F2 — Derive from seeds, in the editor

Today the editor is a form of 43 tokens. This replaces the form's *starting point*: give two
to four seeds, get the full set, then adjust.

```
background  ----\
accent      ----->  derive  ---->  43 tokens, both palettes, floors held
secondary   ----/                  (each correction reported, not silent)
```

**The engine question, decided.** The write is authoritative and Python. The preview is
local and instant. So: the pane derives a preview with the SDK helpers
(`apps/desktop/src/sdk/index.ts:1933-1939` — `hexToOklch`, `oklchToHex`, `contrastRatio`,
`maxChroma`) while a control is being dragged, and on save sends **the seeds**, not the
tokens, to a route that re-derives with `palette.py` and writes the result. The V2.3 parity
test is what makes those two agree; without it this feature is two engines wearing one name.

- Route: `POST /derive {background, accent, secondary?, foreground?, mode}` → 43 tokens per
  palette + `notes[]` (every correction, and why).
- The editor shows the notes in one line: *"secondary darkened to keep 4.5:1"*. Silent
  correction teaches the user nothing and hides a bug.
- Deriving is **non-destructive**: it fills the form, the user still saves. Undo (V2.3 §7)
  covers what saving does.

**Acceptance:** random seeds pass every floor in both modes; the route and the SDK agree
within tolerance on 100 random seed sets; a seed set that cannot be held at the floors is
refused with a named reason rather than shipped illegible.

## F3 — Randomise and variations

The same engine, driven by a seed generator rather than a user.

- **Randomise colours** on a card or in the editor: keep the theme's polarity and its
  character (a low-chroma skin stays quiet), rotate hue inside the floors.
- **Variations**: from one skin, produce *n* named siblings (`Alpine Morning 2`) through the
  allocator, each written through the store, each with its own transport pair.
- Bounded: one action writes at most 12 skins, and says so before it does.

**Acceptance:** 200 randomised palettes with zero floor violations; a variation batch is
all-or-nothing (a failure leaves the store as it was); the names never collide with a
shipped or user skin.

## F4 — Search, filter, legibility badge

The grid is 94 skins today and grows by agent authoring. Packs already filter; this makes the
rest findable.

- **Search:** label, name, description, pack, category — substring and token, case-folded.
- **Filters:** pack (exists), category, mode support, and **legibility**.
- **Legibility badge on the card**, and a filter for it. Data source: `palette.py` computes
  `{body, secondary, accent, worst, pass}` per skin and stores it on the index record at
  write and import time; a record without it is computed on read, once, then written back.

Rules:

1. **No file scan in the pane.** The index carries the verdict; the pane never parses YAML.
2. **The floors are V2.3's, not new ones.** One definition, one place.
3. Filter state persists like pack state does today, and a stored filter that matches
   nothing shows an empty state that says why, plus a one-click clear.

**Acceptance:** 300-skin fixture — search returns in one frame; a legibility filter returns
exactly the set the test computed independently; an old index record is upgraded once and
not rewritten on every read.

## F5 — Bulk operations

At 100+ skins, one card at a time is the bottleneck.

- Multi-select (checkbox on hover, shift-range, "select all in this filter").
- Bulk: **categorise**, **export as pack**, **delete to trash**. Not bulk *edit* — colours
  stay per-skin.
- Every bulk action is a **batch**: it plans the full list first, refuses the whole batch if
  any member is ineligible (a shipped skin cannot be deleted; a core name cannot be
  renamed), and reports per-item results. A half-applied batch is the failure mode this
  feature exists to prevent.
- Progress for a batch over 20 items, and one Undo per batch through the store's snapshots.

**Acceptance:** a 50-skin categorise where item 25 is ineligible changes **nothing**; a
delete batch moves every skin to `_trash/` with its sidecar swept; a batch interrupted by a
process kill leaves the store consistent (the ordered write, tested with a kill point).

## F6 — VS Code and CSS import, completed

Not a new parser: `vsCodeTheme` already reads a theme (`plugin.template.js:593-636`), with
`looksLikeVsCode` (`:655-664`) and `normHex` (`:442-451`). `docs/PLANS/VSCODE-MAPPING-RESEARCH.md`
maps the keys against 23 real published themes and cites the VS Code sources.

What completes it:

1. **Full output.** The parser yields eight slots; the skin needs 43 tokens. Post-process:
   the eight become the seeds, `palette.py` derives the rest. An imported theme stops being
   a thin skin and shows the default skin through it.
2. **The include-theme refusal, worded right.** `dark_plus.json` and friends carry no
   `colors` block of their own; the refusal must name the include target, not claim a syntax
   problem (already reworded once — keep it).
3. **`type` is not trusted alone.** 8 of the 23 sampled files carry no `type`
   (`VSCODE-MAPPING-RESEARCH.md` Appendix B). Infer polarity from the background's relative
   luminance when it is absent; a both-mode import is legitimate when the file has both.
4. **CSS variables** (tweakcn's shape) ride the same path: parse `--name: value`, map by the
   existing table, derive the rest.
5. **A refused import says why, in one line**, and never leaves a partial skin.

**Acceptance:** the 23-theme corpus from the research doc imports with zero illegible
output; each import writes one skin, one snapshot, one transport pair; a file that is
neither format is refused with a message that names what was expected.

## Phases

| Phase | Work | Gate before the next phase |
|---|---|---|
| P0 | `/chroma` over the existing tool functions | verbs work with the pane closed; no second apply path |
| P1 | `POST /derive` + SDK preview + notes | 100-seed parity vs the SDK, floors held |
| P2 | Randomise + variations through the allocator | 200 random palettes, zero violations; atomic batch |
| P3 | Index `legibility`, search, filters, badge | 300-skin fixture; old-index upgrade once |
| P4 | Bulk select and batch actions | the ineligible-member case changes nothing |
| P5 | VS Code / CSS completion | 23-theme corpus, no illegible output |
| P6 | Docs, CHANGELOG, `2.13.0`, catalog re-pin PR | full battery green; catalog re-pinned separately |

**Release train.** Each phase is its own commit with its own tests. One version bump at the
end, one catalog PR. A bigger release is more features, not a bigger commit — a single diff
of this size cannot be reviewed, and an unreviewed diff is not a release.

## Gates (unchanged names, re-measured)

`node --test tests/*.test.mjs`, `pytest tests/ -q`, `scripts/check-package.py`,
`scripts/check-packs.py`, `scripts/check-host-classes.py`,
`hermes plugins validate C:/DEV/hermes-theme-picker/chroma`, `rigour check --ci` with the pin
moved in the same commit. Counts are re-measured at the start of each phase, never copied
from this file.

## Risks

| Risk | Mitigation |
|---|---|
| Two colour engines drift | F2's route is authoritative; the V2.3 parity test is the guard |
| A bulk batch half-applied | plan-then-apply; ineligible member refuses the batch |
| Index schema drift | legibility computed on read once, written back, versioned on the record |
| Search that scans files | the index is the only source in the pane |
| Import writing thin skins | 43 tokens derived, not eight mapped |
| A release too big to review | one commit per phase; a stalled phase ships without the rest |

## Decisions on record

1. `/chroma` deferred from V2.3 to V2.4 (Captain, 2026-11-28).
2. Every recommended feature is in V2.4, not spread across releases (Captain, 2026-11-28).
3. The legibility **floors** are V2.3's engine rule; the **badge, the filter and the route**
   are V2.4's surface. One definition, two consumers.
