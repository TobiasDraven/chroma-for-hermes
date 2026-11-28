# Plan — V2.3: ask Hermes for a theme, and Hermes builds it

**Status:** planned, not started. **Depends on:** V2.2 exit (a hardened base).
**Next release carrying this work:** `2.12.0` (label "V2.3").

## Intent

The user says, in any chat: *"make me a theme like a cold alpine morning"* — and a
finished skin appears in Chroma, applied, with an Undo. Not a mock, not a picture: a real
Hermes skin with real tokens, in the same store as every other skin, editable in the same
editor, exportable in the same pack.

## Non-goals

- No animated scenes, shaders or backdrops. That is Aether's product, not ours.
- No second theme store. A skin an agent writes is a Chroma skin, with the same lifecycle.
- No image generation and no remote calls from the plugin. The model does the designing.

## Prior art — `abundantbeing/aether` (MIT, `0.1.0`, created 2026-11-16)

Studied at source, not from its README. Cloned to scratch and read in full.

| What it does | Where | Take it? |
|---|---|---|
| Two agent tools declared in the manifest and registered at `register(ctx)` | `plugin.yaml` `provides_tools: [aether_theme, aether_gallery]`; `__init__.py:19-26` `ctx.register_tool(name, toolset, schema, handler, description, emoji)` | **COPY** the shape exactly. Our manifest declares `provides_tools: []` today. |
| One tool schema that teaches the model how to behave | `_tools.py:27-92` — "Calm beats busy", "Reusing a name replaces that theme", `base` layering, `apply: true` default | **COPY** the principle: the description is prompt engineering, not documentation. |
| Palette derived from 2–4 seeds, held to WCAG floors, every fix reported | `_palette.py:75-138` — `TEXT_FLOOR 7.0`, `SECONDARY_FLOOR 4.5`, `ACCENT_FLOOR 3.0`; `_settle_background` binary-searches OKLCH lightness so body text has room | **COPY** the discipline. Steal the idea, write our own module against our token roles. |
| Delivery to the window that asked, with a pending slot when nobody is viewing | `_tools.py:174-193` `ctx.emit_to_session(session_id, 'theme', payload)`; else `store.set_pending(...)`; next Desktop acks over RPC | **COPY.** This is the seam that makes "ask in Telegram, see it on the Desktop" work. |
| Desktop half subscribes to its own session event | `desktop-src/sync.js:169` `ctx.onEvent('plugin.aether.theme', handleEvent)` | **COPY** with our event name. |
| Registers every theme into `sdk.THEMES_AREA`, retrying a few frames until the registry lands | `sync.js:39-46`, `request()` at `:57-60` | **COPY** — we already register into `THEMES_AREA`; we lack the retry-on-registration discipline for fresh names. |
| A registered skill so the model can read design guidance on demand | `__init__.py:34-36` `ctx.register_skill('theme-design', SKILL.md)` | **COPY.** Token vocabulary is too large to cram into a tool description. |
| `/aether` command with `ctx.ask_choice` picker | `_tools.py:313-333` | **COPY**, as `/chroma`. |
| Its own theme store, separate from the host catalogue | `_store.py`, `rpc_state` | **AVOID.** Chroma already owns the skin store, index, categories, packs, editor and trash. A shadow store would repeat the exact two-stores fault that broke the Captain's fork. |
| Own 27-key Desktop palette model | `_palette.py:110-137` (`DesktopThemeColors`) | **AVOID.** We write Hermes skin tokens (14 role tokens in a real skin today); we must not fork the token model. |
| Scene engines, finishes, SVG scenes | `_spec.py` `ENGINES`/`FINISHES`, 1,136-line shader | **AVOID.** Different product. |

**What we get that Aether cannot:** an agent-authored skin lands in `/skins`, gets
categorised, renamed, exported in a pack, backed up, trashed with retention, and edited in
the same pane as every other skin — because it *is* every other skin.

