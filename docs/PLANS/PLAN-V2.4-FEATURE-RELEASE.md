# Plan — V2.4: the feature release

**Status:** planned, not started. **Depends on:** V2.2 (`2.11.0`, categories lifecycle and a
hardened base) and V2.3 (`2.12.0`, the palette engine and the agent tools).
**Release:** `2.13.0` (label "V2.4"). The Captain's call, 2026-11-28: a **bigger** release
than normal, carrying every feature we judged worth building.

**Revised 2026-11-28 (second pass)** after four research scouts — host delta, official docs,
a full inventory of the shipped tree, and prior art. The inventory proved parts of the first
draft wrong; §Corrections lists every change. Read that section before the features.

**Revised 2026-11-29 (third pass):** the Captain committed **F7, F8 and F9**, and the release
is cut into **five phases** so each lands reviewable. F9 absorbs two entries the roadmap had
parked (`CHROMA-ROADMAP.md:237-265`: tint/value adjustment, and accent-picker interop) — see
the numbering note under the scope table.

## Intent

By V2.3 a user can ask for a theme and get one. V2.4 makes the plugin worth *living in*: a
palette that can be reshaped in two moves instead of forty-three, a grid that survives a
hundred skins, and skins that arrive from where the user already lives — VS Code, a pack, a
CSS file.

## Corrections from the inventory (2026-11-28)

Verified in `chroma/desktop/plugin.template.js` before this revision was written.

| First draft said | The tree says | Change |
|---|---|---|
| "Search and filter" is a new feature | `SearchField` is imported at `:39` and used at `:6539`; `filtered` (`:5839`) matches name, label and description. Pack chips and three grouping lenses exist. | F4 drops search. It adds **category, mode and legibility** filters, which do not exist. |
| "We have no contrast checking anywhere" | `contrastRatio` `:238`, `ensureContrast` `:248`, `ContrastChip` `:4203`, `contrastReadout` `:4120`, and a CI job that measures every painted pair (`.github/workflows/ci.yml:129-204`) | The maths exists. The gap is **no runtime enforcement** on a user edit or an import, and no card-level verdict. F4 keeps the badge; the earlier claim is retracted. |
| F2 starts from nothing | `skinSeeds` `:363`, `skinPalette` `:372`, `oklchToHex` `:271` already map seeds to roles; `hexToOklch` and `maxChroma` (`docs/TASKS.md:13`) are the missing pieces | F2 is a **control and a route**, not a new mapper. |
| F6 is "VS Code / CSS import" | Five importers already ship: `tweakcnToDesktopTheme` `:648`, `windowsTerminalTheme` `:761`, `base16Theme` `:801`, `vsCodeTheme` `:921`, dispatching `parseImportedTheme` `:1013` | F6 is **importer fidelity and a file picker** — imports are paste-only (`pickOpenPath` never used). |
| Bulk operations are missing entirely | "Export all" (`:6513`) and "save this filter as a pack" (`:6409`) exist; there is **no selection model** (`ThemeCard` `:5009`) | F5 stands, scoped to select → categorise / delete / export. |

**All nine features are committed** (Captain, 2026-11-29). F7 and F8 come from the prior-art
scout; F9 from `docs/TASKS.md:13-14` and `CHROMA-ROADMAP.md:237-265`, where both halves sat
waiting on a decision this plan now records.

**Numbering note, to stop a real confusion:** this plan's **F8** is *image → palette*. The
roadmap's **F8** was *tint/value/brightness* and its **F9** was *accent-picker interop*. Both
of those are this plan's **F9**. When these two documents are read together, the plan's
number wins and the roadmap entry is cited by name.

## Scope, and the one thing each feature must not become

| # | Feature | Must not become |
|---|---|---|
| F1 | `/chroma` slash command | a second apply path |
| F2 | Derive a full palette from seeds, in the editor | a second colour engine |
| F3 | Randomise / variations ("surprise me") | noise that fails legibility |
| F4 | Category, mode and legibility filters, plus a card badge | a client-side scan of every file |
| F5 | Bulk operations on many skins | a loop that leaves half the batch changed |
| F6 | Importer fidelity, and a file picker | a parser rewrite |
| F7 | A share card, and a link that reproduces a skin | a hosted service |
| F8 | Image → palette import | a colour-quantiser project |
| F9 | Tint/value controls, and accent-picker precedence | two writers of one appearance |

