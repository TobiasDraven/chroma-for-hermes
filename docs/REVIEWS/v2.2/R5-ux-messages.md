# R5 — Messages against controls
HEAD: 159d177b84b3a1f683ed073f9855d38028c77d1d | Verdict: APPROVE | 17 findings

Read-only code walkthrough on the stated HEAD, tree clean. `T:` = `chroma/desktop/plugin.template.js`
(the source of truth; the shipped `plugin.js` is generated and was not quoted), `B:` =
`chroma/dashboard/plugin_api.py`. Verdicts: **TRUE** = a control exists and does what the words
say; **PROMISE-WITHOUT-CONTROL** = the words imply an act no control performs; **MISLEADING** =
a control exists but cannot deliver the words in the stated state; **DEAD-END** = the message
cannot be reached, or reaching it leaves no next step. Host-supplied facts not present in this
repo (SDK error shape, `previewTheme`, gateway socket state) are called out as UNVERIFIED.

## Summary table

| Message | file:line | What it promises | Control that delivers it | Verdict |
|:--|:--|:--|:--|:--|
| `Imported X` | T:1441 | a gateway skin was minted | B:658-830 (`POST /import`) | TRUE |
| `Imported X for this Desktop only - the gateway-skin backend is not installed…` | T:1445 | local apply, no sync | T:5789-5810, `_rest` absent | TRUE |
| `Imported X for this Desktop only - the gateway skin was not created (why)` | T:1451 | local theme kept, no gateway skin | T:5817-5822 | TRUE |
| `X is not registered with Desktop yet… Reload Desktop and try again` | T:2456 | reload republishes the theme | T:6930-6939, T:474-483 | TRUE |
| `X could not be handed to Desktop… Reload Desktop and try again` | T:2461 | reload repairs a throw/no-provider | T:2403-2445 (no reload-dependent branch) | PROMISE-WITHOUT-CONTROL |
| `X synchronized, but its appearance record could not be saved for restart` | T:3210 | session-only persistence | T:3206, T:2557-2561 | TRUE |
| `X is active here, but the connected gateway could not apply "…"` | T:3234 | gateway attempted and failed | T:3183 | TRUE |
| `X applied for this session but could not be saved for restart` | T:3267 | session-only apply | T:3261-3269 | TRUE |
| `A theme could not be drawn: …` / `This theme could not be drawn.` / `Try again` | T:5380, 5393, 5398 | a way back after a render throw | T:5384-5386 | TRUE |
| `Could not save your favourites` | T:5454 | no star was persisted | T:2665-2672 | TRUE |
| `Starred X` / `Unstarred X` | T:5460-5463 | the rail shows the change | T:6684-6693 | TRUE |
| `Switch to another theme before deleting this one` | T:5624 | switching unblocks Delete | T:5885-5903 | TRUE |
| `Removed local-only import X from this Desktop` | T:5654 | card and boot record removed | T:1333-1343 | TRUE |
| `Deleted X (files kept in skins/.chroma/_trash/)` | T:5655 | a recoverable trail | B:983-1095 moves files; no restore route/button exists | PROMISE-WITHOUT-CONTROL |
| `Removed the record for X` | T:5655 | vanished-file sweep | B:1019-1041 | TRUE |
| `Delete failed: …` | T:5658 | no delete occurred | B:1030-1035, 1084-1090 (rollback) | TRUE |
| `Rename failed: Chroma has no record… Fork it into a new skin instead` | T:5668 | Fork is the way out | T:3690-3700 (but T:3866 hides Rename for that card) | DEAD-END |
| `Renamed. The CLI may still name "X"; set scope to Everywhere and re-apply…` | T:5701 | scope switch + re-apply repairs it | T:6632-6642, T:5885-5903 | TRUE |
| `Renamed to X` | T:5708 | file and mirrors moved | B:1101-1224, T:1351-1371 | TRUE |
| `Exported X as <file>` | T:5724 | a YAML file was saved | T:2359-2369, B:1252-1260 | TRUE |
| `Exported N skins as <file>` | T:5740 | every owned skin exported | B:1266-1283; `unreadable` dropped at B:1282 | MISLEADING (F5, F6) |
| `Export failed: …` (skin/all/pack) | T:5726, 5742, 6180, 6255 | no file was written | B:1249, 2901-2902 | TRUE |
| `N theme(s) could not be drawn and were skipped` | T:5762 | bad entries skipped, rest kept | T:5330-5338 | TRUE |
| `Import failed: …` | T:5833 | no theme was imported | T:1111-1141, 1013-1029 | TRUE |
| `Preview ended.` / `Previewing X. It reverts in 10 seconds.` | T:5861, 5874 | host-side revert | T:5855-5875 (host `previewTheme` UNVERIFIED) | TRUE (UNVERIFIED control) |
| `Mode switch failed: …` | T:5920 | native-theme path reports failure | T:5911-5924; scene path silently reverts at T:5936 | DEAD-END (F11) |
| `Skin saved` / `X was rewritten in place` | T:5983-5987 | the owned skin file changed | B:1914-2088 | TRUE |
| `Override saved` / `X now uses your colours` | T:6018-6022 | override record written | B:2100-2187, T:6005 | TRUE |
| `Reset in the editor puts the shipped palette back` | T:6022 | Reset control exists | T:4910-4919, T:6036-6075 | TRUE |
| `Restart Hermes to enable the editor` | T:2317-2319 | a 404 means routes are unmounted | B:1817 exists; B:1665-1669 404 also means a missing transport | MISLEADING (F8) |
| `The gateway half is not installed` / `Install it, restart Hermes` | T:2327-2328 | backend missing | T:1430-1432 | TRUE |
| `Save failed: …` / `Nothing was changed, and nothing was thrown away` | T:2334-2335 | draft kept, disk unchanged | B:2171-2177, 2051-2060 | TRUE |
| `Override reset` / `back to the palette it shipped with` | T:6062-6067 | authored palette restored | B:2190-2237, T:6052-6057 | TRUE |
| `Skin duplicated` / `X is now a skin you own` | T:6114-6119 | new owned skin written | B:2418-2523 | TRUE |
| `That name is taken` / `A skin or built-in already holds that name` | T:2021-2023 | a 409 collision must be resolved | B:2453-2458 auto-suffixes instead of 409 | MISLEADING (dead branch) |
| `Duplicate refused` / `Fix the name or colour it names` | T:2035-2037 | a fixable 400 | B:2430-2443 | TRUE |
| `Duplicate failed` / `Nothing was changed. Your palettes are still here.` | T:2048-2050 | files rolled back | B:2482-2491, 2512-2519 | TRUE |
| `Saved as a new skin` / `X is yours now` | T:6142-6147 | new owned skin | B:2418-2523 | TRUE |
| `Pack name "X" is not a slug` | T:6164 | local validation | T:6163 | TRUE |
| `No skins to pack — the current filter is empty` | T:6168 | empty-filter guard | T:6167 | TRUE |
| `Pack exported` / `N skin(s) travelled with it` | T:6178, 6253 | bundle file saved | B:2839-2905, T:2359-2369 | TRUE (once the route accepts the members) |
| `That is not a Chroma pack` / parse detail | T:6192 | paste rejected locally | T:2182-2226 | TRUE |
| `Ready to import N skin(s); N already identical` / `N name collision(s)…` | T:6203-6204 | dry-run grouped by status | T:2231 reads `preview.plan`; B:3121 sends `skins` | MISLEADING (F1) |
| `Preview failed: …` | T:6208 | nothing written | B:2925-2992 | TRUE |
| `Nothing is written until you confirm. A collision you leave as a rename…` | T:6462 | per-collision controls exist | no collision rows are ever rendered (F1) | PROMISE-WITHOUT-CONTROL (F1) |
| `Pack imported` / `0 skin(s) written` / `Every skin in the bundle is now owned by you` | T:2274-2276 | successful writes counted | T:2270 reads `applied.applied`; B:3256 sends `imported` | MISLEADING (F2) |
| `That pack has no members to export` | T:6244 | empty-pack guard | T:6242-6245 | TRUE |
| `Pack deleted` / `Removed X and N skin(s)` / `The skins moved to skins/.chroma/_trash/` | T:6277-6279 | all named skins trashed | B:3322-3337 skips missing and unindexed members | MISLEADING (F9) |
| `Delete failed: …` (pack/category) | T:6282, 6329 | no record removed | B:3339-3353, 2335-2343 | TRUE |
| `Give the category an id` | T:6297 | form guard | T:6296 | TRUE |
| `Category created` / `Filed under X` | T:6307 | category record written | B:2286-2320 | TRUE |
| `Category already exists` / `Pick a different id` | T:1675-1676 | duplicate id only | B:2305-2314 also 409s a built-in id | MISLEADING (F16) |
| `Category not created` / `The id or title was rejected` | T:1684-1685 | fixable 400 | B:2294-2304 | TRUE |
| `Category not created` / `The backend refused the create` | T:1692-1693 | atomic refusal | B:1526-1537 | TRUE |
| `Category deleted` / `Skins filed under it fall back to their measured shelf` | T:6325-6326 | fallback classification | B:2323-2346, T:1643-1663 | TRUE |
| `Filed X under Y` / `Reset X to its measured shelf` | T:6345-6346 | index field updated | B:1914-2088 (`category`), T:6339 | TRUE |
| `Category assignment failed: …` | T:6349 | no assignment | B:1954-1961 | TRUE |
| `Core is always on. A pack adds its own skins; nothing is deleted.` | T:4509 | view-only filter | T:2846-2851 | TRUE |
| `X is on — click to hide it` / `Show the X pack` | T:4533 | toggle works | T:2900-2905 | TRUE |
| `N skins hidden by these packs` | T:4548 | honest hidden count | T:6375 | TRUE |
| `Manage packs…` | T:4560 | second-level management opens | T:4553-4563 | TRUE |
| `The twelve colour families are measured and fixed. These are your own shelves.` | T:4574 | built-ins read-only | T:2957-2974 | TRUE |
| `No categories of your own yet.` | T:4589 | empty user list | T:4587-4589 | TRUE |
| `Delete this category. Skins filed under it fall back to their measured shelf.` | T:5251 | delete control | T:6316-6333 | TRUE |
| `No user categories yet` / `Create your own shelf…` | T:5232-5233 | Create control | T:4590-4619 | TRUE |
| `No packs yet` / `Save your filtered skins as a pack, or import one…` | T:5263 | both controls offered | T:6406-6419, but T:6162 → B:2863 fails (F5) | MISLEADING (F5) |
| `Save this pack as a self-contained bundle…` / `Drop the pack record, or the record and the skins it names` | T:5209, 5219 | export/delete controls | B:2839-2905, 3276-3362 | TRUE |
| `Pack X is incomplete` / `member(s) are missing: … Re-import it, or export it as it stands.` | T:2173-2176 | advice with a remedy | function never called (definition at T:2168 only) | DEAD-END (F15) |
| `New (N)` / `Identical — skipped (N)` / `Collides — choose (N)` | T:5303-5305 | dry-run counts | T:2230 (wrong field) | MISLEADING (F1) |
| `— none —` | T:5300 | empty group | T:5300 | TRUE |
| `Delete the X record AND its skins?` / `The pack record and every skin it names go to the trash.` | T:2286-2288 | all members trashed | B:3322-3337 skips some | MISLEADING (F9) |
| `Close (Escape)` / `Close the editor (Escape)` | T:4489, 4763 | closes dialog and restores focus | T:3334-3382 | TRUE |
| `Chroma has no record of this skin. Only Delete … and Fork … will work.` | T:4705 | controls match | T:5101 hides gear, T:5102 keeps Fork | TRUE |
| `Your own skin: Save rewrites its file in place.` / `Saving stores an override…` | T:4707, 4710 | door chosen by ownership | T:5957-5960 | TRUE |
| `Carries your override. Reset puts the shipped palette back.` | T:4709 | Reset control | T:4910-4919 | TRUE |
| `Caps N colours · N KB` / `The writer enforces these caps` | T:4794-4800 | schema-driven caps | B:1847, B:555-556 | TRUE |
| `applies to both modes` | T:4817 | typography in both palettes | T:4099-4111 | TRUE |
| `Advisory targets:` / `Marked, never refused — it is your skin.` | T:4840-4847 | advisory only | T:4203-4224 | TRUE |
| `Unsaved changes.` | T:4859 | dirty comparator | T:4660 | TRUE |
| `Write these colours as a brand-new skin you own` / `Save as new` | T:4895, 4940 | fork writes a new skin | B:2418-2523 | TRUE |
| `Delete your override and put the shipped palette back` / `Reset` | T:4916, 4918 | drop override | T:6036-6075 | TRUE |
| `Rewrite your own skin file in place…` | T:4269, 4926 | in-place save | T:5957-5960 | TRUE |
| `Edit this skin: recolour it and save your own override` | T:3670 | an *override* is written | T:5957-5960 rewrites an owned skin in place | MISLEADING (F7) |
| `Fork this skin into a new skin you own — the source file is untouched` | T:3695 | new file only | B:2474-2523 | TRUE |
| `Star this skin: it joins the favourites rail on the left` | T:3654 | rail appears | T:5448-5464, 6684-6693 | TRUE |
| `Preview this theme for 10 seconds, then revert` / `Preview 10s` | T:3597, 3603 | host preview + timed revert | T:5867-5875; `previewTheme` UNVERIFIED | PROMISE-WITHOUT-CONTROL (F12) |
| `Not a hex colour — try/use #rrggbb` | T:4182, 4195 | invalid input rejected | T:2792-2798 accepts `#rgb`/`#rgba`/`#rrggbbaa` and silently drops alpha | MISLEADING (F10) |
| `below/meets the N:1 advisory target` / `not a colour that can be measured` | T:4208-4209 | honest ratio | T:4120-4125 | TRUE |
| `File this skin under a category. Empty resets to its measured shelf.` | T:3787 | assignment cleared | T:6335-6353, B:2041-2042 | TRUE |
| `Save this skin as hand-editable YAML you can edit and re-import` | T:3801 | YAML file | B:1230-1260 | TRUE |
| `Delete anyway? Chroma has no record… It goes to the trash.` / `Delete? It goes to the trash.` | T:3751-3752 | recoverable destination implied | B:983-1095 moves files; no restore route/button | PROMISE-WITHOUT-CONTROL (F3) |
| `Chroma has no record of this skin. Only Delete with confirmation can remove it.` | T:3871 | forced delete | B:1043-1075 | TRUE |
| `Edited: this card paints your override, not the shipped palette` | T:3565 | effective palette shown | T:6755, T:4000-4021 | TRUE |
| `Desktop only — the CLI cannot use this theme` | T:3392 | no transport | T:3288-3290 | TRUE |
| `Gateway skin — the CLI and every connected Desktop follow this theme` | T:3395 | broadcast succeeds | T:3171-3243; socket state not consulted | MISLEADING (F13, UNVERIFIED) |
| `Gateway skin, but scope is "This profile" — the CLI will NOT follow…` | T:3394 | scope suppresses broadcast | T:3178 | TRUE |
| `Running without GET /schema — using the editor own defaults` | T:1858-1859 | user is told about defaults | never called (definition only) | DEAD-END (F14) |
| `Gateway-skin backend not installed… rename, export and delete are unavailable` | T:6662 | manage actions disabled | T:5585-5588; Delete still offered for local imports at T:5162-5169 | MISLEADING |
| `Save every skin Chroma owns as one hand-editable bundle` / `Export all` | T:6530-6532 | every owned skin exported | enabled by `owned` at T:6529; B:1230-1283 iterates index only | MISLEADING (F4) |
| `Save the skins matching the current filter as a pack bundle` | T:6410 | filter exported as a pack | T:6162 sends catalogue names → B:2863 404 | MISLEADING (F5) |
| `Check what this bundle would do — nothing is written yet` / `Preview import` | T:6438 | dry-run preview | T:2230 (wrong field) | MISLEADING (F1) |
| `TweakCN preset name or URL…` / `Paste shadcn CSS…VS Code color theme` | T:6655-6656 | accepted formats | T:5780-5788, T:1013-1029 | TRUE |
| `Active theme: X — open Chroma` / `Open Chroma` / `Switch to dark/light mode` | T:6864, 6958, 6879 | navigation / mode toggle | T:6860-6863, 6960, 6843-6851 | TRUE |
| `No skins found` / `Try a different search.` / `Turn a pack on above` | T:2863-2867 | search or pack toggle recovers | T:2859-2868, 6571-6577 | TRUE |
| `Loaded build` (BUILD_STAMP) | T:6508 | identifies the shipped build | T:68, `scripts/regenerate.py` | TRUE |
| `Measured shelf` (option) | T:3791 | clear assignment | T:1643-1663 | TRUE |

