# R3 review — identity, naming, allocation (V2.2 campaign, bug class 1)

**Scope:** `chroma/dashboard/plugin_api.py` at HEAD `159d177` only. Every place a skin
name is created, normalised, compared, allocated or resolved: `POST /import`,
`POST /skins/rename`, `POST /skins/duplicate` (`_free_duplicate_name`, the `-2..-50`
allocator), pack member names (`_free_slug` and `_editor_name`), `CORE_NAMES`, and the
`/skins/{name}` route parameter. Desktop half not reviewed. Read-only lane: no code
edit, no commit, no `git add`; the only file written in the repo is this report.

**Verdict: NOT APPROVED — 5 findings (2 HIGH, 2 MEDIUM, 1 LOW).** All rows below were
reproduced against a pinned temp `HERMES_HOME`; none is inferred from reading alone.

---

## Findings

### R3-1 — HIGH — a skin named `<base>-light` / `<base>-dark` is silently overwritten by another skin's derived transport, then trashed by that skin's delete

The name gate refuses only the `theme-picker-` prefix (`_refuse_reserved_prefix`,
`:841-856`, `TRANSPORT_PREFIX` `:1399`); `<name>-light` and `<name>-dark` are legal
slugs for first-class skins (`_guard_name` `:859-868`, `_editor_name` `:1794-1814`).
Every mint path then writes those exact paths without checking whether an owned skin
holds them: `_mint_owned_pair` `:2639-2675` (called from import `:811-821`, duplicate
`:2481`, `PUT /skins/{name}` `:2068`, pack import `:3187-3189`, `_ensure_owned_pairs`
`:2694-2733`). `_companion_transport_names` `:253-271` and `_trash_skin_group`
`:274-304` subsequently treat the shared file as a projection of the newer skin.

Reproduced (probe rows A–D):

1. `import foo-light`, then `import foo` with a single palette → `foo-light.yaml`
   changes from `name: 'foo-light' / description: 'TweakCN foo-light' / #202020` to
   `description: 'TweakCN foo' / #101010`. Both index keys remain; `GET /skins/foo-light`
   returns **foo's** palette under foo-light's name. Shipping a dark-only variant is
   the same overwrite in the other direction (`foo-dark` replaced).
2. `import foo-light`, then `POST /skins/duplicate {to: "foo"}` → same silent overwrite
   (`description: 'foo'`, palette replaced). `_free_duplicate_name("foo", …)` returns
   `("foo", False)` even while `foo-light.yaml` is owned.
3. `import foo-light`, `import foo`, `DELETE /skins/foo` → `foo-light.yaml` is moved to
   `_trash` as foo's transport; index still lists `foo-light`, but
   `GET /skins/foo-light` is 404 and `GET /skins` marks it `missing` / `cliCapable:false`.
   A rename onto an occupied transport path is the one path that does 500+roll back
   (`:1157-1163`) — the other four paths have no such guard.

This is the campaign's live failure shape: two stores (index and file/transport
namespace) disagree about what the name means, and the user cannot reproduce the fork.
An owned skin's bytes are replaced with no 409 and no backup.

### R3-2 — HIGH — `_free_duplicate_name` mints names longer than the route's 64-character limit: writer accepts, reader cannot address, delete cannot remove

`_guard_name` caps the *requested* base at `MAX_SKIN_NAME_CHARS = 64` (`:640-648`,
`:859-868`), but the allocator appends `-2 … -50` **after** that check without
revalidating the candidate (`:2399-2415`, called at `:2458`). The 65–67-character
candidate is written to file, YAML `name:` and the index (`:2479`, `:2465`, `:2493`).
Every name-addressed route re-applies the cap and refuses it: `GET /skins/{name}`
(`:1884-1891`), `PUT` (`:1914-1927`), `DELETE` (`:983-998`), `rename` source/target
(`:1109-1110`) and `GET /export?name=` (`:1252-1253`).

Reproduced: import `"c" * 64`, duplicate to that base → allocated
`cccc…cccc-2` (66 chars), YAML `name:` matches; `GET`, `PUT` and `DELETE` on
`/skins/<allocated>` all return **400 "skin name is too long (max 64 characters)"**,
while `GET /skins` lists the skin. The user can see the card but cannot open, rename,
export or delete it; `DELETE` cannot even reach the trash path. Fuzz: 9 of 300
duplicate allocations (bases of length 63–64) failed this invariant.