## Dependencies this plan refuses to duplicate

- **`chroma/palette.py`** (V2.3 P1) — the OKLab/OKLCH + WCAG engine, and its parity test
  against the SDK helpers. F2, F3, F4 and F8 call it. If V2.3 slips, V2.4 slips; there is no
  second engine.
- **`chroma/chroma_store.py`** (V2.3 P0) — atomic write, the ordered write-then-index
  sequence, the allocator, the `_originals` snapshot and the sweep. F5, F6 and F8 write
  through it.
- **Post-V2.2 category lifecycle** — rename, reorder, safe delete. F5's bulk categorise
  needs a category model that can be renamed without orphaning assignments.
- **The existing seed→role map** — `skinSeeds` and `skinPalette` stay the single mapper.

## F1 — `/chroma`

`ctx.register_command(name, handler, description="", args_hint="")`
(`hermes_cli/plugins_context.py:470`) with `ctx.ask_choice` (`:439`) for a picker.

```
/chroma                      the current skin, and the count by pack
/chroma list                 names, one line each, grouped by category
/chroma <name>               apply it (the same path as the tool's action:"apply")
/chroma revert <name>        restore the original (V2.3 §7)
/chroma new <description>    hand the sentence to the agent path, unchanged
```

Rules the official docs impose on a command handler
(`/docs/developer-guide/plugins`, C2–C5):

1. **One code path.** Every verb calls the same function `chroma_gallery` calls. A command
   that reimplements apply is a second apply, and the two will drift.
2. **Return the text.** `print()` writes to the gateway's stdout and the user never sees it.
3. **The handler runs in the gateway process**, not the user's terminal — resolve a path with
   `agent.runtime_cwd.resolve_agent_cwd()`, never `os.getcwd()`.
4. **Built-in names win:** a conflicting name is rejected silently with a log line. Verify the
   command exists rather than assuming it registered.
5. **`new` does not invent a pipeline.** It passes the description to the model; the tool does
   the work.
6. No state of its own; the skin store is the state. Unknown verb → one line of help.

**Acceptance:** each verb exercised in a live session with a pane open and closed; `list`
truncates at a stated count with a "… and N more"; an unknown name suggests the three
closest by edit distance.

## F2 — Derive from seeds, in the editor

The editor is 36 labelled rows over 43 tokens. This replaces the form's *starting point*.

```
background  ----\
accent      ----->  derive  ---->  43 tokens, both palettes, floors held
secondary   ----/                  (each correction reported, not silent)
```

**What exists:** `skinSeeds` (`:363`) and `skinPalette` (`:372`) already map a few seeds onto
the role list, and `oklchToHex` (`:271`) does the conversion. **What is missing:**
`hexToOklch` and `maxChroma` (named in `docs/TASKS.md:13`), and any control that calls them.

**The engine question, decided.** The write is authoritative and Python. The preview is
local and instant. So: the pane derives a preview with the SDK helpers
(`apps/desktop/src/sdk/index.ts:1933-1939` — `hexToOklch`, `oklchToHex`, `contrastRatio`,
`maxChroma`) while a control is dragged, and on save sends **the seeds**, not the tokens, to
a route that re-derives with `palette.py` and writes the result. The V2.3 parity test is what
makes those two agree; without it this feature is two engines wearing one name.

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

## F4 — Filters and a legibility badge

Search exists and is not rebuilt. This adds what does not exist: **filter by category**, **by
mode support**, and **by legibility**, plus a verdict on the card.

- **The verdict's source:** `palette.py` computes `{body, secondary, accent, worst, pass}` per
  skin at write and import time and stores it on the index record. A record without it is
  computed on read, once, then written back.
- **The floors are V2.3's, and CI's** (`ci.yml:129-204`) — one definition, three consumers.
- **The runtime gap this closes:** today a low-contrast edit or import saves silently and only
  the editor's chip disagrees. V2.4 warns on the card and in the import result.