## Findings

### F1 — The pack import preview reads a field the backend never sends
**Severity: critical.** `T:6438` promises "Check what this bundle would do — nothing is
written yet"; `T:5303-5305` prints `New (N)`, `Identical — skipped (N)`, `Collides — choose (N)`;
`T:6203-6204` reads a ready/collision count aloud; `T:6462` promises per-collision rename/skip
controls. The control is `groupImportPlan` at `T:2231`, which reads `preview.plan` and `row.to`.
The backend's dry run returns `skins: [{name, status, resolved}]` at `B:3117-3123` — no `plan`,
no `to`. Every group is therefore empty on every import: the user sees `0/0/0`, no collision
inputs, and a "Ready to import 0 skin(s)" announcement. On confirm, a real collision is
refused at `B:3167-3171` and the user gets `Import failed: …` at `T:6233` with no way to apply
the rename/skip the preview promised.
**Smallest fix:** in `groupImportPlan`, read `preview.skins` instead of `preview.plan` and
`row.resolved` instead of `row.to` (`T:2231`, `T:2236`). No backend change is needed.

### F2 — The "Pack imported" notice reads `applied.applied`
**Severity: high.** `T:2274-2276` promises `Pack imported / N skin(s) written /
Every skin in the bundle is now owned by you`. `packImportNotice` at `T:2270` counts
`applied.applied`; the confirm response is `{imported, skipped, categories}` at
`B:3252-3259`. A successful 3-skin import therefore reports "0 skin(s) written", and the
detail contradicts it by claiming every skin is now owned. `skipped` happens to match, so the
count shown is the skipped count only.
**Smallest fix:** `const written = applied && Array.isArray(applied.imported) ? applied.imported : []` at `T:2270`.

