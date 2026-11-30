# Plan — V2.3: ask Hermes for a theme, and Hermes builds it

**Status:** **READY — V2.2 exit met 2026-11-29** (`v2.11.2`, the hardened base this plan
depended on). Planned, not started; **P0 Seams is the first step.**
**Next release carrying this work:** `2.12.0` (label "V2.3").
**Revised 2026-11-28** after a feasibility audit against the live host and code, then a
second pass against the host delta and the official plugin docs. Every finding is folded
below; §12 records what changed and why.

## Intent

The user says, in any chat: *"make me a theme like a cold alpine morning"* — and a
finished skin appears in Chroma, applied, with Undo and Revert. Not a mock, not a picture:
a real Hermes skin, in the same store as every other skin, editable in the same editor,
exportable in the same pack.

## Non-goals

- No animated scenes, shaders or backdrops. That is Aether's product.
- No second theme store. An agent skin is a Chroma skin with the same lifecycle.
- No image generation, no remote calls from the plugin. The model designs; the code derives.

## 1. Prior art — `abundantbeing/aether` (MIT, `0.1.0`)

Studied at source, pinned at `e328dba5c41d00d8d87213ecbe91c61fbaeaea7c` (shallow clone,
2026-11-28). Re-read the pinned revision at implementation time; a table is not a source.

| Pattern | Evidence | Take? |
|---|---|---|
| Tools declared in the manifest, registered at `register(ctx)` | `plugin.yaml` `provides_tools`; `__init__.py:21,23` (keyword call) | **COPY** |
| A schema description written to steer the model ("calm beats busy", `base` layering, `apply` default) | `_tools.py:27-92` | **COPY the principle** |
| Palette from 2–4 seeds, held to WCAG floors, every correction reported | `_palette.py:17-19` (floors), `:44-72` (`_settle_background`), `:75-138` (`derive`) | **COPY the discipline**; write our own against our roles |
| Session delivery with a pending fallback | `_tools.py:174-193` | **COPY the split**, fix its flaw (§5) |
| Desktop subscribes to its own session event | `desktop-src/sync.js:169`, `plugin.jsx:182` | **COPY** |
| Design guidance shipped as a registered skill | `__init__.py:34-36` | **COPY** |
| Its own theme store beside the host catalogue | `_store.py`, `rpc_state` | **REJECT** — the two-stores fault that stranded the Captain's fork |
| Its own 26-key palette model (`Derived`) | `_palette.py:110-138` | **REJECT** — we write Hermes skin tokens |
| Scene engines, finishes, 1,136-line shader | `_spec.py`, `shader.js` | **REJECT** — different product |

**What we get that Aether cannot:** an agent skin lands in the skin store, gets
categorised, renamed, exported in a pack, trashed with retention, and edited in the same
pane — because it *is* every other skin.

## 2. Host seams — verified, with the real signatures

| Seam | Evidence | Note |
|---|---|---|
| `ctx.register_tool(name, toolset, schema, handler, check_fn=None, requires_env=None, is_async=False, description="", emoji="", override=False)` | `hermes_cli/plugins_context.py:272-276` | **Keywords only.** Positional `description` binds to `check_fn`; `emoji` binds to `requires_env`. |
| `ctx.register_command`, `ctx.ask_choice` | `plugins_context.py:470`, `:439` | fine |
| `ctx.register_skill(name, path)` | `hermes_cli/plugins_content.py:32` | fine |
| `ctx.register_rpc(name, fn)`, `ctx.emit_to_session(session_id, event, payload)` | `hermes_cli/plugin_rpc.py:18`, `:28` | the boolean is a socket ack, not a result (§5) |
| Desktop `ctx.onEvent(type, listener)` at module scope | `apps/desktop/src/contrib/plugin.ts:135`, `:394` | plugin-scoped, disposed on unload; `type` is the **full** `plugin.<id>.<event>` name |
| `provides_tools` diffing | `hermes_cli/plugin_validate.py:479-501` | **Names only.** Under-declaring fails, over-declaring warns, the toolset is never checked. A declared tool with a broken handler validates green. |
| `session_id` reaches a tool handler | `tools/registry.py:1091-1094` | declare `**kwargs` and read it there |

`host.onEvent('skin.changed')` (`plugin.template.js:3022`) is a **core** event, not this
mechanism; the plan does not rely on it.

