# R4 — Desktop lifecycle
HEAD: 159d177b84b3a1f683ed073f9855d38028c77d1d | Verdict: FINDINGS | 7 findings

Scope: `chroma/desktop/plugin.template.js` only (6,972 lines) at the HEAD above. Method: read-only static inspection of the template. The generated `chroma/desktop/plugin.js` and any test file were not used as evidence. Host implementation details (whether `register` can run twice, whether `host.notify` / `host.state.profile.get()` can throw, whether `ctx.rest` accepts a signal) are outside the file and are marked UNVERIFIED where they matter.

## 1. Teardown paths and resource inventory

There is **no single teardown path**. The plugin export at `plugin.template.js:6893-6972` has only `id`, `name` and `register(ctx)` (`:6896`); no `dispose`, `unregister` or other teardown hook exists anywhere in the file. Teardown is distributed across per-hook React cleanups:

| Resource | Acquired | Released |
|:--|:--|:--|
| `host.onEvent('skin.changed')` subscription | `:3022` | `:3037-3039` (`mounted=false`, `off()`) |
| `document` keydown listener (modal focus trap) | `:3374` | `:3375-3376` |
| `setInterval` preview countdown (250 ms) | `:3426` | `:3427` |
| Preview revert `setTimeout` | `:5875` | `:5880` on unmount; `:5864` and `:5890` on stop/apply |
| Theme-provider module slot + refcount | `:2481-2489` | `:2490-2493` |
| TweakCN abort timeout (15 s) | `:1122` | `:1129-1131` — **too early**, see finding 3 |
| Blob URL revoke `setTimeout` | `:2368` | self-firing after 1 s; no unmount clear needed |
| `_rest` backend requests (`skins`, `overrides`, `packs`, `categories`, writes) | `:6897`, used at `:1387`, `:1403`, `:1504`, `:1577`, `:2077`, etc. | **none** — no abort, no timeout, no `alive` guard (findings 1, 7) |
| TweakCN `fetch` + body read | `:1125`, `:1133` | **no unmount abort** (findings 2, 3) |
| `gatewaySyncQueue` pending chain | `:3240-3241` | **no cancellation on unmount**; settles on its own (finding 4) |
| `globalThis` assignments | `:3131-3132` | **never removed** (finding 5) |
| `_pluginStorage` handle | `:6901` | no release in file; whether the host store has a dispose contract is UNVERIFIED (finding 5) |