### F3 — The trash is a destination with no in-pane control
**Severity: high** (this is the lane's originating defect class). `T:3751-3752` says a deleted
skin "goes to the trash"; `T:5655` says "files kept in skins/.chroma/_trash/"; `T:2288` and
`T:6279` say the same for pack deletions. The movement is real (`B:983-1095`, `B:274-304`,
`B:3276-3362`). But there is no `GET /trash`, no restore route anywhere in `B:386-3387`, and
no pane call to `POST /trash/purge` (`B:3364-3387`) — grep of `T:` finds only the internal
`restoreScene()` for theme hand-offs, never trash restore. The trail ends at a directory the
pane cannot read, restore or purge.
**Smallest fix:** reword to "The file is moved to skins/.chroma/_trash/. Chroma has no in-app
restore." (If an in-app recovery surface is wanted, the smallest control is a Trash dialog with
restore + purge wired to two new backend routes — a feature, not a fix.)

### F4 — `Export all` is offered when the backend has nothing to export; the header badge is not an API count
**Severity: high.** `T:6530-6532` promises to "Save every skin Chroma owns" and enables the
button on `Object.keys(owned).length === 0` (`T:6529`). `listOwnedSkins` puts *every* `/skins`
row into that map, including unindexed orphans (`T:1407-1411`). `GET /export` iterates the index
only (`B:1266-1279`), so with one orphan and zero owned records the API returns `files: []`,
`exportArtifact` throws (`T:2345-2347`) and the user gets `Export failed: export returned no
files`. The adjacent badge at `T:6534` shows `visibleSkins.length` — catalogue + imports + live
+ backend rows *after* the pack filter (`T:6366`) — so a fresh install shows the full catalogue
count while `GET /skins` (`B:491`) and `GET /export` (`B:1279`) both count 0.
**Smallest fix:** drive the button from the API count (`payload.count`/`files.length`) or from
indexed rows only, and label the badge as "shown" rather than leaving it to imply ownership.

