// Stage 3 — the category manager lifecycle (plan §Stage 3, brief S3-B).
//
// This pane is driven by React state, which the VM harness stubs to a no-op, so
// the interactive flows are pinned at the two seams the harness CAN see:
//   - the pure helpers that decide the slug, the order, the count and the copy;
//   - the route shapes (PATCH title, PUT full id list, POST title only), driven
//     through the same rest() the pane uses;
//   - the rendered subcomponents, invoked with the props for each state and
//     their handler spies (the pattern theme-card.test.mjs uses for rename and
//     delete, which are likewise unreachable through ThemePicker's useState).
//
// Values built inside the VM carry that realm's prototypes; round-trip before
// comparing them with assert/strict.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadPlugin } from './helpers/load-plugin.mjs'

const plain = (value) => (value === null || value === undefined ? value : JSON.parse(JSON.stringify(value)))

const childrenOf = (el) => {
  if (!el) return []
  if (Array.isArray(el)) return el
  const props = el.props || {}
  if (props.children === undefined) return []
  return Array.isArray(props.children) ? props.children : [props.children]
}

function findAll(node, predicate, acc = []) {
  if (node === null || node === undefined) return acc
  if (Array.isArray(node)) { node.forEach(child => findAll(child, predicate, acc)); return acc }
  if (typeof node !== 'object') return acc
  if (predicate(node)) acc.push(node)
  findAll(childrenOf(node), predicate, acc)
  return acc
}

const find = (tree, predicate) => findAll(tree, predicate)[0] || null
const byLabel = (tree, label) => find(tree, el => el.props && el.props['aria-label'] === label)
const stringsIn = (tree) => findAll(tree, el => el.props && typeof el.props.children === 'string')
  .map(el => el.props.children).join(' ')

async function withRest(handler) {
  const { context } = await loadPlugin()
  const calls = []
  context.plugin.register({
    rest: async (path, options) => {
      calls.push({ path, options: options || {} })
      return handler(path, options || {})
    },
    register() {},
    storage: { get: async () => null, set: async () => {} }
  })
  return { t: context, calls }
}

const baseModal = (overrides = {}) => ({
  categories: [], skins: [], busy: false, title: '', error: '',
  onTitle() {}, onCreate() {},
  onEditTitle() {}, onStartEdit() {}, onCancelEdit() {}, onSaveEdit() {},
  onMove() {}, onRequestDelete() {}, onConfirmDelete() {}, onCancelDelete() {},
  onClose() {}, surface: '#101010',
  ...overrides
})

const baseRow = (overrides = {}) => ({
  cat: { id: 'my-cat', title: 'My Category' }, index: 0, total: 1,
  skins: [], categories: [], busy: false,
  editingId: null, editTitle: 'New Title',
  onEditTitle() {}, onStartEdit() {}, onCancelEdit() {}, onSaveEdit() {},
  onMove() {}, onRequestDelete() {}, rowError: null,
  ...overrides
})

// --- create: one field, no id on the wire, slug preview -------------------------

test('createCategory posts a title only — the backend mints the id', async () => {
  const { t, calls } = await withRest(async () => ({ ok: true, id: 'my-cat', title: 'My Cat', order: 12 }))
  const made = plain(await t.createCategory('My Cat'))
  assert.equal(calls[0].path, 'categories')
  assert.equal(calls[0].options.method, 'POST')
  assert.deepEqual(plain(calls[0].options.body), { title: 'My Cat' })
  assert.ok(!('id' in calls[0].options.body), 'the id is never a field the user supplies')
  assert.equal(made.id, 'my-cat')
})