- Filter state persists like pack state does today; a stored filter that matches nothing shows
  an empty state that says why, plus a one-click clear.

**Acceptance:** 300-skin fixture — a filter returns in one frame; the legibility set matches a
set computed independently; an old index record is upgraded once and not rewritten per read.

## F5 — Bulk operations

At 100+ skins, one card at a time is the bottleneck.

- Multi-select: checkbox on hover, shift-range, "select all in this filter".
- Bulk: **categorise**, **export as pack**, **delete to trash**. Not bulk *edit*.
- Every action is a **batch**: plan the full list, refuse the whole batch if any member is
  ineligible (a shipped skin cannot be deleted; a core name cannot be renamed), report
  per-item results. A half-applied batch is the failure this feature exists to prevent.
- Progress over 20 items, and one Undo per batch through the store's snapshots.
- Reuse, do not rebuild: "Export all" (`:6513`) and "save filter as pack" (`:6409`) already
  prove the export path.

**Acceptance:** a 50-skin categorise with item 25 ineligible changes **nothing**; a delete
batch moves every skin to `_trash/` with its sidecar swept; a batch killed mid-run leaves the
store consistent.

## F6 — Importer fidelity, and a file picker

Five importers ship. Two gaps make them thin.

1. **Eight slots, not 43.** `vsCodeTheme` (`:921`) maps a handful of keys; the skin needs the
   full editable set, so the rest shows the *default* skin through the new theme.
   Post-process: the parsed slots become seeds, `palette.py` derives the rest.
2. **Paste only.** `os.pickOpenPath` exists and is never used. Add "Import a file…" beside the
   paste bar, accepting the same formats the dispatcher already recognises.

Also: keep the include-theme refusal worded as it now is (it names the include target);
infer polarity from relative luminance when `type` is absent (8 of 23 sampled files carry
none, `docs/PLANS/VSCODE-MAPPING-RESEARCH.md` Appendix B); refuse an unknown format in one
line without writing a partial skin.

**Acceptance:** the 23-theme corpus from the research doc imports with zero illegible output;
each import writes one skin, one snapshot, one transport pair; a refused file leaves the store
byte-identical.

## F7 — Share card and a reproducing link

Prior-art scout, 2026-11-28: tweakcn ships a share dialog and a generated OG image
(`share-dialog.tsx`, `opengraph-image.tsx`); Chroma has neither, and has no screenshot path.

- **Share card:** render a skin's card to an image (canvas from the palette and label, no
  network), save through `os.pickSavePath` — the path `saveTextFile` already uses (`:2359`).
- **Reproducing link:** the skin as a compact, versioned payload the recipient pastes into the
  import bar. **No hosting and no remote fetch** — the catalog forbids sending the session
  token to another origin, and a link that needs a server is a service, not a feature.

**Acceptance:** a card renders at 2× for six skins including a light-only and a both; a link
round-trips through the import path to a byte-identical skin; a truncated payload is refused
with a named reason.

## F8 — Image → palette import

Prior-art scout: bypedroneres' media app derives a palette from an image (`app.js:113-232`).

- Drop or pick an image, quantise to 5–8 dominant colours (small median-cut over a downscaled
  canvas — client side, no dependency), show the swatches, let the user pick two to four as
  seeds, then F2 derives the skin.
- **Not** a pixel-matching feature: the image gives seeds, the engine gives a legible theme.

**Acceptance:** 20 varied images produce a legible palette from the suggested seeds; a 1×1
image and a transparent PNG are refused with named reasons, not a crash.

## F9 — Tint, value and brightness, and accent-picker precedence

Two entries the roadmap parked (`CHROMA-ROADMAP.md:237-265`), now one feature because they
answer the same question: *who owns the appearance when two things want to change it?*

**Why it matters:** "this one, but warmer" is the most common reaction to a palette, and today
the answer is export, hand-edit, re-import.

### F9a — Adjust a skin

- Three controls on the open skin: **hue rotation** (tint), **value** (lightness), **brightness**
  (chroma). Work in OKLCH so the three stay separable, then re-check `contrastRatio` on the
  pairs that carry meaning (text on background, accent on chrome) and report any correction.