### F5 — `Save filter as pack` sends names the export route must refuse
**Severity: high.** `T:6410` promises "Save the skins matching the current filter as a pack
bundle". `exportPackFromFilter` builds `members` from `visibleSkins` (`T:6162`), which on a
default install is the entire embedded catalogue. `POST /packs/export` calls
`_owned_record(clean, index)` for every member (`B:2858-2863`) and 404s on the first built-in.
The flow can never succeed from the default state, and there is no owned-only filter control to
change it into a state where it can.
**Smallest fix:** filter `members` to names present in `owned` before posting, and reword the
button title to "Save the owned skins in the current filter as a pack bundle".

### F6 — Export-all's success message hides unreadable files
**Severity: medium.** `T:6529-6530` says "every skin Chroma owns"; `T:5740` reports
`Exported <payload.count> skins`. The backend deliberately collects failures under
`unreadable` (`B:1265-1273, 1282`); the pane never reads that field. A skin that failed to
export disappears from both the file and the message.
**Smallest fix:** append `— N unreadable` to `T:5740` from `payload.unreadable.length`.

### F7 — The Edit gear promises an override where an owned skin is rewritten
**Severity: medium.** `T:3670`: "Edit this skin: recolour it and save your own override". The
gear is rendered for every non-unindexed scene (`T:5101`), including skins in `owned`. The
Save door is chosen by ownership (`T:5957-5960`) → `PUT /skins/{name}` (`T:1537-1549`) and the
success notice correctly says "was rewritten in place" (`T:5986`). The tooltip names the wrong
write for owned skins.
**Smallest fix:** use a neutral tooltip — "Edit this skin: recolour it and save" — as the
existing `OWNED_SAVE_REASON` at `T:4269` already does for the button.

### F8 — "Restart Hermes to enable the editor" is used for every 404
**Severity: medium.** `T:2317-2319` derives one instruction from `isMissingRoute` (`T:2297-2302`),
which treats any 404 as an unmounted route. The backend also returns 404 at `B:1665-1669` when a
scene's authored `theme-picker-<scene>-light/-dark.yaml` transport is absent, and at `B:1984`
for a skin it does not manage. No restart creates those files. A host with the routes mounted
but the transports missing is told to do something that cannot help.
**Smallest fix:** reserve the restart sentence for a 404 whose message names a route, and give
the missing-transport case its own sentence ("no authored palette on disk for this scene").