// The expected strings below were measured against plugin_api.py's _slugify
// (`re.sub(r"[^a-z0-9]+", "-", (value or "").strip().lower()).strip("-")`).
const SLUG_CASES = [
  ['  Hello World  ', 'hello-world'],       // trimmed spaces
  ['Two  spaces -- here', 'two-spaces-here'], // punctuation and a double dash
  ['Café déjà vu', 'caf-d-j-vu'],           // unicode letters are not [a-z0-9]
  ['2 Fast 2 Furious', '2-fast-2-furious'], // a leading digit survives
  ['a--b---c', 'a-b-c'],                    // runs collapse to one dash
  ['!!! ???', ''],                          // an all-symbol title has no id
  ['Hello, World!', 'hello-world']          // punctuation at the end is trimmed
]

test('the create form has ONE input and previews the exact backend slug', async () => {
  const { context: t } = await loadPlugin()
  for (const [title, expected] of SLUG_CASES) {
    assert.equal(t.categorySlug(title), expected, 'slug for ' + JSON.stringify(title))
    const modal = t.CategoryModal(baseModal({ title }))
    const inputs = findAll(modal, el => el.props && (el.props.type === 'text'))
    assert.equal(inputs.length, 1, 'one field only, no hand-typed id: ' + JSON.stringify(title))
    assert.equal(inputs[0].props['aria-label'], 'Category title')
    const preview = byLabel(modal, 'Category id preview')
    assert.ok(preview, 'the slug is shown before the click')
    assert.equal(String(preview.props.children), 'Creates id: ' + expected, JSON.stringify(title))
  }
})

test('a 409 is a field complaint beside the input and adds no row', async () => {
  const { context: t } = await loadPlugin()
  const modal = t.CategoryModal(baseModal({ title: 'Taken', error: 'Already exists' }))
  const alerts = findAll(modal, el => el.props && el.props.role === 'alert')
  assert.equal(alerts.length, 1, 'one complaint, rendered as an alert')
  assert.match(String(alerts[0].props.children), /Already exists/)
  const input = byLabel(modal, 'Category title')
  assert.ok(input, 'the complaint sits beside this field')
  assert.equal(findAll(modal, el => el.props && typeof el.props['aria-label'] === 'string'
    && el.props['aria-label'].startsWith('Delete category ')).length, 0, 'no row was added')
  assert.equal(t.categoryCreateFailure({ status: 409, message: 'Already exists' }).kind, 'collision')

  // The helper throws on a 409, so no caller can commit a row from a failed write.
  const rejected = await withRest(async () => {
    const e = new Error('Already exists')
    e.status = 409
    throw e
  })
  await assert.rejects(() => rejected.t.createCategory('Taken'), /Already exists/)
  assert.equal(rejected.calls.length, 1, 'one attempt, no retry that could double-create')
})

// --- rename in place ------------------------------------------------------------

test('rename PATCHes only the title, with the immutable id in the path', async () => {
  const { t, calls } = await withRest(async () => ({ ok: true, id: 'my-cat', title: 'New Title' }))
  await t.renameCategory('my-cat', 'New Title')
  assert.equal(calls[0].path, 'categories/my-cat')
  assert.equal(calls[0].options.method, 'PATCH')
  assert.deepEqual(plain(calls[0].options.body), { title: 'New Title' })
  assert.ok(!('id' in calls[0].options.body), 'the id is the key every skin holds; it never changes')
})