- **The persistence decision, recorded:** an adjustment **creates a new owned skin**, through
  the allocator, named from the source (`Alpine Morning (warm)`). It is **not** scratch state.
  Reasons: work that vanishes on reload is not a feature; the allocator, rename, export and
  trash already exist for owned skins; and a catalogue skin must never be mutated in place.
  The source skin is recorded in `provenance.base` so the lineage is visible and revertible.
- This is F2's engine with a different input: the *current* palette plus a delta, rather than
  seeds. One code path, one set of floors.

### F9b — Precedence against an accent override

`setAccentOverride(hex)` tints the *active* theme instead of replacing it, and is deliberately
not persisted — the official accent-picker plugin clears it in `onDispose`. Two writers of one
appearance is the bug class this project keeps re-learning.

**The rule, recorded:**

1. **A skin apply is a whole-appearance write.** Chroma clears **any override it set** before
   and after applying, and persists none. An override never outlives the action that set it.
2. **Another plugin's override is never written or cleared by us.** If one is present, the
   editor shows a one-line notice — *"tinted by another plugin"* — so a user who applies a skin
   and sees different colours knows why. Reading `$accentOverride` is allowed; writing it is
   not.
3. **Chroma's own tint preview** (the F9a sliders' live view) uses the same override, and
   clears it on close, on cancel, and on dispose. The editor is the only place it is set.
4. **Test, not prose:** apply with an override set → override gone; dispose mid-preview →
   override gone; a foreign override present → untouched, and the notice shown.

**Not in scope:** driving the accent-picker plugin's internals. Every contact goes through the
shared SDK surface, or does not happen.

## Documented surfaces we do not use, and the one that matters most

Verified against `/docs/developer-guide/desktop-plugin-sdk`. Chroma registers `THEMES_AREA`,
`ROUTES_AREA`, `SIDEBAR_NAV_AREA`, `PALETTE_AREA`, `STATUSBAR_AREAS.right` and `ctx.storage`.

| Surface | Why it matters to a theme plugin |
|---|---|
| `APPEARANCE_AREAS.extra` | The sanctioned home for theme settings, at the end of **Settings → Appearance**. It is the seam for what a plugin used to inject into that page. |
| `setAccentOverride(hex)` | Tints the *active* theme instead of replacing it — the honest answer to "recolour only buttons and links". F9's interop. |
| `ctx.os.notify` | A native notification when a batch finishes or an agent skin lands. |
| `SESSION_ROW_AREAS` | A colour swatch on a session row — cheap, and it makes the active skin legible at a glance. |
| `KEYBINDS_AREA` | Rebindable shortcuts for the pane and the randomiser. Nothing today (`grep KEYBINDS_AREA` → 0). |
| `TRANSCRIPT_DIRECTIVE_AREA` | `::chroma{...}` inline in a message. `CHROMA-ROADMAP.md:522-541` already proposes it — **it competes with F1**, and the command is the smaller answer. |
| `COMPOSER_AREAS`, `TITLEBAR_AREAS`, `TOOL_MEDIA_RENDERER_AREA` | No fit for a theme plugin. Named so nobody proposes them again. |

## Host and doc requirements this release must satisfy

From the official plugin docs (2026-11-28) and the host tree at `8fc0374` (tag `v0.23.4`;
`v0.23.5` = `a428f53` released 2026-11-28):

1. **A tool handler never raises.** It returns a JSON string, success or error, and accepts
   `**kwargs` — Hermes injects `session_id`, `conversation_id` and others and forwards only
   the names in the signature.
2. **Feature-detect plugin RPC.** An owner that serves plugin methods lists `plugin-rpc-v1` in
   `runtime.describe`'s `capabilities`. V2.3 relies on `emit_to_session`; the always-written
   pending sidecar is what makes its absence survivable.
3. **Module evaluation has a 10-second deadline.** A top-level `await` that never settles fails
   the load as `import timed out`. Do any waiting inside `register()`.
4. **No `document.body` MutationObserver, no `eval`, no `import()` beyond the three specifiers,
   no reading `data-slot`/`data-testid` to restyle core UI** (catalog rule 8). The template has
   one hit at `:3009` and it is a comment recording the removal. Keep it that way.