### F9 — The destructive pack confirm overstates what is trashed
**Severity: medium.** `T:2286-2288`: "The pack record and every skin it names go to the trash";
`T:6279`: "The skins moved to skins/.chroma/_trash/." `DELETE /packs/{slug}?withSkins=true`
skips members that are not in the provenance index and members without a file
(`B:3322-3337`), and the notice's own `removed` count (`T:6271, 6278`) can be smaller than the
member list. The confirm promises all, the report admits fewer.
**Smallest fix:** "The record and every skin it names that Chroma owns and that still exists go
to the trash."

### F10 — Alpha is silently flattened; the hex validation text does not say so
**Severity: medium.** `T:4182` / `T:4195` say "Not a hex colour — try/use #rrggbb", but
`normaliseHex` (`T:2792-2798`) accepts `#rgb`, `#rgba`, `#rrggbb` and `#rrggbbaa` and truncates
to six digits; `normHex` does the same at `T:703-705`. The backend accepts only three or six
digits (`B:544`, `B:593-610`). A user who pastes an 8-digit value sees no complaint and no
warning that opacity was dropped — the documented loss is made invisible at the only place the
user could see it.
**Smallest fix:** when the accepted input is 4 or 8 hex digits, show "Alpha dropped — saved as
#rrggbb" beside the field.

### F11 — Mode-switch failure is silent on the Chroma-scene path
**Severity: medium.** `T:6592-6599` and `T:6876-6884` offer mode controls unconditionally.
`T:5920` has a "Mode switch failed" notice, but it is reachable only from the native-theme
branch (`T:5911-5924`). The Chroma-scene branch catches at `T:5936-5938` and only restores the
old `mode` state — no notice. A refused hand-off (`handOffFailureNotice`, `T:2451`) or a
rejected gateway sync leaves the user with a toggle that snapped back and no reason.
**Smallest fix:** add the same `host.notify` in the catch at `T:5936`.

### F12 — The preview pill promises a 10-second revert whose control is not in this repo
**Severity: medium (UNVERIFIED).** `T:3597` / `T:3603` promise "Preview this theme for 10
seconds, then revert". `startPreview` (`T:5867-5869`) returns silently when the host's
`previewTheme` is absent, so the click does nothing and no message explains it. Whether a given
Desktop supplies `previewTheme` cannot be confirmed from this repo (the SDK is external).
**Smallest fix:** hide the pill when `typeof api.previewTheme !== 'function'`, or notify
"Preview is not available in this Desktop" on the early return.

### F13 — The CLI badge does not condition its claim on the gateway socket
**Severity: low (UNVERIFIED).** `T:3395`: "Gateway skin — the CLI and every connected Desktop
follow this theme". `CliBadge` checks transport presence and local scope only (`T:3386-3390`);
`syncSceneToGateway` knows the socket state (`gatewayIsLive`, `T:1420-1428`) and warns only on
`open` (`T:3231-3236`). With a closed gateway the badge still promises a broadcast that the
apply path deliberately stays quiet about. Socket state at render time is host-supplied and
UNVERIFIED from code alone.
**Smallest fix:** consult `gatewayIsLive()` in the badge title, or reword to "Gateway skin —
follows while the gateway is connected".

### F14 — "Running without GET /schema" is never shown
**Severity: low.** `T:1858-1859` contains the ready-made notice, but grep finds only its
definition. The mount path that discovers a missing schema returns silently at `T:5538-5543`.
The editor does use its own defaults (`T:1764-1779`), so the promise is true — it is simply
never made.
**Smallest fix:** call `host.notify(schemaMissingNotice())` in the `!next` branch at `T:5538`.

### F15 — "Pack X is incomplete … Re-import it" is never shown
**Severity: low.** `packMissingNotice` (`T:2168-2177`) is defined but never called. `PackRow`
renders a bare "N missing" chip with a tooltip (`T:5193-5201`), which states the fact but drops
the remedy; the Import pack control does exist at `T:6418`, so the advice would be actionable if
it were rendered.
**Smallest fix:** render `packMissingNotice` in `PackRow`, or delete the unreachable helper.

### F16 — Category 409 is always described as "already exists"
**Severity: low.** `T:1675-1676` says "Category already exists / Pick a different id". The
backend returns 409 both for a duplicate id and for a built-in id (`B:2305-2314`). A user who
typed `neutral` is told the category exists (true of the built-in shelf) but not that built-in
ids are reserved.
**Smallest fix:** branch on the backend message for the built-in case: "That id is a measured
shelf; pick a different id."

### F17 — `Rename failed: Chroma has no record … Fork it` cannot be reached from its card
**Severity: low.** `T:5668` tells the user to fork an unindexed skin. The rename handler guards
that exact state (`T:5667`), but `ThemeCardActions` replaces the manage buttons with a single
Delete for `unindexed` scenes (`T:3865-3876`), so no Rename control can call it. The message is
dead code; the Fork control it points at *is* offered (`T:5102`), so the advice is sound if the
guard is ever reached through another surface.
**Smallest fix:** keep the guard (defence in depth) but drop the user-facing sentence to a
console warning, or leave Rename visible for unindexed cards so the advice is true.
## Hostile walks, in code

How a status reaches the pane: every catch builds its words from `e.message` and, for
409/400 branches, `e.status` (`T:2011`, `T:1669`, `T:2299`). The shape of an error thrown by the
host's `ctx.rest` is not defined in this repo — that specific hop is **UNVERIFIED**. The
backend status codes and their messages are directly readable in `B:`.

### 1. Import a TweakCN URL (`T:5780-5837`)

