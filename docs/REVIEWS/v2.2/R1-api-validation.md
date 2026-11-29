# R1 — API & validation review (read-only lane)

**Verdict: NOT APPROVED — 8 findings (1 HIGH, 4 MEDIUM, 3 LOW).**
No finding in this report was inferred from reading alone: each was reproduced through
the real router with a pinned temp home.

## Pinned artefact and method

| Item | Value |
|:--|:--|
| Target | `C:\DEV\hermes-theme-picker\chroma\dashboard\plugin_api.py`, 3387 lines |
| sha256 / mtime | `3f3941c46604812947e7856e5df346794bd1dcb7bc284d106fe3c682463d2aca`, 2026-11-24 14:39:51 +0200 |
| Revision check | `git show 159d177:<path> \| sha256sum` = the same hash; `git diff 159d177..HEAD -- <path>` = 0 bytes |
| HEAD note | HEAD was `159d177` at review start and moved concurrently to `0cd809d` (docs-only: `00-baseline.md`, `TASKS.md`). The reviewed file is byte-identical at both. |
| Docs read in order | `AGENTS.md` (§3.4 and §5 treated as claims), `docs/PLANS/PLAN-V2.2-CODE-REVIEW-CAMPAIGN.md`, `docs/SPEC.md`, target file |
| Interpreter | `C:/Users/malan/AppData/Local/hermes/hermes-agent/venv/Scripts/python` — first working candidate: fastapi 0.133.1, pydantic 2.13.4, starlette 1.3.1, httpx 0.28.1, pytest 9.1.1. The candidate named in the brief lacks pytest. `PYTHONPATH` unset on every run. |
| Isolation | `HERMES_HOME` pinned to a fresh `tempfile.mkdtemp()` per case (module override **and** env). Probe scripts live outside the repo at `C:\Users\malan\AppData\Local\hermes\profiles\faris\cache\scratch\r1-probe\` (`probe.py`, `probe2.py`, `probe3.py`, `tracebacks.py`, `results.json`). No repo file was written except this report. |
| Baseline | `<venv>/python -m pytest tests/ -q` with pinned home: **282 passed, 4 skipped, 18 subtests passed** in 118.72 s. Every finding below is outside that suite. |
| Earlier harness artifact (discarded) | Loading the module by path without `sys.modules[spec.name] = mod` makes pydantic raise `PydanticUserError` on every body model. Those first-run 500s were **not** counted; the harness was fixed and all cases re-run. |

**Exception-shape convention (measured).** With `TestClient(..., raise_server_exceptions=False)`,
an unhandled exception produces HTTP 500 with plain-text body `Internal Server Error` and **no
JSON `detail`** (production uvicorn shape). An explicit `HTTPException` produces
`{"detail": "..."}`; where the detail interpolates `{exc}`, the raw OS/parser text and, in
some cases, the absolute home path are returned to the client.

## Findings

### F1 — HIGH — `POST /import`: wrong-typed colour buckets crash the endpoint (unhandled 500)

`ImportRequest.theme` is `dict[str, Any]` and `_validate_colors` (`plugin_api.py:613-637`)
**skips any bucket that is not a dict**. `import_skin` then calls `.get()` on that value
(`:702`, `:742`). Reproduced with fresh home:

- `{"name":"a","theme":{"colors":[1]}}` → 500 `Internal Server Error`;
  `AttributeError: 'list' object has no attribute 'get'` at `plugin_api.py:702`.
- `{"name":"a","theme":{"colors":7}}` → same crash (`:702`).
- `{"name":"a","theme":{"colors":{"background":"#000000"},"darkColors":[1]}}` → 500;
  `AttributeError: 'list' object has no attribute 'get'` at `plugin_api.py:742`.

Expected: a named 400 at the boundary, as the route already does for bad hex values.
Fix direction: validate that `colors`, `darkColors` and `lightColors` are objects (or absent)
before `_validate_colors`/`pick` uses them; do not let a truthy non-dict reach `.get()`.

### F2 — MEDIUM — `POST /trash/purge`: unbounded positive integer overflows into an unhandled 500

`purge_trash` (`:3365-3376`) refuses negative days but accepts any positive Python int;
`datetime.now(...).timestamp() - retention_days * 86400` overflows float conversion.
Reproduced: `POST /api/plugins/chroma/trash/purge?retention_days=` + `10**400` → 500 plain
text, `OverflowError: int too large to convert to float` at `plugin_api.py:3376`
(captured with `raise_server_exceptions=True`). `0` → 200, `-1` → 400, `1.5`/empty → 422.
Fix direction: bound the query param (e.g. 0..36500) or clamp the arithmetic; return 400.

### F3 — MEDIUM — Pack slug has no length cap: 500 and absolute-path disclosure on export and import

`_slugify` (`:2617-2619`) only restricts the alphabet. `POST /packs/export` (`:2850-2851`,
`:2889-2902`) writes `_pack_path(slug)` with no length check; `POST /packs/import`
(`:3085-3087`, `:3223-3231`) does the same. Reproduced with `name = "p"*248` and `members: []`
→ HTTP 500 with JSON detail containing `[Errno 22] Invalid argument` **and the full
`C:\Users\...\skins\.chroma\packs\...` path**. A 300-char import name also 500s with the
same leaked path. Boundary measured: slug 242 succeeds, 243 fails — even though the final
`<slug>.json` (248 chars) is within the 255-byte component limit, because
`_atomic_write_text` (`:133`) makes the temp name `<slug>.<8 random>.tmp` (255+ chars).
Fix direction: cap the pack slug at the write boundary (≤242, with headroom for the temp
suffix) and return a named 400; stop echoing `{exc}` in the detail (see F4).

### F4 — MEDIUM — Raw exception text reaches clients, including internal absolute paths

At least 32 `{exc}`/`str(exc)` interpolations exist in the file; the following were
reproduced over HTTP:

- `GET /export?name=` on a non-UTF-8 skin → 500 detail
  `the skin file bad.yaml is not readable UTF-8 ('utf-8' codec can't decode byte 0xff in position 35 ...)`
  (`_read_skin_text`, `:1576-1579`).
- The no-name bundle → 200 but `unreadable[0].error` carries the same raw decoder text
  (`:1270-1274`).
- F3's pack-export 500 carries the absolute home path in `detail`.

Other client-facing raw-message sites include `:302`, `:368`, `:782`, `:804`, `:825`,
`:1033`, `:1089`, `:1151`, `:1170`, `:1184`, `:1218`, `:1535`, `:1542`, `:2028`,
`:2058`, `:2072`, `:2156`, `:2176`, `:2224`, `:2233`, `:2489`, `:2517`, `:2902`,
`:3245`, `:3294`, `:3342`, `:3351`, `:3359` (code inspection; not individually reproduced).
Fix direction: keep actionable text (file name, limit, retry advice) but omit `str(exc)`
and full paths from client payloads; log the raw exception server-side.

### F5 — MEDIUM — `POST /packs/export` has no member budget while import caps at 512

`export_pack` (`:2858-2877`) loops `req.members` unbounded; `PackExportRequest.members` has
no length or size validator, and no `_theme_too_large` call. Reproduced with one real skin
and `members: ["one"] * 5000` (≈25 KB request): HTTP 200, **3,390,107-byte response with
5000 skin entries in 3.38 s**. By contrast `POST /packs/import` rejects 513 skins with 413
(`:2933-2934`). A remote caller can amplify a small body into multi-megabyte responses.
Fix direction: apply `MAX_PACK_SKINS` (and a serialised budget) to export, and de-duplicate
members before gathering palettes.

### F6 — LOW — `POST /import` silently accepts wrong-typed buckets when falsy or non-dict-but-unused

`theme["colors"] = []` is falsy so `theme.get("colors") or {}` (`:686`) substitutes `{}` and
the request succeeds with a default palette; `lightColors: "not-a-map"` (truthy, non-dict)
passes `_validate_colors` and `if lights:` (`:736`) writes `light_colors` copied from
`colors`. Reproduced: 200 with `skins/lights.yaml` containing a full `light_colors` block
that the caller never supplied. This is the quiet half of F1: the same missing type check
either crashes (truthy, used) or invents data (falsy/unused).
Fix direction: same boundary check as F1; reject a wrong type regardless of truthiness.

### F7 — LOW — `GET /schema` response shape drifts from `docs/SPEC.md`

`SPEC.md:66` promises "six role groups, ten skin keys". Measured `GET /schema`: **7 groups**
(Core, Menus, Text, State, Syntax, Diffs, Framing), **43 roles and 43 `paletteKeys`**, 2
fonts, 12 categories, `caps = {maxColors: 512, maxBytes: 65536}` (`plugin_api.py:1817-1848`,
also stale in the route's own docstring at `:1821-1822`). Reproduced over HTTP. The backend
is internally consistent (`EDITABLE_ROLES`/`EDITABLE_SKIN_KEYS`); the documented shape is
what is wrong. Reported here as requested; the docs lane R6 owns the fix.

### F8 — LOW — Category create has no length cap

`POST /categories` (`CategoryCreateRequest{id,title}`, `:2260-2320`) accepted a
300-character `id` and a 10,000-character `title` with 200, while skin names are capped at
64 (`:530`, `:640`). No crash and no traversal (`_slugify` and JSON storage), but the
identity/name budget is inconsistent. `order` collisions after delete remain the category
lifecycle lane's defect (plan §Stage 3 items 4 and 6); no design is proposed here.

## Per-route input matrix

All 20 routes are mounted under `/api/plugins/chroma` in the actual FastAPI app; the
"unhandled" column describes the plain-text 500 defined above.

| # | Method / path | Request model | Validated | Not validated | Status codes | Unhandled shape |
|:--|:--|:--|:--|:--|:--|:--|
| 1 | GET `/skins` | none | Nothing; index/file reads degrade to `{}` defensively | Index key names are used as path components (index is local state, not a query param) | 200 | plain 500; most I/O caught |
| 2 | POST `/import` | `ImportRequest{name:str, theme:dict[str,Any], description:str=""}` | name slug/length(64)/reserved prefix/`CORE_NAMES`, theme ≤512 tokens & ≤64 KB, hex values, description control chars | Bucket container types (F1, F6), description length | 200/400/409/413/500(JSON detail) | **plain 500 reproduced (F1)** |
| 3 | DELETE `/skins/{name}?active=&force=` | none; path + 2 query params | name as in #2; `force` by FastAPI bool coercion; active compared case-insensitively | `active` length/content (advisory); index record shape | 200/400/409/500(JSON detail) | plain 500 |
| 4 | POST `/skins/rename` | `RenameRequest{source,target,active}` | both names as #2, source≠target, ownership, file existence, target collision, strict index | `active`; label type from hand-written index | 200/400/404/409/500(JSON detail) | plain 500 |
| 5 | GET `/export?name=` | none; `name: str=""` | name guard + ownership when present; bundle skips missing files | Raw index returned; raw decode errors in `unreadable` (F4) | 200/400/404/500(JSON detail) | plain 500 |
| 6 | GET `/schema` | none | n/a (static data) | n/a | 200 | plain 500; shape drift F7 |
| 7 | GET `/skins/{name}` | path string | slug/length/prefix/core, ownership, file existence | Record field types; no query params | 200/400/404/409/500(JSON detail) | plain 500 (bad UTF-8 → JSON 500) |
| 8 | PUT `/skins/{name}` | `ScenePaletteRequest{light,dark,typography: dict[str,str], label, description, category}` | name, palette ≤512/64 KB, 43 allowed keys, hex, font keys/stack caps, known category, non-empty edit, strict index | label/description length (10k accepted); prior `gateway` shape | 200/400/404/409/413/500(JSON detail) | plain 500 |
| 9 | GET `/overrides` | none | lenient read | n/a | 200 | plain 500; I/O caught |
| 10 | PUT `/overrides/{scene}` | `OverrideRequest{light,dark,typography}` | scene slug, palette size/keys/hex/fonts, non-empty, strict overrides read, authored scene must exist | scene length (300 → named 404, no crash); no per-file count limit beyond palette caps | 200/400/404/413/500(JSON detail) | plain 500 |
| 11 | DELETE `/overrides/{scene}` | path string | scene slug, record must exist | Authored palette value types are coerced with `str()` | 200/400/404/500(JSON detail) | plain 500 |
| 12 | GET `/categories` | none | lenient read, sorted by `(order,id)` | n/a | 200 | plain 500; I/O caught |
| 13 | POST `/categories` | `CategoryCreateRequest{id,title}` | non-empty title, slugified safe id, built-in & duplicate refusal | id/title length (F8), title control chars (JSON, not YAML) | 200/400/409/500(JSON detail) | plain 500 |
| 14 | DELETE `/categories/{cat_id}` | path string | slugified, built-in & existence refusal | id length; `order` compaction (lifecycle lane) | 200/404/409/500(JSON detail) | plain 500 |
| 15 | POST `/skins/duplicate` | `DuplicateRequest{to,label,light,dark,typography}` | name, palette size/keys/hex/fonts, non-empty, free name under lock (50 candidates), capacity, strict index | label length; label control chars refused at write | 200/400/409/413/422/500(JSON detail) | plain 500 |
| 16 | GET `/packs` | none | malformed records reported as `unreadable` | Member names from record are trusted for existence check only | 200 | plain 500; I/O caught |
| 17 | POST `/packs/export` | `PackExportRequest{name,members:list[str],author}` | name must slugify safely; each member slug + file + ownership | **slug length (F3), member count (F5), author length, duplicates** | 200/400/404/500(JSON detail) | **plain-path JSON 500 reproduced (F3)** |
| 18 | POST `/packs/import` | `PackImportRequest{chroma_pack,name,author,created,categories,skins,dryRun}` | version 1, ≤512 skins, bundle ≤64 KB, per-skin name/keys/hex/fonts/label, category shape/id safety, capacity, collisions, atomic rollback | pack slug length (F3), author/created length, category title length/control chars; budget check counts zero "colors" and relies on the 64 KB serialised cap | 200/400/409/413/500(JSON detail) | **JSON 500 with raw `[Errno 22]` reproduced (F3)** |
| 19 | DELETE `/packs/{slug}?withSkins=` | path string + bool | slug, record existence, per-member slug + ownership, strict index, rollback journal | slug length (long name → 404; no crash observed), member count | 200/400/404/500(JSON detail) | plain 500 |
| 20 | POST `/trash/purge?retention_days=` | int query, default 30 | negative refused (400); non-int → 422 | **upper bound (F2)**; per-file OSError is logged and skipped | 200/400/422/500 | **plain 500 reproduced (F2)** |

## Conformance and caps

- **Route inventory:** the SPEC's 20 routes and the app's 20 routes match exactly — no
  documented-but-absent route and no present-but-undocumented route. Static POST literals
  (`/skins/rename`, `/skins/duplicate`) precede `/skins/{name}`, so no shadowing.
- **Measured boundaries:** 512 import tokens → 200, 513 → 413; 512 pack skins → accepted,
  513 → 413; 64-char skin name → accepted, 65 → 400; purge 0 → 200, -1 → 400; pack slug
  242 → 200, 243 → 500; traversal names (`../evil`) → 400 (or 404 where the router does not
  match); Windows reserved `con`, 15 `CORE_NAMES`, and `theme-picker-` prefix → 400/409;
  bad hex and unknown roles → 400; non-string palette values → 422.
- **Code-inspection only (marked UNVERIFIED):** `MAX_TOTAL_SKINS=2048` uses
  `used + additional > MAX`, so 2048 is allowed (no off-by-one); `MAX_DUPLICATE_NAMES=50`
  yields base plus `-2`…`-50` as documented. I did not create 2048 skins or exhaust 50
  fork names to prove those two limits at runtime.
- **Scope exclusions:** Desktop `plugin.template.js` was not reviewed; category lifecycle
  design (rename/reorder/order compaction) was not designed around, only reported (F8).

## What was not verified

No concurrent-call race, cross-module lock behaviour, process-death window, real host
mount, or filesystem-permission failure was exercised — those belong to R2. No browser/UI
flow was exercised (R5). The raw-message sites in F4 beyond the three reproduced ones were
confirmed by source grep only. No repository file other than this report was created,
edited, staged or committed by this lane.