**Host state at plan time (measured 2026-11-28).** The host checkout is `8fc0374`, detached at
tag **`v0.23.4`**; **`v0.23.5` = `a428f53`** was released the same day. The theming surface did
not move: `apps/desktop/src/themes/` has no commit since 2026-10-28, and
`hermes_cli/skin_engine.py` none since 2026-10-25 — no schema change, no new token, no
persistence hook, and `THEMES_AREA` still resolves only through `contributedThemes()`. The
plugin API we call is byte-identical (`register_tool`, `register_command`, `register_skill`,
`register_rpc`, `emit_to_session`: same parameter lists). Seven `ctx` methods were added since
2026-11-15; this plugin calls none of them. **So nothing here needs re-verification — and the
one thing that has not improved is the gap we design around:** a contributed theme still
cannot resolve at boot, so §5's hand-off plus pending sidecar remains the only path.

**Tool handler rules (official docs, `/docs/developer-guide/plugins`).** The handler signature
is `def handler(args: dict, **kwargs) -> str`; it **returns a JSON string for success and for
error alike**, and **never raises** — every exception is caught and returned as error JSON.
Hermes injects `task_id`, `session_id`, `conversation_id`, `user_task`, `parent_agent` and
forwards only the names in the signature, so `**kwargs` is how `session_id` reaches §5.

## 3. Process boundary — the constraint that shapes the design

The dashboard half and the agent half are **two different module instances** of our code:
the dashboard API is imported by file path as `hermes_dashboard_plugin_chroma`
(`hermes_cli/web_server_dashboard.py:1400`), the agent half as a package
(`hermes_cli/plugins_loader.py:817,834-841`). A relative import therefore yields a second
copy of `plugin_api.py` with its own `_INDEX_LOCK` (`plugin_api.py:173`), and the
allocator's own docstring — *"callers hold `_INDEX_LOCK`, so the check and the write are
one step"* — would be false across the two paths. Two creates could both win one name and
the loser would be silently overwritten.

**And the agent half must not import `plugin_api` at all:** `chroma/__init__.py:26-30`
records that the admission probe imports the entrypoint in a scratch subprocess with no
Hermes packages, so pulling FastAPI in there can fail.

**Resolution:** extract a dependency-free store module, `chroma/chroma_store.py`
(stdlib only). It owns:

- atomic write, and the ordered write-then-index sequence (lift the existing helpers out
  of `plugin_api.py`; do not reimplement them);
- the name allocator (§6);
- the original-snapshot store (§7);
- the sidecar sweep for one skin.

Both halves import it, and **the lock is a file lock**, not a `threading.Lock`, so two
module instances — and two processes — serialise correctly. `plugin_api.py` keeps its
routes and its FastAPI exceptions and delegates the store work. `register()` still imports
nothing from `dashboard/`.

## 4. Tools and their contract

**`chroma_theme`** — create, edit in place, or apply.

```
name*            string   label shown in the grid ("Alpine Morning")
description      string   one line, shown on the card
mode             enum     "dark" | "light" | "both"  default "both"  (a generation choice; the file always carries both palettes)
background*      hex      base surface
accent*          hex      brand colour
secondary        hex      optional second accent
foreground       hex      optional explicit ink
pack             enum     one of the seven pack ids, default "studio"
category         string   existing title or id, or a new title to create
energy           integer  0-5, default 2
base             string   existing skin to layer over (name or slug)
in_place         boolean  default false — true edits `base` itself
apply            boolean  default true; false only saves
```

**`chroma_gallery`** — `action: list | categories | apply | revert` (plus `delete`, refused — see below),
plus `name`, `pack`, `category`, `limit`.
`categories` returns `{id, title, count}` so the model can suggest from what exists. `apply` routes
through `deliver()` — the same seam the pane's apply uses — so the pending entry and the event are
recorded by one owner.