| Condition | What the user sees | Control | Way back? |
|:--|:--|:--|:--|
| Host slow | Button reads `Importing…`, disabled (`T:6657`). `fetch` aborts at 15s (`T:1122`) → `Import failed: TweakCN request timed out after 15s` (`T:5833`). The later backend `import` call has **no** timeout (`T:5818`). | `T:1121-1131`, `T:5835` re-enables after a settled call | If the backend call hangs: none. No cancel, button stays disabled. |
| API 400 | Local theme is already persisted and applied (`T:5789-5828`); notice becomes `Imported X for this Desktop only - the gateway skin was not created (…)` (`T:1451`), from `B:661-666`, `B:630-637`. | `T:5817-5822`, `T:5621-5662` to delete the local card | Yes — the local card can be removed. |
| API 500 | Same local-only warning, backend detail names the failed write/index/transport (`B:780-827`). Local record is **not** rolled back. | `T:5817-5822` | Yes, via Delete. |
| Store empty | No backend → `Imported X for this Desktop only - the gateway-skin backend is not installed…` (`T:1445`). Unknown preset → `Import failed: TweakCN did not return a preset…` (`T:1113-1115`). | `T:1442-1446`, `T:1111-1115` | Yes. |

### 2. Fork a skin from its card (`T:6098-6129`)

| Condition | What the user sees | Control | Way back? |
|:--|:--|:--|:--|
| Host slow | Fork button still reads `Fork` (`T:3699`); repeated taps are silently swallowed by `duplicating` (`T:6099`). No spinner, no timeout, no cancel. | guard at `T:6099` only | No feedback while pending. |
| API 400 | `Duplicate refused / The backend refused the fork: … / Fix the name or colour it names` (`T:2035-2037`) from `B:2430-2443`. | `T:2034-2037` | Yes — edit name/colour and retry. |
| API 500 | `Duplicate failed / … / Nothing was changed. Your palettes are still here.` (`T:2048-2050`); backend deletes the files it made (`B:2482-2491`, `B:2512-2519`). | `B:2482-2519` | Yes, and true. |
| Store empty | `_rest` null → `Duplicate failed: plugin backend not ready` (`T:2057`, `T:2048-2050`) — yet Fork is still offered (`T:3690-3700`) while the banner at `T:6662` lists only rename/export/delete as unavailable. | none | Nothing was written; no recovery needed. |

### 3. Rename (`T:5664-5714`)

| Condition | What the user sees | Control | Way back? |
|:--|:--|:--|:--|
| Host slow | Inline row shows `Saving…`, Save disabled (`T:3736`); Escape still cancels the row (`T:3725`). No timeout. | `T:3733-3737`, `T:3723-3726` | Yes. |
| API 400 | `Rename failed: <backend detail>` (`T:5710`); backend refuses unsafe/long/reserved names (`B:859-868`, `B:1112-1113`). | fix the name in the reopened row | Yes. |
| API 500 | Same prefix with a rollback note (`T:5710`); backend restores path, bytes and transports (`B:1208-1219`). | `B:915-980` | Yes, and true. |
| Store empty | `Rename failed: Chroma has no record… Fork it` (`T:5668`) is unreachable from the card — an unindexed card shows Delete only (`T:3865-3876`). See F17. | Fork at `T:5102` | Dead message, but Fork is available. |

### 4. Duplicate from the editor ("Save as new", `T:4684-4697`, `T:6134-6156`)

| Condition | What the user sees | Control | Way back? |
|:--|:--|:--|:--|
| Host slow | `Save copy` shows `Saving…` (`T:4898`); Cancel disabled (`T:4903`); the modal Close button is not disabled (`T:4759`). | `T:4759-4767` | Yes, but closing throws the colour draft away. |
| API 400 | Field-level `Use lowercase letters, digits and dashes` (`T:4688`), or the backend's message on the field (`T:4693`); prompt stays open. | `T:4864-4889` | Yes — draft intact. |
| API 500 | Same field message (`T:4695`), prompt stays open; backend rolled back (`B:2482-2519`). | `T:4686` cancel owns Escape (`T:4876-4883`) | Yes. |
| Store empty | Prompt opens (`T:4942`) and fails with `plugin backend not ready`; source untouched. | `T:4900-4907` | Nothing written. |

### 5. Delete (`T:5621-5662`)

| Condition | What the user sees | Control | Way back? |
|:--|:--|:--|:--|
| Host slow | `Deleting…`, Yes disabled (`T:3763`); No is **not** disabled (`T:3765-3773`). | `T:3765-3773` | Yes. |
| API 400 | Active skin is preempted with `Switch to another theme before deleting this one` (`T:5624`); backend would 409 too (`B:1016-1017`). | apply another card (`T:5885-5903`) | Yes. |
| API 500 | `Delete failed: …` with a rollback note (`T:5658`, `B:1084-1090`). | `B:230-250` | Yes. |
| Store empty | Local-only import → `Removed local-only import X from this Desktop` (`T:5654`) with card/store removal (`T:1333-1343`). Otherwise a real delete goes to the trash (F3). | `T:5629-5648` | **No in-pane recovery from the trash.** |

### 6. Create a category (`T:6292-6314`)

| Condition | What the user sees | Control | Way back? |
|:--|:--|:--|:--|
| Host slow | `Working…`, Create disabled (`T:4617`); modal Close remains enabled (`T:4485-4493`). | `T:4489` | Yes. |
| API 400 | `Category not created / The id or title was rejected. Nothing was changed.` (`T:1684-1685`), from `B:2294-2304`. | edit id/title (`T:4591-4610`) | Yes. |
| API 500 | `Category not created / The backend refused the create. Nothing was changed.` (`T:1692-1693`); atomic write at `B:1526-1537`. | same | Yes, and true. |
| Store empty | `No categories of your own yet.` (`T:4589`) / `No user categories yet` (`T:5232-5233`) with the Create form (`T:4590-4619`). | `T:4611-4618` | Yes. |

