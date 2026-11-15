# Plan — an owned skin must always be visible, and a fork must never dead-end

**Defect (2026-11-16, live).** The Captain reinstalled. A fork he made earlier
(`dark-lcars-copy`) still had its YAML and its index record, but the pane showed no
card for it, so it could not be deleted — and duplicating the same source again
produced the same name and hit `409 skin 'dark-lcars-copy' already exists`. He was
stuck between a skin he could not see and a name he could not reuse.

**Two faults, one shape: two stores, no single truth.**

1. **The grid is built from the catalogue, not from ownership.** `SKINS`
   (generated) + `IMPORTED_SKINS` (Chroma's own store) + `live` (only skins that
   fired `skin.changed` during this session). The backend's `/skins` listing is
   used ONLY to mark `owned` on cards that already exist. A skin the backend owns,
   whose Desktop-side record did not survive a reinstall, therefore has no card,
   while the backend quite correctly refuses its name.
2. **The fork name is guessed, then policed.** `duplicateSlug()` always proposes
   `<name>-copy`, the backend rejects a collision with 409, and the modal has no
   remedy beyond "choose another name" — which the user cannot do usefully when
   the conflicting skin is invisible.

## The fix

**One rule: the backend's listing is the source of every owned skin, and the
backend grants a free name rather than refusing.**

### A. Backend — `chroma/dashboard/plugin_api.py`

1. `GET /skins` rows carry the palettes: `lightColors`, `darkColors`, read from the
   file we already open for typography. A row is enough to draw a card and to
   register a Desktop theme.
2. `GET /skins` also reports **unindexed** skins: top-level `*.yaml` files in the
   skins dir that have no index record and are not per-mode transports (skip
   anything matching the transport prefix, and skip `.chroma/`). They are returned
   with `owned: false, unindexed: true, source: "orphan"`. Nothing on disk may be
   invisible.
3. `POST /skins/duplicate` picks the first free name instead of refusing:
   `<base>`, then `<base>-2`, `<base>-3` … up to a bounded count (say 50), chosen
   INSIDE the index lock and checked against both the index and the filesystem.
   The response returns the name actually used. A 409 remains only for a name that
   is a built-in (CORE_NAMES) or otherwise forbidden — never for a collision.
4. `DELETE /skins/{name}` accepts an unindexed skin: file exists, no record. It
   trashes the file and reports `deleted: true` without touching the index (there
   is no record to pop).

### B. Pane — `chroma/desktop/plugin.template.js`

1. Cards are built from the backend listing too: for every owned or unindexed row
   whose name is not already in `SKINS`, `IMPORTED_SKINS` or `live`, synthesise a
   scene from the row's palettes (`normalizeLiveSkin`-shaped) with
   `source: 'backend'`, and register its theme so it can be applied
   (`modeSupport` from which palettes the row carries).
2. `owned` marks those cards, so the manage actions (delete, rename, export) exist
   for the one skin the user cannot otherwise reach.
3. Duplicate uses the name the backend returned, in the toast and in the card, not
   the name it asked for.

## Invariants to test

- A row without a Desktop record still becomes a card, and its delete works.
- A duplicate of a name that exists yields `<base>-2`, and the pane shows that name.
- `GET /skins` never hides a top-level YAML; a transport file is never counted.
- A skin that is both indexed and unindexed-by-name cannot be reported twice.

## Out of scope

- The trash sweeper (separate).
- Renaming an orphan (delete + re-import is enough today).