5. **Never hardcode a colour** in plugin chrome; use `var(--ui-*)`.
   `scripts/check-host-classes.py` enforces the class side.
6. **Disclose in README and the PR body:** every registered command name (F1), and every RPC
   method and event name (V2.3). Catalog rule 6 covers tools, hooks, middleware and env vars
   only; rule 13 requires prose for risky behaviour.
7. **A pin update is its own PR.** The rule lives in
   `/docs/developer-guide/plugins/catalog-submission` ("Updating your entry"), not in
   `plugin-catalog/README.md:270-275` — those lines are the delisting section, and V2.3 cited
   them wrongly.

## Phases

Five phases, grouped by the surface a reviewer must hold in their head at once. Each feature
inside a phase is its own commit; the phase is the gate.

| Phase | Features | Work | Gate before the next phase |
|---|---|---|---|
| **P1 — Command surface** | F1 | `/chroma` over the existing tool functions: current, `list`, apply, `revert`, `new` | Every verb works with the pane open and closed; exactly one apply path exists; a built-in name conflict is detected, not assumed |
| **P2 — Authoring engine** | F2, F3, F8 | `POST /derive` + SDK preview + notes; randomise and variations through the allocator; image → seeds → derive | 100-seed route/SDK parity; 200 random palettes with zero floor violations; a variation batch is all-or-nothing; 20 images import legibly; a 1×1 and a transparent PNG are refused by name |
| **P3 — Browse at scale** | F4, F5 | Legibility on the index, category/mode/legibility filters, card badge; multi-select and batch categorise/export/delete | 300-skin fixture: a filter returns in one frame, the legibility set matches an independent computation, an old index record upgrades once; a 50-skin batch with an ineligible member changes nothing |
| **P4 — Interop** | F6, F7, F9 | Importer fidelity + file picker; share card + reproducing link; tint/value adjustment and accent precedence | 23-theme corpus with no illegible output; a refused file leaves the store byte-identical; a share link round-trips byte-identical; the four precedence tests pass (apply clears, dispose clears, foreign override untouched, notice shown) |
| **P5 — Release** | — | Docs (SPEC, ARCH, DISCLOSURE, PACK-CREATION, README), CHANGELOG, `2.13.0`, catalog re-pin PR | Full battery green from a clean clone, counts against the baseline; `validate` PASSED; rigour pin moved in the same commit; catalog re-pinned in its own PR |

**Release train.** One commit per feature, one gate per phase, one version bump and one
catalog PR at the end. A bigger release is more features, not a bigger commit — a single diff
of this size cannot be reviewed, and an unreviewed diff is not a release.

**If a phase stalls,** the release ships without it and the phase moves to `2.13.1`. P3 and P4
are the only phases that can be cut without breaking the rest: P1 is the entry point, P2 is
what the others call, and P5 is the release itself.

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
| An importer that writes thin skins | 43 tokens derived, never eight mapped |
| A share feature that becomes a service | payload only; no host, no fetch |
| A release too big to review | one commit per feature, one gate per phase; a stalled phase ships without the rest |
| Two writers of one appearance (F9) | precedence rule with four tests; we never write another plugin's override |
| An adjustment that mutates a catalogue skin | it always creates an owned skin, with `provenance.base` recorded |

## Decisions on record

1. `/chroma` deferred from V2.3 to V2.4 (Captain, 2026-11-28).
2. Every recommended feature is in V2.4, not spread across releases (Captain, 2026-11-28).
3. The legibility **floors** are V2.3's engine rule and CI's gate; the **badge, the filter and
   the route** are V2.4's surface. One definition, three consumers.
4. F7, F8 and F9 are committed features, not candidates (Captain, 2026-11-29).
5. V2.4 runs as **five phases**, grouped by surface (Captain, 2026-11-29).
6. An adjustment creates a **new owned skin**, never scratch state, never an in-place edit of a
   catalogue skin (F9a).
7. **A skin apply is a whole-appearance write:** Chroma clears its own accent override and
   never writes another plugin's (F9b).