### 7. Delete a category (`T:6316-6333`)

| Condition | What the user sees | Control | Way back? |
|:--|:--|:--|:--|
| Host slow | Delete button shows `…` and is disabled (`T:5254`); Close remains available. | `T:4489` | Yes. |
| API 400 | This route has no 400 (`B:2323-2346`); a built-in id yields 409 and surfaces as a bare `Delete failed: '<id>' is a built-in category…` (`T:6329`) with no "measured shelf" explanation. | pick a different id | Weak — the message does not say what to do. |
| API 500 | `Delete failed: could not update the category store…` (`T:6329`, `B:1526-1537`); prior file intact. | retry | Yes, and true. |
| Store empty | 404 → `Delete failed: '<id>' is not a category Chroma manages` (`B:2341-2342`, `T:6329`). | close/refresh | Yes. |

### 8. Export a pack (`T:6159-6184` row export `T:6239-6259`)

| Condition | What the user sees | Control | Way back? |
|:--|:--|:--|:--|
| Host slow | `Working…` on the filter button (`T:6412`); row Export is disabled without a busy label (`T:5204-5213`). No cancel on the export itself. | modal Close (`T:4489`) | Yes if the modal is open, otherwise no feedback. |
| API 400 | `Export failed: pack member '<name>' has no skin file` / `… is not a skin Chroma manages` (`B:2861-2863` → `T:6180`/`T:6255`). The default filter is entirely catalogue skins (F5), so the first click always fails this way. | none from that surface | **No owned-only filter exists** — a dead end for the default state. |
| API 500 | `Export failed: could not write the pack record…` (`B:2901-2902`). | retry | Yes. |
| Store empty | `No skins to pack — the current filter is empty` (`T:6168`) or `That pack has no members to export` (`T:6244`). | change search / import a pack | Yes. |

### 9. Import a pack (`T:6186-6237`)

| Condition | What the user sees | Control | Way back? |
|:--|:--|:--|:--|
| Host slow | `Checking…` (`T:6440`) or `Importing…` (`T:6449`). Cancel is rendered but `confirmPackImport` ignores clicks while `packBusy` (`T:6217`); a late resolve can repopulate state after Cancel. | `T:6452-6459` toggles flags only | Partial — a late response can resurrect the preview. |
| API 400 | Local parse failure → `That is not a Chroma pack / <reason>` (`T:6192`); dry-run validation → `Preview failed: …` (`T:6208`, `B:2925-2992`); confirm collision → `Import failed: … import the renamed bundle` (`T:6233`, `B:3167-3171`) — but the rename inputs are never rendered (F1). | `T:6425-6432` (edit JSON by hand) | Only by hand-editing the bundle. |
| API 500 | `Import failed: the pack import failed part-way (…); everything it wrote was rolled back` (`T:6233`, `B:3238-3246`); the textarea text survives (`T:6228` runs only on success). | retry | Yes, and true. |
| Store empty | Preview announces `Ready to import 0 skin(s); 0 already identical` (`T:6204`, F1); a successful write is reported as `0 skin(s) written` (F2), with `Pack imported` (`T:2274`). | `T:6446-6450` | Yes, but the report is false. |

### 10. Purge trash

There is no pane surface. `POST /trash/purge` exists at `B:3364-3387` (and refuses a negative
retention at `B:3369-3374`), but grep of `T:` finds no call to it and no restore route exists.

| Condition | What the user sees | Control | Way back? |
|:--|:--|:--|:--|
| Host slow / 400 / 500 / store empty | Nothing — the flow cannot be entered from Chroma. Whether some host scheduler calls the route is UNVERIFIED from this repo. | none in pane | **Dead-end: files go into the trash and no pane control can read, restore or purge them.** |

### 11. Switch mode (`T:5905-5939`, chip `T:6843-6851`)

| Condition | What the user sees | Control | Way back? |
|:--|:--|:--|:--|
| Host slow | No busy state; repeated clicks queue through `gatewaySyncQueue` (`T:3240`). | `T:5933-5935` | Yes. |
| API 400 / 500 | No API call on this path. | — | — |
| Store empty | Native theme → `setMode` plus `persistAppearance` (`T:5911-5924`); Chroma scene → `applyOverride(null)` is skipped and a refused hand-off silently snaps the toggle back (`T:5936-5938`, F11). | `T:5917` / `T:5933` | The silent case leaves no explanation. |

### 12. Open the editor and save (`T:5944-6034`)

| Condition | What the user sees | Control | Way back? |
|:--|:--|:--|:--|
| Host slow | `Saving…`, Save disabled (`T:4924, 4929`); Close is still enabled (`T:4759`) but closing discards the dirty draft. | `T:4759-4767` | Yes, with loss of edits. |
| API 400 | `Save failed: <detail> / Nothing was changed, and nothing was thrown away. The <override\|skin> write did not go through.` (`T:2334-2335`); backend names the bad role/colour (`B:1763-1777`). Draft stays dirty (`T:6025-6030`). | fix the field | Yes, and true. |
| API 500 | Same notice with the backend rollback text (`B:2171-2177`, `B:2051-2060`). | retry | Yes, and true. |
| Store empty | No override → `No override yet.` / `Saving stores an override…` (`T:4858`, `T:4710`); Save disabled until dirty (`T:4056`, `T:4924`). A missing `/schema` is never mentioned (F14). | `T:4921-4930` | Yes. |

**Flows that can reach a state with no way back:** delete → trash (F3, irreversible from the
pane); export a pack from the default filter (F5, the surface cannot produce a valid request);
import a tweakcn URL while the backend `import` call hangs (no cancel — F1 flow slow row);
pack-import confirm while a request hangs (Cancel is offered but ignored until the promise
settles); preview on a host without `previewTheme` (silent no-op — F12); mode switch on a Chroma
scene (silent snap-back — F11).
## Counts: pane versus API, and the `-light`/`-dark` trap