Guards that do exist: single-registration dedup `seenThemes` (`:6929-6932`), replayed-event dedup `prev.some(...)` (`:3030`), schema-fetch `alive` flag (`:5535`, `:5537`, `:5572`) and `.catch(() => {})` (`:5571`), subscription `mounted` flag (`:3021`, `:3023`), theme-slot refcount (`:2487-2493`), idempotent re-registration by contribution id (`:474-482`; the host's replace-on-same-id behaviour is UNVERIFIED).

## 2. Double mount / duplicate listeners

No duplicate-listener defect was verified. Every listener, interval and subscription above is owned by a React effect instance and released in that effect's cleanup, so a pane reopen unmounts the old instance before the new one subscribes. The `skin.changed` handler has a content-level dedup at `:3030`; the schema fetch is once-per-session via `_editorSchemaCache` (`:1742`, `:1747`, `:6908`). `ThemePicker` (`:5407`) and `ThemeChip` (`:6835`) each call `useActiveSkin()` (`:5408`, `:6837`), which is two intentional subscriptions on two surfaces, not a doubling on one surface.

The exception is module state: if `register(ctx)` is called more than once, `_rest`, `_pluginRegister`, `_pluginStorage` and `_editorSchemaCache` are overwritten (`:6897`, `:6905`, `:6901`, `:6908`) while `_publishedThemeNames` (`:65`), `latestAppearanceByProfile` (`:174`), `gatewaySyncQueue` (`:172`) and `applyGeneration` (`:173`) are not reset — finding 5. Whether the host can call `register` twice is UNVERIFIED.

## 3. Fetch timeout / abort

Yes. All backend traffic goes through `_rest = ctx.rest` (`:6897`) with no `AbortSignal` and no timeout at any call site (`:1387`, `:1403`, `:1472`, `:1486`, `:1504`, `:1519`, `:1577`, `:1608`, `:1618`, `:1626`, `:1745`, `:2060`, `:2077`, `:2085`, `:2093`, `:2102`). The mount effect at `:5619` starts four sequential awaits with no `alive` guard and no cleanup — findings 1 and 7. The only timed fetch, TweakCN (`:1121-1133`), disarms its timer before reading the body and has no unmount abort — findings 2 and 3.

## 4. Throws into the host / unhandled rejections

Yes. The apply path is called from three sites; none has a rejection handler: `onApply` uses `try/finally` only (`:5898-5902`), `onModeChange` has `.then()` without `.catch()` (`:5932-5938`), and `ThemeChip.toggleMode` has no guard at all (`:6850`). The producer can reject from calls that sit outside `perform`'s `try` (`:3174`, `:3178`, `:3181` before the `try` at `:3182`) and from calls inside its `catch` (`:3222`, `:3224`, `:3231-3233`); `gatewaySyncQueue` swallows for itself at `:3241` but the returned `queued` at `:3240` still rejects. `SkinBoundary` (`:5366-5405`) wraps only the gallery at `:6698`, so it does not cover these handlers — finding 4. Every other async manage handler was read and does have `try/catch` (`:5628-5661`, `:5672-5713`, `:5719-5729`, `:5734-5745`, `:5958-6033`, `:6039-6074`, `:6109-6128`, `:6137-6155`, `:6172-6183`, `:6196-6211`, `:6220-6236`, `:6248-6258`, `:6269-6285`, `:6301-6313`, `:6319-6332`, `:6338-6352`); the `skin.changed` callback (`:3022-3034`) has no in-code throw path, though a throwing payload getter is UNVERIFIED.

## 5. Render loop retriggered by a host event

No infinite render loop was verified. The only effect that writes to the host on every dependency identity change is the warning effect at `:5758-5765`, whose `unusableSkins` array comes from a useMemo keyed on `[live, importedTick, owned]` (`:5754`) — it re-notifies for the same persistent bad row after every refresh, which is finding 6. The re-registration effect at `:5772-5778` re-registers every backend scene whenever `allSkins` changes, with no per-scene change gate; whether a host `register` call feeds back into `skin.changed` or a new `availableThemes` identity is UNVERIFIED (host not in scope). The other host-writing effects are content-gated (`:3030`) or once-per-session (`:5534-5573`, `:5748`).

---

### Finding 1

**HIGH — `refreshOwned()` has no unmount guard: backend reads write to a torn-down pane and overwrite shared module state.**
`plugin.template.js:5619`, `:5578-5617`, `:1401-1411`, `:6897`

**What happens.** The mount effect `useEffect(() => { refreshOwned() }, [refreshOwned, importedTick])` (`:5619`) has no cleanup and no `alive` flag — unlike the schema effect, which explicitly has one (`:5535`, `:5537`, `:5572`). `refreshOwned` performs four sequential `_rest` awaits (`:5581`, `:5595`, `:5602`, `:5613`) with no signal or timeout; `_rest` is the host transport captured at `:6897`. If the pane unmounts while they are pending, each resolution still calls `setOwned`/`setOverrides`/`setPacks`/`setCategories` (`:5581`, `:5595`, `:5602`, `:5613`) and `setEnabledPacks` (`:5607`) on the unmounted view, and `listOwnedSkins` unconditionally clears and repopulates the shared `OWNED_GATEWAY` map (`:1405`, `:1409`).

**Why it matters.** React 18 suppresses the "setState on unmounted component" warning but the work and the module-level side effects still run. A slow host can therefore reassign the gateway map from a request that belonged to a pane the user already closed — that map is read by `gatewaySkinNameFor` (`:3120-3121`) on the apply path of any still-mounted surface. It is also the mechanism by which a stale response lands in a freshly reopened pane.

**Smallest fix.** Add `let alive = true` inside the effect at `:5619`, return `() => { alive = false }`, and pass `alive` to `refreshOwned`, checking it before each `set*` and before the `OWNED_GATEWAY` mutations in `listOwnedSkins`; pass an `AbortSignal` to `_rest` only if the host contract supports it (UNVERIFIED).

### Finding 2

**HIGH — `importTweakcn()` keeps writing storage, the global catalog and the host after unmount.**
`plugin.template.js:5780-5837` (awaits `:5786-5787`, `:5818`, `:5826`; writes `:5789`, `:5803`, `:5810`, `:5826`, `:5828`, `:5831`)

**What happens.** This async handler has no `alive` check anywhere. After the pane is gone, a slow `fetchTweakcnTheme` (`:5786`) or backend import (`:5818`) still executes `persistTheme` (`:5789`), pushes into the module-level `IMPORTED_SKINS` array (`:5803`), calls `reRegisterSceneTheme` (`:5810`), broadcasts `config.set` (`:5826`), calls `applyScene` (`:5828`) and raises `host.notify` (`:5831`). The `finally` at `:5834-5836` only clears the local busy flag.

**Why it matters.** Navigating away mid-import does not cancel the import: the user's theme can be applied and a toast raised on a surface that no longer exists, and the global catalog is mutated on behalf of a view that cannot report the result. This is the "dangling promise writes to a torn-down view" case directly.

**Smallest fix.** Capture an `alive` flag (or use the same refcount/epoch as `applyGeneration`, `:173`) at handler start, and return early after each await and before `:5831` when it is false; expose the import's `AbortController` to the unmount cleanup.

### Finding 3

**MEDIUM — TweakCN's 15 s timeout is disarmed before the response body is read, and the controller is never aborted on unmount.**
`plugin.template.js:1119-1142` (timer `:1122`, fetch `:1125`, `finally` `:1129-1131`, body read `:1133`)

**What happens.** `setTimeout(() => controller.abort(), 15000)` at `:1122` is cleared in the `finally` at `:1129-1131`, which runs as soon as `fetch(url, { signal })` at `:1125` settles. `response.text()` at `:1133` is outside that `try/finally`, so a host that returns headers promptly but stalls on the body leaves the request unbounded. The controller is local to this function and is never aborted by any unmount path (no cleanup references it).

**Why it matters.** A hostile or slow endpoint can keep the import of finding 2 pending indefinitely; the advertised "timed out after 15s" message (`:1127`) is then false for the body phase.

**Smallest fix.** Move `clearTimeout(timer)` into a `finally` that also covers `response.text()` and `JSON.parse` (i.e. wrap `:1123-1141`), and return/forward the controller so unmount can call `abort()`.

### Finding 4

**MEDIUM — the apply path has no catch at any of its three call sites: a sync throw escapes into the host, and a rejection is unhandled.**
`plugin.template.js:3245-3271`, `:3171-3243`, `:5898-5902`, `:5932-5938`, `:6850`

**What happens.** `applyScene` calls `host.state.profile.get()` synchronously at `:3246`, then `haptic` (`:3262`) and `host.notify` (`:3264`), none wrapped. `onApply` wraps the call in `try/finally` with no `catch` (`:5898-5902`), so a synchronous throw still propagates out of the click handler; `ThemeChip.toggleMode` has no guard at all (`:6850`). On the async side, `syncSceneToGateway`'s `perform` has unguarded host calls before its `try` (`:3174`, `:3178`, `:3181`) and inside its `catch` (`:3222`, `:3224`, `:3231-3233`), so `queued` (`:3240`) can reject. `gatewaySyncQueue` swallows the rejection only for the next queued item (`:3241`), not for the caller. `onModeChange` attaches `.then()` with no `.catch()` (`:5933-5935`); its `try/catch` (`:5932`, `:5936`) covers only synchronous throws. `SkinBoundary` wraps only the gallery (`:6698`), so none of these handlers is covered. Whether `host.notify` / `host.state.profile.get()` can actually throw is UNVERIFIED; the absence of a handler is verified.

**Why it matters.** A host seam that throws or a rejected gateway sync surfaces as an uncaught error/unhandled rejection in the host runtime (campaign bug class 6, host drift), and `onModeChange`'s rollback at `:5934` never runs on rejection, leaving the local `mode` state disagreeing with the applied theme.

**Smallest fix.** Add a `.catch()`/rollback at `:5933` and `:6850` and wrap the `applyScene` call at `:5899` in `try/catch`; alternatively make `applyScene` non-throwing by guarding `:3246` and moving `:3174-3181` and the catch-block host calls inside protective `try` blocks.

### Finding 5

**LOW — module-level globals and session state are installed but never released or reset.**
`plugin.template.js:3131-3132`, `:55`, `:60`, `:65`, `:172-174`, `:182`, `:187`, `:1736`, `:2376`, `:6897`, `:6901`, `:6905`, `:6908`

**What happens.** `:3131-3132` write `OWNED_GATEWAY` and `gatewaySkinNameFor` onto `globalThis` at module evaluation; no corresponding delete exists. `register(ctx)` overwrites `_rest` (`:6897`), `_pluginStorage` (`:6901`), `_pluginRegister` (`:6905`) and `_editorSchemaCache` (`:6908`) without restoring prior values, and never clears `_publishedThemeNames` (`:65`), `latestAppearanceByProfile` (`:174`), `gatewaySyncQueue` (`:172`), `applyGeneration` (`:173`) or `_importedLoaded` (`:2376`). No teardown hook exists in the plugin object (`:6893-6972`). Whether the host reloads the ESM module on plugin unregister is UNVERIFIED, so the persistence of these values across a true unload cannot be confirmed from this file.

**Why it matters.** If the module is not reloaded, a stale `OWNED_GATEWAY`, stale consumer count (`:182`, `:187`) or stale schema cache (`:1736`) survives a re-registration and changes behaviour of the next surface without any visible cause.

**Smallest fix.** Remove the two `globalThis` writes if nothing outside the template needs them, and reset the session-scoped maps/generations at the start of `register(ctx)` (`:6896`).

### Finding 6

**LOW — the unusable-skin warning fires on array identity, not content, so every refresh re-notifies the same defect.**
`plugin.template.js:5754`, `:5758-5765`

**What happens.** `unusableSkins` is produced by `useMemo` keyed on `[live, importedTick, owned]` (`:5754`); any `importedTick` bump (e.g. delete `:5650`, rename `:5707`, duplicate `:6084`) or any re-read that replaces `owned` (pack import `:6230`) creates a new array. The effect at `:5758-5765` depends on that array identity and calls `host.notify` whenever `length` is non-zero, with no gate on which skins are unusable. `refreshOwned` re-reads `/skins` after each of those actions (`:5649`, `:5706`, `:6177`, `:6230`, `:6273`, `:6306`, `:6322`, `:6341`), so a single permanently malformed backend row is re-announced after every mutation and every pane reopen.

**Why it matters.** A host-visible warning is raised repeatedly for an unchanged condition; it trains the user to ignore the notice and floods the notification channel on a host event that did not change the underlying data.

**Smallest fix.** Keep a ref of the last announced unusable-name list and notify only when the joined name list differs (the same content-gate pattern already used for replayed `skin.changed` events at `:3030`).

### Finding 7

**MEDIUM — async manage actions have no unmount guard and still refresh state and notify the host after teardown.**
`plugin.template.js:5649`, `:5706`, `:6177`, `:6230`, `:6273`, `:6306`, `:6322`, `:6341`, `:5581-5613`

**What happens.** Each handler has `try/catch/finally` for errors, but none has an `alive` flag. Each awaits a backend write and then calls `await refreshOwned()` and/or `host.notify` without checking that its pane is still mounted — e.g. remove (`:5648-5656`), rename (`:5706-5708`), pack export (`:6177`), pack import (`:6230`), pack delete (`:6273`), category create/delete (`:6306`, `:6322`) and category assign (`:6341`). Those calls run through the same ungated `refreshOwned` as finding 1.

**Why it matters.** A user who navigates away while a write is in flight still triggers backend reads, component state writes and host notifications for a surface that is gone; a subsequent reopen can race with that refresh over the same shared `OWNED_GATEWAY` map (`:1405-1409`).

**Smallest fix.** Ship one shared mount-epoch helper (e.g. a `useAlive()` ref checked before post-await side effects) and call it before each `refreshOwned()`/`host.notify()` in these handlers; fold it into the same fix as finding 1.

## What this brief assumed that is false

- The brief says "AGENTS.md §3.4 **and §5** are KNOWN-STALE, they describe retired `hermes-boot-*` writes". §3.4 does (`AGENTS.md:86-91`), but §5 (`AGENTS.md:163-205`) is the verification-command section and contains no `hermes-boot-*` claim; the campaign plan names §3.4 and `DELEGATEDAGENTS.md:91-96`, not §5 (`docs/PLANS/PLAN-V2.2-CODE-REVIEW-CAMPAIGN.md:85-88`). Only §3.4 was treated as stale.