**Decision (2026-11-30) — the tool REFUSES `delete`, deliberately.** An earlier draft of this line said
"routes through the same function as the UI". That function is `_sweep_skin_everywhere`
(`chroma/dashboard/plugin_api.py:339`) and it is private to the dashboard module: it depends on the
overrides lock, the packs dir, `_transport_path` and the trash journal. The agent half may not import
`plugin_api` at all (the host's tool-registration guard refuses it), so routing through it means either
extracting that whole web into the store — a P2-class refactor of a 4,092-line file, not a P3 slice —
or writing a SECOND destructive delete path inside the tool. Two owners of "remove the user's skin" is
exactly the drift that costs a user a theme. The tool therefore answers `delete_not_available` and names
the pane. Deletion stays a human act in the UI, where the active-skin guard (`409`) and the transport
sweep already live.

**Decision (2026-11-30) — `revert` restores a first-edit snapshot, so only tool edits have one.**
`chroma_tools` writes `<skins>/.chroma/_originals/<name>.yaml` before its first edit; the pane's
`PUT /skins/{name}` does not. `revert` therefore refuses `no_snapshot` for a UI-edited skin, with a
message that says which edit path creates one. **P4 prerequisite:** move that snapshot into the shared
writer (`chroma_skin_files`) before the pane ships its Revert button — otherwise the button is dead for
every skin the agent did not touch.

## 5. Delivery — never mistake a socket for a result

`emit_to_session` returns `True` when a live viewer took the frame, `False` otherwise, and
raises `ValueError` on an empty id (`plugin_events.py:96-111`). It does **not** report that
anything applied. Aether treats `True` as delivered and skips its pending slot, which
loses the theme when the window is open but the pane is unmounted.

Our contract:

1. Write the skin through the ordered write (§3).
2. Record a pending entry in the sidecar (`pending.json`), **always**, keyed by profile.
   Not a renderer key: the renderer's `chroma-*` key set stays at ten
   (`docs/SPEC.md:114-124`).
3. Emit `plugin.chroma.skins.changed` **only** when `session_id` is a non-empty string,
   and never let the boolean decide whether the work is finished. **Feature-detect first:**
   an owner that serves plugin methods lists `plugin-rpc-v1` in `runtime.describe`'s
   `capabilities` — with no capability, skip the emit and rely on the pending sidecar alone.
4. The pane fetches pending over the REST API on mount and on the event, applies with the
   existing `handThemeToProvider` (`plugin.template.js:2403`), then acks. The ack is
   idempotent, because two windows can take one frame.
5. The handler lives at **module scope**, not inside the pane, so a closed pane cannot
   swallow the event; the pane re-reads its store from the same fetch.
6. **Profile scope.** The apply targets the profile that asked, and the tool path issues
   no `config.set` broadcast — the deferred decision at
   `docs/PLANS/CHROMA-IMPLEMENTATION.md:397-401` stands. A negative test proves a second
   profile is not repainted.

## 6. Naming — the plugin allocates, always

- Slug from the label: strip, lower, NFKC-normalise, `[a-z0-9-]`. The cap is 64
  **characters** (`MAX_SKIN_NAME_CHARS = 64`, `plugin_api.py:530`, checked at `:645`).
- `CORE_NAMES` (15 built-ins, `plugin_api.py:512-519`) is refused with `409` at `:866-867`.
  The label may be "Dracula"; the slug is never `dracula` — the allocator grants
  `dracula-2`.
- The allocator keeps the existing contract — `base`, then `base-2` … `base-50`, then a
  named `422` (`plugin_api.py:2396-2420`) — moved into the store module so the agent and
  duplicate paths share it. It also mints the per-mode transports (`_mint_owned_pair`,
  `:2481`), or a "both" skin ships half-made.
- One label rule everywhere: a label already used by any skin gets ` (custom)` appended; a
  label never collides with a shipped or user label (`scripts/check-packs.py:96-100`).

## 7. Fallback — reverting to the original

| Skin kind | Original lives | `revert` does |
|---|---|---|
| Owned skin (agent, fork, import) | `.chroma/_originals/<name>.yaml`, written once on first modification, never overwritten | restores it, re-registers, re-applies, keeps category and provenance |
| Shipped/preset skin | the shipped file; edits are an override record | drops this skin's override, so the shipped file shows again |
| Nothing to restore | — | refuses: `nothing to revert to` |

1. **Snapshot before write, same operation.** A crash between them leaves an unused
   snapshot; it never leaves a lost original.
2. **A snapshot is never overwritten** — three edits, revert, and the first state returns.
3. **The snapshot follows the skin:** rename moves it, delete sweeps it, `purge_trash`
   sweeps orphans. This is why V2.2 §3 (one sweep function) is a prerequisite.
4. **Two verbs in the pane:** *Undo* steps back one change; *Revert* goes to the first
   state. The UI says which is which.
5. **The tool can revert** — `chroma_gallery {action:"revert", name}` — which is what makes
   repeated in-place redesign safe for a model.

## 8. Categories — suggest first, create when told

1. `category` accepts a title or an id. A match assigns it.
2. No match: the skin is written uncategorised and the result carries
   `category_suggestion` — closest existing titles by token overlap, plus a proposed title
   and id. The model offers them in one line.
3. A new category is created only when the user accepts or asks, reusing
   `create_category` (`plugin_api.py:2287`) so id rules, built-in refusals and the atomic
   write match the UI. A slug collision gets a numbered id, never a `409`.
4. The agent never invents a taxonomy silently.

## 9. The skin record — the whole contract, not a subset

A skin is not a colour list. `scripts/check-packs.py:40-51,96-159` and
`docs/THEME-PACK-CREATION.md:39-67` require, per skin:

- `schema_version: 2`, `design_spec: v2`, a unique `label`, a `description`;
- `colors`, `light_colors`, `dark_colors` — all three, `#rrggbb`, both palettes present
  (a light-only or dark-only skin is not a skin, `THEME-PACK-CREATION.md:47-50`);
- the ten v2 surface tokens in each palette;
- `pack` from the seven ids, `category` from the taxonomy, both fonts, `energy`,
  `provenance`;
- one transport per polarity (`DELEGATEDAGENTS.md:247-255`).

**Token count is 43, not 14.** `EDITABLE_SKIN_KEYS` (`plugin_api.py:1300-1344`) has 43
entries; shipped skins carry 27–43 per mode; `THEME-PACK-CREATION.md:117-120` names the
Desktop-readable subset. The palette engine derives the **whole** editable set. Omitted
roles are not neutral: `hermes_cli/skin_engine.py:396` merges a skin over the *default*
skin, so a missing token is the default skin's colour showing through a new theme — a bug
shipped to every user of that skin.

## 10. Palette engine — where it runs, and why

`palette.py` must run in the **Python** half, because the tool handler is Python. The SDK's
colour helpers (`hexToOklch`, `oklchToHex`, `contrastRatio`, `maxChroma`) are JavaScript
exports (`apps/desktop/src/sdk/index.ts:1933-1939`) and cannot be imported there.
`docs/TASKS.md:13` prefers the SDK over a hand-rolled model; that preference cannot hold
across the process boundary.

**Decision, recorded:** implement OKLab/OKLCH and WCAG contrast in Python, stdlib only,
and prove **parity with the SDK** — the same seeds through both paths land within a stated
tolerance on the same token set. That test is the price of the second implementation, and
it is cheaper than a half-supported feature.

Rules: body text ≥ 7:1, secondary ≥ 4.5:1, accent ≥ 3:1 on the background and 4.5:1 on a
secondary surface; a mid-tone background moves in lightness with hue kept, and the move is
reported; light and dark are derived independently.

## 10a. Entry state — measured 2026-11-29, at `9090ccf`

What V2.3 inherits, so the first phase starts from facts and not from memory:

| Fact | Value |
|---|---|
| Base | `v2.11.2` @ `9090ccf`, CI green on all seven jobs |
| Python suite | 356 passed, 4 skipped, 3 xfailed, 18 subtests |
| Node suite | 345 pass, 0 fail |
| Package contract | holds at 2.11.2 (94 skins, 15 package files) |
| Rigour pin | 21 findings, all in the pin, PASS (measured at 6.4.4 with `.rigour/` removed) |
| Live install | `plugins/chroma` at 2.11.2, written 2026-11-29 21:31, walked 9/9 by the Captain |
| `chroma/chroma_store.py` | **absent** — P0 creates it |
| `chroma/palette.py` | **absent** — P1 creates it |
| `provides_tools` in `chroma/plugin.yaml` | present but **empty** (`[]`) — P0 fills it |
| `chroma/skills/` | **absent** — P0 creates it |

Two consequences worth stating before any code is written. First, P0 must not import
`plugin_api` to reach the store — that breaks the admission probe (§3). Second, `2.11.2` added
`MAX_TITLE_CHARS`/`MAX_DESCRIPTION_CHARS` refusals at nine boundaries, so any tool that writes
a skin must answer to those same limits rather than invent its own.

## 11. Phases and acceptance

| Phase | Work | Acceptance |
|---|---|---|
| P0 Seams | `chroma_store.py` extracted; a temporary `chroma_ping` tool registered with keywords; `provides_tools` declared; skill registered | `hermes plugins validate --json C:/DEV/hermes-theme-picker/chroma` ok; the tool answers in a live session; a registration test pins the keyword call. **LANDED `ec4e391`** — 7 paths, validate 16/16, `plugins doctor` registers 1 tool, 7 seam tests; the live model call stays UNVERIFIED until the working copy is installed over 2.11.2 (P4's demo, with a backup and a restore step) |
| P1 Palette | `palette.py` + parity tests against the SDK helpers | Random seeds pass every floor in both modes; parity within tolerance. **LANDED `c1cc6f2`** — 200 seeds against `color.ts` through a node fixture: worst dL 2.2e-16, dC 6.1e-16, dh 6.8e-13 deg, zero hex mismatches |
| P2 Store | allocator, ordered write + rollback, `_originals`, sweep | Case/Unicode/core-name/collision cases never 409 and never duplicate a label; first edit writes exactly one snapshot; a second process cannot win the same name. **LANDED `bfd7c98` + `576ea12`** — allocator, one ordered write per skin with rollback, `.origins`, first-edit snapshot; writers split out of the store in `576ea12` when the file crossed the 500-line gate |
| P3 Tools | `chroma_theme`, `chroma_gallery`, skill | Tool tests with a fake ctx: file, index, transports, event, refusal paths; in-place, revert, category suggestion. **LANDED** — `chroma_theme` (`ccdb00c`), delivery (`1203d0e`), `chroma_gallery` (`7033b3d`): `list`/`categories`/`apply`/`revert`, `delete` refused by design, 14 gallery tests; the skill carries both tools; the closed-schema rule covers every registered tool (`e3d5230`). Gate: 436 pytest / 4 skipped / 3 xfailed / 18 subtests, node clean, 24 package files, rigour at the exact 21 pinned findings |
| P4 Delivery | module-scope handler, pending sidecar, ack, badge, Revert | Event applies the right name; pending clears once; a second profile is not repainted; a closed pane still receives; `regenerate.py` run and the built `plugin.js` committed. **AGENT HALF LANDED** (this change) — `chroma_delivery.py` emits the bare event name, the pending record is always written keyed by profile, `GET /pending` and `POST /pending/ack` serve it, 18 tests. The pane's apply-on-fetch, badge and Revert are open |
| P5 Release | docs (SPEC/ARCH/DISCLOSURE/PACK-CREATION), CHANGELOG, `2.12.0`, catalog entry PREPARED (never submitted) | All gates green; the local catalog entry text is written into the repo; **no PR is opened against hermes** (Captain, 2026-11-30); `chroma_ping` removed |

**Captain's order (2026-11-30) — NO new PR on hermes.** The catalog submission below is therefore
CANCELLED as an outward act. The text is prepared and kept in the repo so the decision stays reversible;
nothing is pushed to `hermes` or to the catalog. The same order carries a second criterion: **every line of
this plugin's code must conform to the official Hermes docs and guidance** — the host plugin developer
guide, the SDK contract and `plugins validate`. P5's acceptance gains that audit, with the doc path cited
per contract point.

**Catalog entry text, P5, enumerated (PREPARED, NOT SUBMITTED).** The rule *would* be `/docs/developer-guide/plugins/catalog-submission`
("Updating your entry"), plus "SHA bumps are new PRs" — **not** `plugin-catalog/README.md:270-275`,
which is the delisting section (earlier draft cited it wrongly). The PR carries: new 40-hex SHA,
`version: "2.12.0"`, `capabilities.provides_tools: [chroma_theme, chroma_gallery]`, a rewritten
description, the disclosure prose, re-pinned image and screenshot URLs, and `requires_hermes`
matching `chroma/plugin.yaml:41`. **Disclose what rule 6 does not cover:** rule 6 lists tools,
hooks, middleware and env vars — so the **skill name** and the **event names**
(`plugin.chroma.skins.changed`) go in the README and the PR body by hand, under rule 13's
prose requirement. Separate PR from any code change.

## 12. Findings folded into this revision

| Finding | Change |
|---|---|
| Two module instances → false `_INDEX_LOCK` | §3 store module with a file lock |
| Importing `plugin_api` breaks the admission probe | §3, per `chroma/__init__.py:26-30` |
| Emit `True` is a socket ack, not an apply | §5 pending always written |
| Empty `session_id` raises | §5 guard |
| `CORE_NAMES` refuses built-ins with 409 | §6 allocator |
| "14 tokens" was wrong | §9 — 43 editable keys, 27–43 per shipped skin |
| `plugin_validate` diffs names only | §2; P0 acceptance rests on a live call |
| `register_tool` positional binding | §2 keywords only; P0 pins it |
| `host.onEvent('skin.changed')` is a core event | §2 uses `ctx.onEvent` at module scope |
| Allocator suffix, limit, case handling | §6 |
| Pending had no transport | §5 sidecar `pending.json` + REST + idempotent ack |
| New module outside the dependency gate | P0/P1 extend `tests/test_dependency_contract.py` |
| Hand-rolled colour model vs `docs/TASKS.md:13` | §10 decision + parity tests |
| Desktop apply reopens the profile-pin race | §5.6 scope + negative test |
| Eleventh renderer key | §5.2 pending in the sidecar; ten keys unchanged |
| `mode` vs pack rules | §4/§9 both palettes always, per-mode transports |
| Skin record underspecified | §9 |
| `source` already means chroma/orphan | use `author`/`created_by`, not `source` |
| Generated build, test location, package count | P4 acceptance runs `regenerate.py`; tests stay in root `tests/`; `check-package.py` re-baselined |
| Handler may raise in the naive reading | §2: returns JSON for success AND error, never raises, `**kwargs` for `session_id` |
| No way to know plugin RPC exists | §5.3 feature-detects `plugin-rpc-v1` in `runtime.describe` |
| Catalog citation pointed at the delisting section | §11 corrected; disclosure extended to the skill and event names |
| Host delta assumed to matter | §2 measured: theming unchanged, plugin API byte-identical, seven unused `ctx` additions |

## 13. Test plan

- **Unit:** palette floors; SDK parity; allocator; token validation; refusals.
- **Store:** two processes racing one name; crash between write and index; a snapshot never
  overwritten; sweep leaves no sidecar.
- **Contract:** every tool schema is valid JSON Schema; every declared tool registers with
  keywords; `validate --json` ok.
- **Integration:** fake ctx — file, index, transports, event payload, `apply:false`,
  no-`session_id`, revert, category suggestion.
- **Desktop:** fake host — dispatch `plugin.chroma.skins.changed`; assert refresh + apply;
  a duplicate event does not double-apply; a second profile is untouched.
- **Reversibility:** edit three times, revert, assert the file matches the first state and
  the snapshot is still the first state; rename an edited skin and revert; delete and
  assert no snapshot survives.
- **E2E (recorded):** dark, light and both; the badge; Undo; Revert; the category
  suggestion accepted and refused.

## 14. Risks

| Risk | Mitigation |
|---|---|
| Illegible skins | floors in code; every adjustment reported |
| A tool that needs an open window | pending sidecar, tested with no `session_id` |
| Prompt injection via `name`/`description` | printable-only, length caps, escaped on render |
| Two stores again | one store module, file lock, no new store |
| Host seam renamed | feature-detect + a boot assertion that logs once |
| Scope creep into scenes | named non-goal |

## 15. Decisions on record

1. In-place editing is allowed; safety comes from §7 (revert to the original).
2. The agent suggests a category and may create one on acceptance (§8).
3. Version labels: V2.2 shipped `2.11.0`, `2.11.1` and `2.11.2` (the last is the base this
   plan builds on); V2.3 = `2.12.0`; `v2.10.2` tags the merged commit.

## 16. Deferred to V2.4

- **A `/chroma` slash command** (`/chroma list`, `/chroma <name>`). The Captain deferred it
  to V2.4 on 2026-11-28, where it is F1 of `PLAN-V2.4-FEATURE-RELEASE.md`. The seam is verified (`ctx.register_command`,
  `plugins_context.py:470`) and `ask_choice` is available for a picker
  (`plugins_context.py:439`), so it is a small, well-understood addition — it simply does
  not belong in the release that introduces agent authoring. Chat is the sole entry point
  in V2.3.