test('a failed rename leaves the old title visible at the row with the reason', async () => {
  const { context: t } = await loadPlugin()
  const row = t.CategoryRow(baseRow({
    editingId: null,
    rowError: 'Rename failed: collision. The old title was kept.'
  }))
  const text = stringsIn(row)
  assert.match(text, /My Category/, 'the old title is still displayed')
  assert.match(text, /old title was kept/, 'the failure is named at the row')
  assert.equal(findAll(row, el => el.props && el.props.type === 'text').length, 0, 'the row is not stuck in edit mode')
  assert.ok(byLabel(row, 'Rename category My Category'), 'rename is offered again')

  // The edit affordance turns the title into an input; Enter and Save commit the
  // draft under the id, and Escape cancels without calling the rename handler.
  const calls = []
  const editing = t.CategoryRow(baseRow({
    editingId: 'my-cat',
    onSaveEdit: (id, draft) => calls.push(['save', id, draft]),
    onCancelEdit: () => calls.push(['cancel'])
  }))
  const input = byLabel(editing, 'New title for category my-cat')
  assert.ok(input)
  assert.ok(byLabel(editing, 'Save title for category my-cat'))
  assert.ok(byLabel(editing, 'Cancel rename of category my-cat'))
  input.props.onKeyDown({ key: 'Escape', preventDefault() {} })
  assert.deepEqual(plain(calls), [['cancel']], 'Escape cancels only')
  input.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  assert.deepEqual(plain(calls), [['cancel'], ['save', 'my-cat', 'New Title']],
    'Enter commits the id and the new title')
  byLabel(editing, 'Save title for category my-cat').props.onClick()
  assert.equal(calls.length, 3, 'the Save button commits too')
})

// --- up/down order: full list, restore on failure -------------------------------

test('reorder sends the FULL id list in the new order, never a partial list', async () => {
  const { t, calls } = await withRest(async () => ({ ok: true, ids: ['b', 'a', 'c'] }))
  const ids = plain(t.movedCategoryIds(['a', 'b', 'c'], 1, 'up'))
  assert.deepEqual(ids, ['b', 'a', 'c'])
  await t.reorderCategories(ids)
  assert.equal(calls[0].path, 'categories/order')
  assert.equal(calls[0].options.method, 'PUT')
  assert.deepEqual(plain(calls[0].options.body), { ids: ['b', 'a', 'c'] }, 'all three ids, in the new order')
  assert.equal(t.movedCategoryIds(['a', 'b', 'c'], 0, 'up'), null, 'no move off the first row')
  assert.equal(t.movedCategoryIds(['a', 'b', 'c'], 2, 'down'), null, 'no move off the last row')
})

test('a failed reorder restores the old order locally and reports the failure', async () => {
  const { t } = await withRest(async () => { throw new Error('backend refused the order') })
  const before = [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }, { id: 'c', title: 'C' }]
  const states = []
  const result = await t.commitCategoryMove(before, 'c', 'up', next => states.push(plain(next)), null)
  assert.equal(result.moved, false)
  assert.match(result.error.message, /refused/)
  assert.deepEqual(states[0].map(row => row.id), ['a', 'c', 'b'], 'optimistic move shown first')
  assert.deepEqual(states[1].map(row => row.id), ['a', 'b', 'c'], 'old order restored on failure')
  assert.deepEqual(plain(t.categoryOrderAfterMove(before, 'c', 'up')).map(row => row.order),
    [12, 13, 14], 'dense order is reassigned from the twelve built-ins')
})

test('the first row has no Up and the last row has no Down', async () => {
  const { context: t } = await loadPlugin()
  const list = t.CategoryList({
    categories: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }, { id: 'c', title: 'C' }],
    skins: [], busy: false,
    onEditTitle() {}, onStartEdit() {}, onCancelEdit() {}, onSaveEdit() {},
    onMove() {}, onRequestDelete() {}
  })
  const up = findAll(list, el => el.props && typeof el.props['aria-label'] === 'string'
    && el.props['aria-label'].endsWith(' up'))
  const down = findAll(list, el => el.props && typeof el.props['aria-label'] === 'string'
    && el.props['aria-label'].endsWith(' down'))
  assert.equal(up.length, 3)
  assert.equal(down.length, 3)
  assert.equal(up[0].props.disabled, true, 'first row cannot move up')
  assert.equal(up[1].props.disabled, false)
  assert.equal(down[2].props.disabled, true, 'last row cannot move down')
  assert.equal(down[1].props.disabled, false)
})

// --- delete: a confirm that names its cost -------------------------------------