### R3-3 — MEDIUM — pack preview `_free_slug` repeats the length bug and ignores index ownership; its "resolved" name is unusable on confirm

`_free_slug` (`:2745-2755`) checks only `(skins_dir / f"{candidate}.yaml").exists()`
and never applies `_editor_name` / `_check_name_length` or reads the index. Its result
is returned as `resolved` by `dryRun` (`:3106`). Reproduced: a 64-character member
whose file exists with a different palette is previewed as `status: collides`,
`resolved: <64 chars>-2` (66 chars); passing that string back through the backend's
own validator gives **400 too long**. With a stale index key (no file) the preview
reports `status: new`, and confirm overwrites that record (see R3-4). The preview
therefore promises a target that the confirm path cannot honour. The confirm path's
refusal of an *unresolved* collision is intentional and tested
(`tests/test_plugin_api.py:1450-1461`); the defect is the allocator's promise, not the
409.

### R3-4 — MEDIUM — collision checks test the filesystem but not the index: import, rename and pack import silently replace a live name's provenance

`POST /import` checks only `target.exists()` (`:774`), `rename` checks only
`dst.exists()` (`:1131`), and pack confirm checks only `target.exists()` (`:3154`).
A name with an index record whose file is missing (documented `missing` state,
`:393-395`, `:441`) is treated as free; the write then replaces
`index[name] = {…}` (`:788`, `:1190-1202`, `:3190-3199`).

Reproduced twice:

- `import alpha`, `import ghost`, hand-mark ghost's record `source: hand-authored,
  label: KEEP-THIS-LABEL, category: fern`, remove `ghost.yaml`, then rename
  `alpha -> ghost`: **200**, and the record becomes `source: chroma, label: TweakCN
  ghost, category: ''` with alpha's palette. The prior identity is gone.
- Same stale `shared` key, no file: pack `dryRun` reports `new`, confirm reports
  `imported: ['shared']` and rewrites `source: chroma → user`, label
  `TweakCN shared → Pack label`, gateway loses `dark`, `pack: 'p'` added.

The index is the second store the campaign cares about; treating its live key as
free is exactly how two stores end up disagreeing about a name.

### R3-5 — LOW — allocator compares index keys case-sensitively, leaving duplicate case-insensitive identities

`_free_duplicate_name` uses `candidate in index` (`:2408`); `_free_slug` uses only the
filesystem (`:2750`). All API writers lowercase, but a legacy or hand-edited index key
with uppercase letters survives these checks. Reproduced: index `{"Legacy": {...}}`,
`duplicate {to: "legacy"}` → `('OK', name='legacy')`, index keys `['Legacy','legacy']`;
routes lowercase their parameter, so `Legacy` is unaddressable while `legacy` is
owned. Case-insensitive uniqueness is not an allocator invariant today.

---

## Collision matrix (all rows reproduced)

| Row | Attack input / setup | Create path | Lookup path | Result |
|:--|:--|:--|:--|:--|
| C1 | `Dark-LCARS` then `dark-lcars` | import lowercases to `dark-lcars`; second import **409** | `GET /skins/Dark-LCARS` and `/skins/dark-lcars` both 200 `dark-lcars` | No case-only duplicate; case-only rename is **400 same name** |
| C2 | `Därk`, `snowman-☃`, `🌙moon`, `İ`, `Á` | 400 slug | 400 slug | Refused before comparison, on both paths |
| C3 | `ｄａｒｋ` (NFKC → `dark`) | 400 slug | 400 slug | No NFKC collision possible; NFKC is **not** applied, the ASCII-only slug gate rejects the form |
| C4 | `K` U+212A (NFKC → `K`, `.lower()` → `k`) | accepted as `k`; later `k` / `K` → 409 | `GET /skins/k` 200 | `strip().lower()` is the only normalisation; this one non-ASCII codepoint silently becomes ASCII |
| C5 | `'  spaced  '` | stored as `spaced` | `GET /skins/%20spaced%20` and `/skins/spaced` both 200 | strip on **both** create and lookup |
| C6 | `'a' * 255` (255 bytes) | 400 too long (cap 64 chars) | 400 too long | FS limit never reached; 64 chars accepted |
| C7 | rename `alpha -> beta` with beta present | — | **409**, file bytes and index unchanged | target existence checked on disk only (see R3-4 for the stale case) |
| C8 | duplicate racing rename on `shared`, 12 threaded trials, `_INDEX_LOCK` | dup-first: dup `shared`, rename **409**; rename-first: rename to `shared`, dup `shared-2` | every index key file-backed, YAML `name:` matches, no case-duplicate | **no race defect**; lock serialises the allocator |
| C9 | 64-char base + duplicate | writes 66-char name (R3-2) | `GET`/`PUT`/`DELETE` **400** | writer accepts, reader cannot address |
| C10 | `foo-light` owned, then `foo` imported | both accepted; `foo-light.yaml` overwritten (R3-1) | `GET /skins/foo-light` returns foo's palette | transport namespace is not reserved |
| C11 | stale index key (no file) + import / rename / pack import | all accepted | preview says `new` | provenance replaced (R3-4) |
| C12 | uppercase legacy index key + duplicate | `legacy` minted alongside `Legacy` (R3-5) | uppercase key unaddressable | case-insensitive invariant violated |

**Normalisation statement.** For ASCII skin names the same transformation —
`(value or "").strip().lower()` — is applied on **both** the create path (import
inline at `:660`; `_guard_name` `:859`; `_editor_name` `:1794`; pack `dryRun` via
`_editor_name`) and the lookup path (`GET`/`PUT` `/skins/{name}`, `DELETE`,
`rename` source/target, `GET /export?name=`). Comparison is therefore case-insensitive
after that normalisation. There is **no** Unicode NFKC normalisation anywhere: the
ASCII-only `_SLUG_RE` refuses NFKC-sensitive non-ASCII forms before comparison. The
exception is U+212A, which Python's `.lower()` maps to `k` and is accepted silently.
Pack slugs and category ids use `_slugify` (`strip().lower()` plus a non-alphanumeric
→ `-` substitution) on both their create and delete/route paths. `CORE_NAMES` is a
15-entry frozenset of host theme names (`:512-520`), checked after normalisation; the
94 `skins-v2` catalogue names are deliberately not in it (`docs/ARCH.md:22`,
"no backend built-ins since 2.6.0"), so no backend collision claim is made about them.

---

## Method, reproduction, and what was verified

- Interpreter: `python` = `C:\Users\malan\AppData\Local\hermes\hermes-agent\venv\Scripts\python.exe`
  (3.11.16, pytest 9.1.1, fastapi 0.133.1, pyyaml 6.0.3, httpx 0.28.1); `unset PYTHONPATH`,
  `PYTHONDONTWRITEBYTECODE=1`, module loaded by path with `HERMES_HOME` pinned to a fresh
  temp dir per case. Probe scripts live **outside** the repo:
  `C:\Users\malan\AppData\Local\hermes\profiles\faris\cache\scratch\r3_probe.py`,
  `r3_followup.py`; raw output in `r3_probe.out`, `r3_followup.out`. Run:
  `unset PYTHONPATH; PYTHONDONTWRITEBYTECODE=1 python <script>`.
- Route rows use a real `FastAPI` app with `app.include_router(api.router)` and
  `TestClient`, so path decoding and route registration are exercised, not bypassed.
- **Fuzz parameters (reproducible):** `random.Random(20261129)`; 600 import attempts,
  each with a fresh home; 25% drawn from a fixed adversarial list (`Dark-LCARS`,
  `därk`, `🌙`, `ｄａｒｋ`, `K`, leading/trailing spaces, `CON`,
  `theme-picker-x`, `nord`, `'a'*255`, 64/65-char names), 75% random strings of length
  0–80 from `a-z0-9-` plus `A-Z_ .éü☃🌟`. 101 imports were accepted; **0 invariant
  failures** (canonical slug, index key, PyYAML round-trip of `name:`, HTTP route 200
  with the same name, case-insensitive uniqueness).
  300 duplicate attempts with base length 1–64 and random pre-occupancy of base plus
  `-2..-11` (file or index key); all 300 allocated, **9 invariant failures** — every
  failure is a 63–64-char base producing a 65–67-char unaddressable name (R3-2).
  Invariants asserted: not preoccupied, file + index present, HTTP route 200, YAML
  round-trip, length ≤ 64, case-insensitive uniqueness. One targeted case for an
  uppercase legacy index key (R3-5).
- `python -m pytest tests/ -q` at this HEAD on the unmodified tree:
  **282 passed, 4 skipped, 18 subtests passed** (raw output `r3_pytest.out`). The green
  suite does not cover any of R3-1 … R3-5.
- Not verified: the Desktop renderer, host mount/routing outside this router, and
  multi-process concurrency (the module documents a single uvicorn process; in-process
  races are covered by C8).