| Count shown | file:line | API count | file:line | Agree? |
|:--|:--|:--|:--|:--|
| Header badge `${visibleSkins.length}` | T:6534 | `GET /skins` → `count: len(skins)` | B:491 | **No.** The badge counts catalogue + imports + live + backend rows *after* the pack filter (T:6366); the API counts owned + unindexed rows only. A fresh install shows the whole catalogue while the API returns 0. |
| `Exported N skins as <file>` | T:5740 | `GET /export` → `count: len(files)` | B:1279 | Number agrees, scope does not: `unreadable` entries (B:1282) are omitted from the message (F6), and the button is enabled by a different set (F4). |
| Packs badge `packCountLabel(packs)` | T:6394, T:2145-2148 | `GET /packs` → `count: len(packs)` | B:2830 | Yes — both count pack records. |
| Pack row `packMemberSummary` | T:2157-2165 | per-pack `count` | B:2825 | Yes in practice: the pane ignores `count` and falls back to `members.length`, which is the same number. It also subtracts `missing` (B:2818) for a "N of M skins present" line. |
| Preview `New / Identical / Collides` | T:5303-5305 | dry-run `skins.length` by status | B:3121 | **No — always 0** (F1). |
| `N skin(s) written` | T:2275 | confirm `imported.length` | B:3256 | **No — always 0** (F2). |
| `N skin(s) travelled with it` | T:6178, 6253 | bundle `skins.length` | B:2886 | Yes, but the request can be refused for catalogue members (F5). |
| `Removed X and N skin(s)` | T:6278 | `removedSkins.length` | B:3362 | Yes. |
| `N skins hidden by these packs` | T:4548, T:6375 | no API counterpart | — | Locally derived from the filter; internally consistent. |
| Group headings `Title (N)` | T:6719 | no API counterpart | — | Locally derived; consistent. |
| `Favourites (N)` | T:4999 | no API counterpart | — | Locally derived; consistent. |
| `Caps N colours · N KB` | T:4797-4800 | `caps` | B:1847, B:555-556 | Yes. |

**The transport trap itself is guarded, not live.** The backend mints `<name>-light.yaml` /
`<name>-dark.yaml` (`B:2639-2676`) and `theme-picker-<scene>-light/-dark.yaml` (`B:1630-1686`),
but excludes both from the listing (`_derived_transport_names`, `B:2539-2567`; the unindexed
scan at `B:459`), from the capacity count (`B:2570-2588`), and from export by iterating the
index only (`B:1266-1279`). The pane builds cards from `/skins` rows (`T:5347-5358`) and never
counts transport files. No pane count double-counts them. The real mismatches above are
scope confusion (badge) and response-key mismatches (F1, F2) — not transports.

## Buttons versus declared routes

All 19 `_rest` call sites in the template (`T:1387, 1403, 1472, 1477, 1486, 1504, 1519,
1528, 1545, 1581, 1608, 1618, 1626, 1745, 2060, 2077, 2085, 2096, 2102`) resolve to routes
declared in `B:`: `POST /import` (658), `GET /skins` (386), `DELETE /skins/{name}` (983),
`POST /skins/rename` (1101), `GET /export` (1230), `GET /overrides` (2090),
`PUT /overrides/{scene}` (2100), `DELETE /overrides/{scene}` (2190), `PUT /skins/{name}`
(1914), `GET/POST /categories` (2268, 2286), `DELETE /categories/{cat_id}` (2323),
`GET /schema` (1817), `POST /skins/duplicate` (2418), `GET /packs` (2772),
`POST /packs/export` (2839), `POST /packs/import` (3068), `DELETE /packs/{slug}` (3276).
**No action button calls a nonexistent route.** The inverse defects are recorded above:
`POST /trash/purge` (`B:3364`) has no button and there is no restore route at all (F3); and
two offered buttons call real routes that refuse the pane's default input (`T:6410` → F5;
Fork at `T:3690` with no backend → flow 2, store-empty row). `GET /skins/{name}` (`B:1884`) is
declared but unused by the pane; that is harmless.

## What this brief assumed that is false

1. **"Reworded on 2026-11-29" is true only for one string.** The phrase "recoverable from the
   Chroma trash" does not appear at this HEAD, but the destination is still promised in four
   places (`T:3751-3752, 5655, 2288, 6279`) and the class of defect — a message naming a control
   the pane does not have — is still live (F3). The reword did not retire the finding.
2. **The `-light`/`-dark` transport trap is not a live count mismatch here.** The brief's
   parenthetical implies transports are being counted somewhere. They are not: the backend
   excludes them in four places (`B:459, 2539-2567, 2580-2586, 1266-1279`) and the pane never
   enumerates files. The measured mismatches are the header badge versus `/skins`/`/export`
   scope (F4), `preview.plan` versus `skins` (F1), and `applied.applied` versus `imported` (F2).
3. **"Any action button offered while the backend route does not exist" has no positive answer.**
   Every `_rest` path maps to a declared route. The actual inverse defects are an unexposed
   purge route, a non-existent restore route, and routes that exist but reject the pane's
   default payload (F5).
4. **The wording "every string a user can read" includes strings that are never rendered.**
   `schemaMissingNotice` (F14), `packMissingNotice` (F15) and the unindexed-rename notice (F17)
   are written in the template but unreachable; they are reported as DEAD rather than shown.
5. **The status-to-message hop is not verifiable from this repo.** `error.status` at `T:1669,
   2011, 2299` depends on the host's `ctx.rest` error shape; `previewTheme` (`T:5867`) and the
   gateway socket atom (`T:1420-1428`) are host-supplied. Findings F12 and F13 are explicitly
   marked UNVERIFIED rather than asserted.