## Host seams — verified on the installed host, not assumed

| Seam | Evidence |
|---|---|
| `ctx.register_tool(name, toolset, schema, handler, description, emoji)` | `hermes_cli/plugins_context.py:272` |
| `ctx.register_command(name, fn, description, args_hint)` | `hermes_cli/plugins_context.py:470` |
| `ctx.ask_choice(question, choices)` | `hermes_cli/plugins_context.py:439` |
| `ctx.register_skill(name, path)` | `hermes_cli/plugins_content.py` |
| `ctx.register_rpc(name, fn)` / `ctx.emit_to_session(session_id, event, payload)` | `hermes_cli/plugin_rpc.py` |
| `provides_tools` is diffed against what `register()` actually registers | `hermes_cli/plugin_validate.py`; documented in our own `plugin.yaml:12-14` |
| Desktop `ctx.onEvent('plugin.<id>.<event>', fn)` | already used by Chroma for `skin.changed` (`plugin.template.js:3022`) |

## Design

### 1. Two tools, one store

**`chroma_theme`** — create, update or apply a skin.

```
name*            string   title shown in the grid ("Alpine Morning")
description      string   one line, shown on the card
mode             enum     "dark" | "light" | "both"   default "both"
background*      hex      base surface
accent*          hex      brand colour
secondary        hex      optional second accent
foreground       hex      optional explicit ink
tokens           object   optional exact overrides for any Hermes token
base             string   optional existing skin to layer over (name or slug)
apply            boolean  default true; false only saves
```

**`chroma_gallery`** — `action: list | apply | delete`, plus `name`. Listing returns
`{name, slug, source, mode, description}` so the model can talk about what exists.

### 2. Palette engine — `chroma/dashboard/palette.py` (pure, no I/O)

Input: 2–4 seeds. Output: a complete Hermes token set for each requested mode, plus a
list of adjustments made.

- Convert with OKLab/OKLCH (we already depend on nothing new; implement in ~150 lines).
- Floors: body text ≥ 7:1, secondary text ≥ 4.5:1, accent ≥ 3:1 against background,
  4.5:1 against a secondary surface.
- If the background is mid-tone, move its lightness with hue kept, exactly as Aether's
  `_settle_background` does, and say so.
- Derive role tokens: `ui_text`, `banner_dim`, `ui_border`, `status_bar_bg`, `prompt`,
  `shell_dollar`, `ui_ok`, `ui_warn` (never red — warning is amber), `ui_error`,
  `ui_tool`, `response_border`, `input_rule`, plus background and `ui_accent`.
- Light and dark are derived independently: a "both" skin must be legible in both modes.

### 3. Name allocation — never a 409

`slugify(name)`; if the slug is taken, append `-002`, `-003` … and record the label as
given. Reuse and extend `_free_duplicate_name` (`plugin_api.py:2399`) so agent and manual
paths cannot diverge. Case-insensitive comparison, Unicode-normalised (NFKC), 64-byte cap
on the slug. The Captain's rule holds: *the plugin names the skin, the user does not get
stuck.*

### 4. Provenance

Index record gains `source: "agent" | "ui"`, `agent_skill: "chroma:theme-design"`,
`based_on`, `created_at`. The pane shows a "Made with Hermes" badge and offers
**Edit** and **Duplicate** like any other skin. Nothing about an agent skin is second
class, and nothing about it is hidden.

### 5. Delivery

1. Backend writes the skin and updates the index (atomic, existing path).
2. `ctx.emit_to_session(session_id, "skins.changed", {action: "created", name})`.
3. Desktop `ctx.onEvent('plugin.chroma.skins.changed', …)` refreshes its store, then
   applies with the existing `handThemeToProvider(name, mode)` — no new apply path.
4. If no Desktop is viewing: park `{action, name}` in a pending slot; the pane applies it
   once on next mount and acks. Same contract as Aether, different store.
