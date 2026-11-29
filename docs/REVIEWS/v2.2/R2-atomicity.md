# R2 — atomicity, concurrency and sidecar sweep (read-only review)

**Verdict: FINDINGS, not APPROVE.** One CRITICAL, three HIGH, one MEDIUM, one LOW.
**Repo:** `C:\DEV\hermes-theme-picker`, review baseline HEAD `159d177b84b3a1f683ed073f9855d38028c77d1d`, clean tree at the start of the lane. A docs-only commit moved HEAD to `0cd809d` while the lanes ran; `git diff 159d177..HEAD -- chroma/dashboard/plugin_api.py` is empty, so every line number and finding still applies.
**Scope:** every write path in `chroma/dashboard/plugin_api.py` (3387 lines). Desktop half excluded.
**Environment:** `unset PYTHONPATH`; interpreter `C:\Users\malan\AppData\Local\hermes\hermes-agent\venv\Scripts\python.exe` verified with `import pytest, fastapi, yaml`.
**Method:** each claim below was stated first, then attacked from a scratch harness under `C:\Users\malan\AppData\Local\hermes\profiles\faris\cache\scratch\`, with `HERMES_HOME` pinned to a fresh temp directory per experiment. Module instances were loaded from the same file with distinct names via `importlib.util.spec_from_file_location`; two writers were forced into the vulnerable window with `threading.Event`/`Barrier`; "process death" was simulated by replacing `_write_index` with a function that raises `KeyboardInterrupt` (a `BaseException` the routes' `except OSError` rollbacks do not catch). Probe scripts were deleted after the runs. No repo file was edited except this report.

## Write-path inventory (verified)

| Path | Steps |
|:--|:--|
| `_atomic_write_text` (`:123-144`) | `mkstemp` in target dir → write → `os.replace`; unique temp name. **No `os.fsync`.** Good against half-written YAML, not a multi-file transaction. |
| `import_skin` (`:763-827`) | skin file → index (`:795`) → mint `-light`/`-dark` → second index write adding `gateway` (`:821`). |
| `delete_skin` (`:1005-1095`) | `_trash_skin_group` moves skin + companions → index pop/write (`:1028`, `:1083`). Unindexed `force` variant moves files and writes no index. Vanished variant (`:1019-1041`) sweeps companion transports then pops the record. |
| `rename_skin` (`:1122-1220`) | move main file → move two fixed `<name>-light/-dark` files → rewrite `name:`/description → index pop/insert/write. `_rollback_rename` (`:915-980`) covers OSError only. |
| `put_skin` (`:1965-2074`) | skin file → index → `_mint_owned_pair`; failed index write rewrites original bytes (swallows a second failure at `:2051-2054`). |
| `put_override` / `delete_override` (`:2124-2177`, `:2206-2234`) | overrides.json → prefixed transports (`:2159-2177`) / transports → overrides.json. Different lock (`_OVERRIDES_LOCK`, `:1407`). |
| `create_category` / `delete_category` (`:2308-2343`) | categories.json under `_CATEGORIES_LOCK` (`:1463`). |
| `duplicate_skin` (`:2447-2520`) | allocator `_free_duplicate_name` (`:2399-2415`) → skin + transport files → index; file rollback on failure. |
| `_ensure_owned_pairs` (`:2694-2733`) | called by **read-only** `GET /skins` (`:402`); lenient index read → mint transports → unconditional index write. |
| `export_pack` (`:2889-2902`) | one atomic pack record; no lock. |
| `import_pack` (`:3126-3259`) | `_CATEGORIES_LOCK` inside `_INDEX_LOCK` → categories → skin+transport files → index → pack record; rollback restores whole index/categories from snapshot text. |
| `delete_pack` (`:3300-3359`) | `_INDEX_LOCK`: trash members + index write; **then** pack record `unlink()` outside the lock, no rollback. |
| `purge_trash` (`:3364-3387`) | unlink stale trash files only. |

## Question 1 — death between the file write and the index write

**Claim tested:** the file is durable before the record, so a crash gives *either* an unindexed file or a record pointing at nothing — never both a hidden file and a silent lie.

**Result — "hidden file" is false; "record pointing at nothing" is true.** `GET /skins` deliberately lists `unindexed` YAMLs (`:447-487`) and `missing` records (`:407-445`), so a file stranded before its index write is visible (it requires `force=true` to delete). A record stranded after files moved is visible as `missing`, but stale. Observed with forced death:

- `rename_skin` death before index write: index keys `['alpha']`; top-level files `beta.yaml`, `beta-light.yaml`, `beta-dark.yaml`. Listing produced **two cards**: `alpha` (`missing=True`, gateway names `alpha-light`/`alpha-dark`) and `beta` (`unindexed=True`, label `Alpha`). No automatic reconciliation: `_ensure_owned_pairs` skips records whose YAML is absent (`:2706-2707`). The user can force-delete both, but the rename intent and the old gateway keys survive as a lie.
- `delete_skin` death before index write: index keys `['alpha']`; no top-level YAML; three files in `_trash/`. Listing shows `alpha` with `missing=True`: a record pointing at nothing. Re-deleting the vanished skin (`:1019-1041`) is the only repair.
- `import_skin` death between the first and second index write, before minting, leaves the record with no `gateway`; listing's fallback `_derive_gateway` (`:442`, `:2736-2742`) reports `{}`, so the pane cannot name the transports; `_ensure_owned_pairs` repairs only on a post-invalidation first listing.
- `delete_pack(withSkins=true)` with a forced `unlink` failure on the pack record: route raises `500`, yet the member skins are already in the trash and the index is already popped. `GET /packs` then reports `race-pack` with member `alpha` under `missing`.

Catchable exceptions roll back (import: `:796-806`; duplicate: `:2477-2519`; rename: `:1157-1219`; delete: `:1027-1090`), but process death, `KeyboardInterrupt`/`SystemExit`, and failures outside a `try` do not. `_atomic_write_text` makes each individual file whole, not the set of files one transaction.

## Question 2 — two concurrent writers

**Claim tested:** `threading.Lock` at `:173` protects the read-modify-write; two panes or two API callers cannot both win one name.

**Result — true inside one module instance, false across module instances.** Control with one instance: concurrent `rename alpha→beta` and `duplicate to=beta` produced `beta` and `beta-2`, both records and both file sets intact (the allocator granted `-2`). Two instances loaded from the same file had **distinct locks** (`a._INDEX_LOCK is not b._INDEX_LOCK` → `True`) and shared all files; forced interleavings produced three silent lost updates:

1. **duplicate vs duplicate:** both `_free_duplicate_name` calls chose `alpha`; both routes returned `ok: true`; one `alpha.yaml` and one index record survived. The other user's fork vanished without an error.
2. **rename vs duplicate:** B chose `beta` and paused before writing; A renamed `alpha→beta` and wrote its index; B then wrote `beta.yaml` (overwriting A's file) and its stale index. Final: both routes `ok`, index keys `['alpha', 'beta']`, only `beta-*.yaml` on disk — `alpha` is a record pointing at nothing and the renamed palette was overwritten.
3. **pack import vs delete:** B trashed `alpha.yaml` and paused before its index write; A imported a pack containing a new `alpha`, wrote files and its index; B then wrote the stale index with `alpha` popped. Final: both routes `ok`, index keys `[]`, `alpha.yaml` present as an **unindexed** skin requiring `force=true` to remove.

**Host evidence that two instances are possible:** the dashboard mounts this file by path under the name `hermes_dashboard_plugin_chroma` (`hermes_cli/web_server_dashboard.py:1400` in the installed host); the agent plugin is imported as a package by a different loader (`hermes_cli/plugin_host_child.py:504-538`) and `chroma/__init__.py:26-30` deliberately does not import `plugin_api` at this HEAD. There is **no file lock anywhere in the module** (grep for `flock`/`fcntl`/`msvcrt`/`filelock` in `chroma/` found none) and no second module instance is currently importing the API at this HEAD; the hazard is demonstrable, not currently exercised by the shipped agent. The lock pairs `_OVERRIDES_LOCK`/`_CATEGORIES_LOCK` do not deadlock with `_INDEX_LOCK` in this file (only INDEX → CATEGORIES at `:3151`, never the reverse), but they give no protection between processes either.

## Question 3 — sweep completeness

| Store | `delete_skin` | `rename_skin` | `delete_pack(withSkins)` | purge | vanish/repair |
|:--|:--|:--|:--|:--|:--|
| index record + `category` assignment | popped (`:1081`) | key moved, category preserved (`:1188-1202`) | popped (`:3335`) | n/a | popped (`:1026`) via lenient read |
| categories.json (definitions) | untouched (correct) | untouched | untouched | untouched | untouched |
| overrides.json | untouched | untouched | untouched | untouched | untouched |
| `-light`/`-dark` transports | moved via `_companion_transport_names` incl. gateway aliases (`:253-271`) | **fixed two names only** (`:1152-1173`) | moved via `_trash_skin_group` | n/a | moved via `_trash_skin_group` |
| trash | destination; never renamed by rename | old trashed copies keep old name | destination | unlinked | destination for stray transports |
| `packs/<slug>.json` members | **never updated** | **never updated** | only its own record unlinked | untouched | untouched |

Reproduced omissions: after renaming a pack member `alpha→beta`, `GET /packs` still lists `['alpha']` with `missing: ['alpha']`; deleting `beta` does not clear it. With a gateway alias added to the index (`alpha-custom`), delete moved the alias into the trash, but rename left `alpha-custom.yaml` at top level as a fake unindexed skin while the new record's gateway listed only `beta-light`/`beta-dark`. `purge_trash(retention_days=0)` correctly removed all three trashed files and left an empty index — no index reference to sweep there. A category definition survives skin deletion (by design, it is a shared definition); the per-skin assignment is on the index record and does disappear with it. `_originals/` (planned for V2.3) does not exist at this HEAD.

## Findings

### R2-01 — CRITICAL — a read-only listing destroys a corrupt provenance index
`list_chroma_skins` (`:402`) calls `_ensure_owned_pairs`, whose repair path reads the index with the **lenient** `_read_index` (`:307-327`) and then writes that dict back unconditionally at `:2723`. A present-but-unreadable index therefore becomes `{}`: every ownership record is lost. Unlike the strict writer (`:330-348`), no quarantine copy is made, so the loss is silent. Probe: write one owned record, replace `index.json` with `"{ this is not json"`, call `list_chroma_skins()` → returns `count: 1` with one `unindexed` row; `index.json` is now `'{}\n'`; the `'alpha'` record is gone. `_read_index_for_update()` correctly raises and quarantines on the same file, which makes the read-path bypass more damaging. The flag is set to `True` at `:2699` before the work and "mark ran regardless" at `:2732`, so a failed repair is not retried until some route calls `_invalidate_owned_pairs_cache`. Existing green tests bless the lenient read (`tests/test_plugin_api.py:103-105`) and the strict writer (`:1008-1019`) but never call `GET /skins` with a corrupt index.

### R2-02 — HIGH — module-level locks are per-instance; concurrent writers silently lose data
`:173` is a `threading.Lock`, and the file has no cross-process/file lock. Three forced interleavings between two module instances sharing one pinned home produced two `ok:true` responses but one surviving skin (duplicate/duplicate), a stale `alpha` record pointing at nothing plus an overwritten palette (rename/duplicate), and an unindexed `alpha.yaml` after a successful import (pack-import/delete). `_free_duplicate_name`'s own docstring (`:2404`) claims callers hold the lock; that claim is false across instances. The same operations on one instance serialise correctly (control probe). The shipped agent does not import this module at HEAD, so the trigger requires a second loader/process (dashboard hot-mount, agent tools added in V2.3, or two home-sharing profiles); the failure mode is proven, the production trigger is a deployment fact to fix before V2.3.

### R2-03 — HIGH — multi-step destructive writes are not crash-atomic
Forced death before the index write leaves a record pointing at nothing (`delete_skin`) or two contradictory cards (`rename_skin`); the exception rollbacks only cover `OSError`/`HTTPException`, not process termination. `put_skin` (`:2025-2074`) and `import_skin` (`:779-827`) have the same file-before-record shape. `_atomic_write_text` has no `fsync`, so even a completed `os.replace` is only process-level atomic, not power-loss durable. Users can *see* stranded files through `unindexed`/`missing` rows, but there is no reconciliation that restores a rename or removes a stale record automatically.

### R2-04 — HIGH — no function owns a complete sidecar sweep; rename and pack records are orphaned
After a member rename, `packs/<slug>.json` still names the old skin (`list_packs` reports it as `missing`); after a member delete it still names a skin that no longer exists. A gateway-alias transport is swept by delete but left behind by rename (`:1152-1173` ignores `_companion_transport_names`). No destructive path touches `overrides.json`: a probe where an override and an owned skin share the slug `alpha` left the override record and its prefixed transports intact after the skin was deleted (arguably correct for a built-in scene, but no sweep distinguishes the two namespaces). See the sweep owner section below.

### R2-05 — MEDIUM — `delete_pack` commits the destructive half before removing its own record
`:3338` writes the index while the lock is held, but the pack record is unlinked at `:3357` **after** the lock is released and with no rollback. A forced `OSError` on that unlink produced a `500`, an empty index, three trashed member files, and a pack record still listing `alpha` as `missing`. A crash at the same point has the same shape. The route reports failure after the user's skins are already gone.

### R2-06 — LOW — rename does not carry trashed copies or override keys with it
Renaming a skin leaves already-trashed files under the old name (no restore surface exists at HEAD, so this is a naming inconsistency, not data loss), and no route sweeps an `overrides.json` key that shares the skin's slug (reproduced; see R2-04). Kept separate because neither case loses a skin or a file.

## Not reproduced — hypotheses only

- **Power-loss corruption from missing `fsync`**: code fact (`_atomic_write_text:133-138`) confirmed; no power-cut experiment was run, so no claim about observed contents.
- **Cross-instance rollback clobbering**: `import_pack` snapshots whole index/categories text at `:3133`/`:3146` and restores it at `:3235-3242`; a second instance writing during the transaction would be erased. Not triggered in the harness; recorded as a hypothesis, not a finding.
- **`_quarantine_index` collision**: its microsecond stamp (`:212`) makes a same-tick overwrite unlikely but not impossible; not tested.

## The one function that should own the sweep

**No such function exists.** The closest is `_trash_skin_group` (`:274-304`), but it only journals file moves for the skin and its companions; it knows nothing of the index record, category assignment, pack membership, overrides, or the repair/vanished path. The sweep must be owned by one function — e.g. `_sweep_skin_everywhere(name, record, stamp)` — called by delete (owned, forced and vanished), rename, `_ensure_owned_pairs`, and pack delete, so adding a store (V2.3's `_originals/`) means editing one owner rather than auditing every route.

## Verification notes

- `python -m pytest tests/test_plugin_api.py -q -k "concurrent or corrupt"` → **12 passed, 160 deselected**. Those tests exercise one module instance and the strict writers; they do not cover the cross-instance races, `GET /skins` on a corrupt index, or the sweep matrix above.
- All probes used temp homes under the OS temp dir and were removed from the scratch directory. No repo file, git index, or real Hermes home was modified.