test('delete confirm names the affected skin count and Cancel calls nothing', async () => {
  const { context: t } = await loadPlugin()
  const calls = []
  const target = { id: 'mine', title: 'Mine', count: 3 }
  const confirm = t.CategoryDeleteConfirm({
    target, busy: false,
    onConfirm: id => calls.push(['confirm', id]),
    onCancel: () => calls.push(['cancel'])
  })
  const text = stringsIn(confirm)
  assert.match(text, /3 skins hold this category/, 'the count is named before the click')
  assert.match(text, /measured shelf/, 'the fallback is named')
  assert.match(text, /files do not change/, 'and the cost to skin files is named')

  byLabel(confirm, 'Keep category Mine').props.onClick()
  assert.deepEqual(plain(calls), [['cancel']], 'Cancel never deletes')
  byLabel(confirm, 'Confirm delete category Mine').props.onClick()
  assert.deepEqual(plain(calls), [['cancel'], ['confirm', 'mine']])
})

test('the count is computed from the skins the pane already holds, with no new route', async () => {
  const { context: t } = await loadPlugin()
  const cats = [{ id: 'mine', title: 'Mine', names: ['four'] }]
  const skins = [
    { name: 'one', category: 'mine' },
    { name: 'two', category: 'mine' },
    { name: 'three', category: 'mine' },
    { name: 'four', lightColors: { ui_accent: '#ff0000' } }, // names-claimed
    { name: 'five', category: 'neutral' }
  ]
  assert.equal(t.categorySkinCount(skins, cats, 'mine'), 4)
  assert.equal(t.categorySkinCount(skins, cats, 'neutral'), 1)
  assert.equal(t.categorySkinCount(skins, cats, 'absent'), 0)
  assert.match(t.categoryDeleteNotice({ id: 'mine', title: 'Mine' }, 1).message, /^1 skin holds/)
  assert.match(t.categoryDeleteNotice({ id: 'mine', title: 'Mine' }, 0).message, /^0 skins hold/)
})

// --- built-ins are read-only ----------------------------------------------------

test('built-in shelves render read-only with the reason and no lifecycle control', async () => {
  const { context: t } = await loadPlugin()
  const modal = t.CategoryModal(baseModal())
  const labels = findAll(modal, el => el.props && typeof el.props['aria-label'] === 'string')
    .map(el => el.props['aria-label'])
  for (const verb of ['Rename category ', 'Move category ', 'Delete category ', 'Save title for category ']) {
    assert.ok(!labels.some(label => label.startsWith(verb)), 'no ' + verb.trim() + ' control for a built-in')
  }
  const text = stringsIn(modal)
  assert.match(text, /measured/, 'the reason is on screen')
  assert.match(text, /read-only/, 'and so is the read-only state')
  const chips = findAll(modal, el => el && el.type === 'span'
    && el.props && typeof el.props.title === 'string' && /measured shelf/.test(el.props.title))
  assert.equal(chips.length, 12, 'all twelve built-ins carry the reason on their chip')
})

// --- import conflicts: one notice, both titles ---------------------------------

test('import category conflicts produce ONE notice naming kept and offered titles', async () => {
  const { context: t } = await loadPlugin()
  const notice = t.categoryConflictNotice([
    { id: 'work', kept: 'My Workflow', offered: 'Workflow' },
    { id: 'play', kept: 'My Playlist', offered: 'Playlist' }
  ])
  assert.ok(notice, 'one notice')
  assert.equal(notice.kind, 'warning')
  const text = [notice.title, notice.message, notice.detail].join(' ')
  for (const word of ['My Workflow', 'Workflow', 'My Playlist', 'Playlist']) {
    assert.ok(text.includes(word), 'the notice names ' + word)
  }
  assert.equal(t.categoryConflictNotice([]), null, 'no conflicts, no notice')
  assert.equal(t.categoryConflictNotice(null), null)
  assert.equal(t.categoryConflictNotice([{ id: 'x', kept: 'A' }]).detail,
    'The pack offered: . Your own titles were left alone.', 'a missing offered title is still honest')
})