5. Tool result tells the model exactly what happened and what moved ("dark body text
   #8a8a8a → #c9c9c9 to reach 7:1"), so it can report honestly.

### 6. Refusals, not surprises

- Unparseable or missing seed → `{ok: false, error, hint}`, nothing written.
- A requested token that would break legibility → accepted, then corrected upward, and
  **reported** as an adjustment. Silent correction is a lie; a hard refusal is a dead end.
- Agent-authored name that matches a shipped skin → allowed (it is a new skin), labelled
  `Name (custom)` so the grid never shows two identical labels.
- Rate limit: 20 agent skins per hour per profile; above that, refuse with a hint. A model
  in a loop must not fill the store.

### 7. Skill — `chroma:theme-design`

Registered from the plugin, shipped in `chroma/skills/theme-design/SKILL.md`. Contents:
the 14 token roles, what each is for, house rules (never pure black on pure white;
accent 3:1 minimum; warning is amber; do not recolour `ui_error` to anything but red),
three worked examples, and "call `chroma_gallery` first when the user says 'another one
like X'".

## Phases and acceptance

| Phase | Work | Acceptance |
|---|---|---|
| P0 Seams | A no-op `chroma_ping` tool registered, `provides_tools` declared, `/chroma` echo command, skill registration | `hermes plugins validate chroma` PASSED with tools declared; the tool appears in a live session and answers |
| P1 Palette | `palette.py` + property tests | Random seeds always yield a token set passing all floors; light and dark both legible |
| P2 Builder | Skin record builder, name allocator, index/source fields | Case, Unicode and collision cases never 409 and never duplicate a label |
| P3 Tools | `chroma_theme`, `chroma_gallery`, `/chroma`, skill | Tool unit tests with a fake ctx: file written, index updated, event emitted, refusal paths clean |
| P4 Delivery | Desktop event handler, pending slot, badge, Undo | Flow test: event → apply called with the right name; pending applies once on mount; Undo restores the previous skin |
| P5 Release | Docs, catalog description, CHANGELOG, version 2.12.0, catalog re-pin PR | All gates green; docs describe the tool and the skill; PR opened for the catalog |

## Test plan (the part that decides whether this works)

- **Unit:** palette floors, name allocation, token validation, refusal messages.
- **Contract:** every tool schema is valid JSON Schema and every declared tool is
  registered (the admission gate already diffs this).
- **Integration:** fake `ctx` harness — call the handler, assert skin file, index entry,
  `source`, emitted event payload.
- **Desktop:** fake host — dispatch `plugin.chroma.skins.changed`, assert the pane
  refreshes and calls the provider with the new name, and that a second identical event
  does not double-apply.
- **E2E (manual, recorded):** in the real Desktop, ask for three different looks
  (dark, light, both), confirm the card, the badge, the applied result, the Undo, then
  edit the skin in the pane and re-apply.

## Risks

| Risk | Mitigation |
|---|---|
| The model writes illegible skins | Floors in code, not in the prompt; report every adjustment |
| A tool that works only with a window open | Pending slot, tested by calling the handler with no session id |
| Prompt injection through `name`/`description` | Sanitise to printable text, cap length, escape on render, never interpolate into HTML |
| Two stores again | The tool writes through the same functions the REST routes use; no new store |
| Host rename of `THEMES_AREA` / `requestTheme` | Already feature-detected; add a boot assertion that logs once when a seam is missing |
| Scope creep into scenes | Named as a non-goal; a scene request is answered "Chroma makes skins, not backdrops" |

## Open questions for the Captain

1. Should an agent-authored skin appear in a dedicated category ("Made with Hermes") or
   land uncategorised?
2. Should the tool be able to **edit** an existing skin in place (`base` + overrides), or
   only ever create a new one? Aether allows both; in-place editing is riskier but more
   useful.
3. Is a `/chroma` slash command wanted at all, or is chat enough?
