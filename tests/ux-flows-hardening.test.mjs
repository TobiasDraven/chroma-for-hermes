/**
 * R4 frontend UX/user-flow hardening.
 *
 * These tests drive the SHIPPED bundle (the generated plugin.js) through the
 * shared VM harness. They cover the flows a DOM snapshot cannot: a fork that
 * must exist at the next boot, a native theme whose mode toggle must actually
 * paint, a gateway false that must not undo a successful apply, an Escape that
 * must cancel only the inline fork prompt, orphan cards whose 404-ing actions
 * must disappear, a rename that must move every local mirror, a reset/save that
 * must repaint now, and a local import that must be removable.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'

import { loadPlugin } from './helpers/load-plugin.mjs'

const tick = () => new Promise(resolve => setTimeout(resolve, 10))
const plain = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))

function collect(node, acc = []) {
  if (node === null || node === undefined || typeof node !== 'object') return acc
  if (Array.isArray(node)) { for (const child of node) collect(child, acc); return acc }
  acc.push(node)
  if (node.props && node.props.children !== undefined) collect(node.props.children, acc)
  return acc
}

const findAll = (tree, predicate) => collect(tree).filter(predicate)
const find = (tree, predicate) => findAll(tree, predicate)[0] || null
const byLabel = (tree, label) => find(tree, node => node.props && node.props['aria-label'] === label)
const byText = (tree, text) => find(tree, node => node.props && node.props.children === text)

/** A hook with real per-index state, so a second render sees updates made by
 *  a click on the first. The harness executes component bodies directly; this
 *  makes the event -> set state -> re-render loop observable without a DOM. */
function stateHook(initial = {}) {
  const state = []
  const calls = []
  let i = 0
  const useState = (value) => {
    const index = i++
    if (!Object.prototype.hasOwnProperty.call(state, index)) {
      state[index] = Object.prototype.hasOwnProperty.call(initial, index)
        ? initial[index]
        : (typeof value === 'function' ? value() : value)
    }
    const set = next => {
      state[index] = typeof next === 'function' ? next(state[index]) : next
      calls.push({ index, value: state[index] })
    }
    return [state[index], set]
  }
  return { useState, state, calls, reset: () => { i = 0 } }
}

function register(context, { storage, contributions = [], rest } = {}) {
  context.plugin.register({
    rest: rest || (async () => ({ skins: [], overrides: {} })),
    register: contribution => contributions.push(contribution),
    storage,
    notify() {},
    navigate() {},
    onEvent() { return () => {} }
  })
  return contributions
}

function themeApi(overrides = {}) {
  const calls = { setTheme: [], setMode: [], previewTheme: [], clearThemePreview: [] }
  const api = {
    themeName: 'nous',
    mode: 'dark',
    renderedMode: 'dark',
    availableThemes: [{ name: 'nous', label: 'Nous' }],
    setTheme: name => { calls.setTheme.push(name) },
    setMode: mode => { calls.setMode.push(mode) },
    previewTheme: (name, mode) => { calls.previewTheme.push([name, mode]) },
    clearThemePreview: () => { calls.clearThemePreview.push(true) },
    ...overrides
  }
  return { api, calls }
}

/** Find the pane's Preview-mode SegmentedControl, whatever stub rendered it. */
const modeControl = tree => find(tree, node => node.props && Array.isArray(node.props.options)
  && node.props.options.some(option => option && option.id === 'dark')
  && (node.props['aria-label'] === 'Preview mode' || node.props.value === 'dark' || node.props.value === 'light'))

test('an owned save and a fork are cached in Chroma boot store and re-registered on the next launch', async () => {
  const map = new Map()
  const storage = { get: key => (map.has(key) ? map.get(key) : null), set: (key, value) => map.set(key, value) }
  const first = await loadPlugin()
  const contributions = register(first.context, { storage })
  const t = first.context.testHelpers

  t.foldSavedSkin('forked-skin', {
    light: { background: '#101010', ui_accent: '#00ff00' },
    dark: { background: '#000000', ui_accent: '#00aa00' },
    typography: { fontSans: 'Inter' }
  })
  const stored = plain(map.get(t.CHROMA_THEMES_KEY))
  assert.ok(stored['forked-skin'], 'the fork is in the same store imports use')
  assert.equal(stored['forked-skin'].themePickerSource, 'owned')
  assert.equal(stored['forked-skin'].colors.background, '#101010')
  assert.equal(stored['forked-skin'].darkColors.background, '#000000')
  assert.equal(stored['forked-skin'].typography.fontSans, 'Inter')
  assert.equal(contributions.filter(c => c.id === 'theme:forked-skin').length, 0,
    'the current session publishes through reRegisterSceneTheme, not register()')

  // An in-place edit of an existing card must update the SAME store record.
  t.foldSavedSkin('forked-skin', { light: { background: '#222222' }, dark: { background: '#020202' } })
  const edited = plain(map.get(t.CHROMA_THEMES_KEY))['forked-skin']
  assert.equal(edited.colors.background, '#222222', 'the written palette wins in the cache too')
  assert.equal(edited.darkColors.background, '#020202')

  // A new plugin instance shares only the storage: this is the restart.
  const second = await loadPlugin()
  const boot = register(second.context, { storage })
  assert.ok(boot.some(c => c.id === 'theme:forked-skin'), 'register() contributes the fork at boot')
  assert.equal(second.context.testHelpers.IMPORTED_SKINS.some(s => s.name === 'forked-skin'), true)
  assert.equal(boot.find(c => c.id === 'theme:forked-skin').data.colors.background, '#222222',
    'the boot palette is the saved one, not the original')

  const before = map.size
  t.foldSavedSkin('nothing-to-fold', null)
  assert.equal(map.size, before, 'an empty read-back writes nothing')
})

test('the pane mode toggle hands the polarity to the provider for a core/native theme', async () => {
  const { api, calls } = themeApi({ themeName: 'nous' })
  const { context } = await loadPlugin({ stubbed: { SegmentedControl: props => ({ type: 'div', props }) }, host: { request: async () => ({}) } })
  // Swap the default useTheme stub for one that reports a native theme.
  const fresh = await loadPlugin({
    stubbed: { SegmentedControl: props => ({ type: 'div', props }), useTheme: () => api },
    host: { request: async () => ({}) }
  })
  const tree = fresh.context.ThemePicker({})
  const control = modeControl(collect(tree))
  assert.ok(control, 'the Preview-mode control is rendered')
  assert.equal(fresh.context.testHelpers.SKINS.some(s => s.name === 'nous'), false, 'nous is not a Chroma scene')
  await control.props.onChange('light')
  assert.deepEqual(plain(calls.setMode), ['light'], 'the provider was told to switch polarity')
  const appearance = plain(JSON.parse(fresh.context.localStorage.getItem('chroma-appearance-v1')))
  assert.deepEqual(appearance.default, { theme: 'nous', mode: 'light' }, 'Chroma remembers it for this profile')
  assert.equal(context.testHelpers.SKINS.some(s => s.name === 'nous'), false)
})

test('a successful host apply keeps the new mode even when the gateway sync reports false', async () => {
  const hook = stateHook()
  const { api, calls } = themeApi({ themeName: 'alabaster' })
  const sceneName = 'alabaster'
  api.availableThemes = [{ name: sceneName, label: 'Alabaster' }]
  const { context } = await loadPlugin({
    stubbed: { SegmentedControl: props => ({ type: 'div', props }), useState: hook.useState, useTheme: () => api },
    host: { request: async () => ({}) }
  })
  context.localStorage.setItem('chroma-apply-scope-v1', JSON.stringify({ default: 'profile' }))
  const control = modeControl(collect(context.ThemePicker({})))
  assert.ok(control, 'the control is rendered')
  hook.reset()
  context.ThemePicker({})
  await control.props.onChange('light')
  await tick()
  assert.deepEqual(plain(calls.setTheme), [sceneName], 'Desktop accepted the scene')
  const modeWrites = hook.calls.filter(call => call.index === 5).map(call => call.value)
  assert.deepEqual(modeWrites, ['light'], 'no revert: gateway sync false is not a refused apply')
})

test('a refused host hand-off still reverts the mode toggle', async () => {
  const hook = stateHook()
  const { api } = themeApi({ themeName: 'alabaster' })
  api.availableThemes = [{ name: 'alabaster', label: 'Alabaster' }]
  api.setTheme = () => { throw new Error('provider refused') }
  const { context } = await loadPlugin({
    stubbed: { SegmentedControl: props => ({ type: 'div', props }), useState: hook.useState, useTheme: () => api },
    host: { request: async () => ({}) }
  })
  const control = modeControl(collect(context.ThemePicker({})))
  await control.props.onChange('light')
  await tick()
  const modeWrites = hook.calls.filter(call => call.index === 5).map(call => call.value)
  assert.deepEqual(modeWrites, ['light', 'dark'], 'a real refusal still restores the previous mode')
})

test('Escape in the editor fork-name field cancels only the prompt, not the dialog', async () => {
  const docHandlers = []
  let closes = 0
  const hook = stateHook({ 3: true }) // EditorModal: light, dark, fonts, forking, forkName, forkError
  const { context } = await loadPlugin({
    stubbed: {
      useEffect: fn => { fn(); return () => {} },
      useState: hook.useState
    }
  })
  context.document.addEventListener = (type, fn) => { if (type === 'keydown') docHandlers.push(fn) }
  context.document.removeEventListener = () => {}
  context.document.activeElement = null
  const tree = context.testHelpers.EditorModal({
    scene: context.testHelpers.SKINS[0], overrides: {}, owned: false, mode: 'dark', busy: null,
    modes: ['light', 'dark'], caps: {}, onClose: () => { closes++ }, onSave() {}, onReset() {}, onDuplicate() {}, announcement: ''
  })
  const input = byLabel(tree, 'Name for the new skin')
  const overlay = find(tree, node => node.props && node.props.role === 'dialog')
  assert.ok(input && overlay && docHandlers.length === 1, 'the prompt and both Escape paths are in play')

  const event = {
    key: 'Escape', defaultPrevented: false, stopped: false,
    preventDefault() { this.defaultPrevented = true },
    stopPropagation() { this.stopped = true }
  }
  input.props.onKeyDown(event)
  assert.equal(event.defaultPrevented, true)
  assert.equal(event.stopped, true)
  assert.equal(hook.calls.some(call => call.index === 3 && call.value === false), true, 'forking was cleared')
  // Even if a stray listener saw the event, a handled event must not close the modal.
  for (const handler of docHandlers) handler(event)
  overlay.props.onKeyDown(event)
  assert.equal(closes, 0, 'the unsaved colour draft is still open')

  // Escape pressed anywhere ELSE in the dialog still closes it.
  const outside = { key: 'Escape', preventDefault() {} }
  for (const handler of docHandlers) handler(outside)
  assert.equal(closes, 1, 'normal Escape-to-close still works')
})

test('an unindexed/orphan card exposes Delete with confirmation and no 404-ing actions', async () => {
  const { context } = await loadPlugin()
  const t = context.testHelpers
  const orphan = { name: 'orphan', label: 'Orphan', colors: { background: '#111111' }, unindexed: true }
  const deleted = []
  const actions = t.ThemeCardActions({
    scene: orphan, managing: false, onDelete: name => deleted.push(name), onRename() {}, onExport() {},
    categories: [], onSetCategory() {}
  })
  const labels = collect(actions).map(node => node.props && node.props['aria-label']).filter(Boolean).filter(label => label !== 'Orphan manage actions')
  assert.equal(labels.join('|'), 'Delete Orphan (unindexed)', 'only the supported action is offered')
  assert.equal(labels.some(label => /rename|export|category/i.test(label)), false)
  assert.equal(find(actions, node => node.props && node.props['data-unindexed'] === 'true') !== null, true)
  assert.equal(t.isUnindexedScene({ name: 'x', row: { unindexed: true } }), true, 'row-level marker is honoured too')

  // The one action forces a confirmation that explains WHY this skin is special.
  const hook = stateHook({ 1: true })
  const confirmed = await loadPlugin({ stubbed: { useState: hook.useState } })
  const confirmScene = { ...orphan }
  const confirmTree = confirmed.context.testHelpers.ThemeCardActions({
    scene: confirmScene, managing: false, onDelete: name => deleted.push(name), onRename() {}, onExport() {},
    categories: [], onSetCategory() {}
  })
  const question = find(confirmTree, node => typeof node.props?.children === 'string' && /no record/i.test(node.props.children))
  assert.ok(question, 'the confirmation says Chroma has no record of the skin')
  byLabel(confirmTree, 'Delete Orphan').props.onClick()
  assert.deepEqual(plain(deleted), ['orphan'])

  // The edit gear is gone; Fork stays because it writes a fresh indexed skin.
  const card = t.ThemeCard({
    scene: orphan, mode: 'dark', active: false, applying: null, onApply() {}, owned: true, managing: false,
    onDelete() {}, onRename() {}, onExport() {}, previewing: false, previewUntil: 0,
    onPreview() {}, onStopPreview() {}, shape: 'square', localScope: false, onEdit() {}, onDuplicate() {},
    edited: false, categories: [], onSetCategory() {}, favorited: false, onToggleFavorite() {}
  })
  const cardLabels = collect(card).map(node => node.props && node.props['aria-label']).filter(Boolean)
  assert.equal(cardLabels.some(label => /^Edit /.test(label)), false, 'no edit door for an unindexed row')
  assert.equal(cardLabels.some(label => /^Duplicate /.test(label)), true, 'forking into a new indexed skin is allowed')

  const modal = t.EditorModal({
    scene: orphan, overrides: {}, owned: true, mode: 'dark', busy: null, modes: ['light', 'dark'], caps: {},
    onClose() {}, onSave() {}, onReset() {}, onDuplicate() {}, announcement: ''
  })
  assert.match(JSON.stringify(collect(modal).map(node => node.props?.children).filter(x => typeof x === 'string').join(' ')),
    /no record of this skin.*Delete.*Fork/i, 'the editor subtitle tells the truth about what works')
})

test('renaming a skin drops the old card, moves the boot record, re-registers and repairs the active name', async () => {
  const map = new Map()
  const storage = { get: key => (map.has(key) ? map.get(key) : null), set: (key, value) => map.set(key, value) }
  const hook = stateHook({ 18: { 'old-skin': { name: 'old-skin', source: 'owned' } } })
  const contributions = []
  const requests = []
  const setTheme = []
  const api = themeApi({ themeName: 'old-skin', availableThemes: [{ name: 'old-skin', label: 'Old' }, { name: 'new-skin', label: 'New' }] })
  api.api.setTheme = name => { setTheme.push(name) }
  const { context } = await loadPlugin({
    stubbed: { useState: hook.useState, useTheme: () => api.api, ScrollArea: props => ({ type: 'div', props }) },
    host: {
      request: async (method, payload) => { requests.push([method, payload]); return {} },
      rest: async path => ({ skins: [{ name: 'new-skin', source: 'owned' }], overrides: {} })
    }
  })
  register(context, { storage, contributions })
  const t = context.testHelpers
  t.IMPORTED_SKINS.push({
    name: 'old-skin', label: 'Old', modeSupport: 'dynamic', colors: { background: '#111111' }, darkColors: { background: '#000000' },
    lightColors: { background: '#111111' }, themePickerSource: 'owned'
  })
  t.persistTheme({ name: 'old-skin', label: 'Old', themePickerSource: 'owned', colors: { background: '#111111' }, darkColors: { background: '#000000' } })
  const appearance = { default: { theme: 'old-skin', mode: 'dark' } }
  storage.set('chroma-appearance-v1', appearance)
  context.localStorage.setItem('chroma-appearance-v1', JSON.stringify(appearance))

  hook.reset()
  let tree = context.ThemePicker({})
  const renameButton = byLabel(tree, 'Rename Old')
  assert.ok(renameButton, 'the owned card offers a rename')
  renameButton.props.onClick() // setDraft(name), setRenaming(true)
  hook.reset()
  tree = context.ThemePicker({})
  const input = byLabel(tree, 'New name for Old')
  assert.ok(input, 'the inline rename field is up')
  input.props.onChange({ target: { value: 'new-skin' } })
  hook.reset()
  tree = context.ThemePicker({})
  byLabel(tree, 'Save rename of Old').props.onClick()
  await tick()

  assert.equal(t.IMPORTED_SKINS.some(scene => scene.name === 'old-skin'), false, 'the ghost card is gone')
  assert.equal(t.IMPORTED_SKINS.some(scene => scene.name === 'new-skin'), true, 'the new card is present')
  const stored = plain(map.get(t.CHROMA_THEMES_KEY))
  assert.equal(stored['old-skin'], undefined, 'the old boot record is gone')
  assert.equal(stored['new-skin'].themePickerSource, 'owned', 'the new boot record was written')
  assert.ok(contributions.some(c => c.id === 'theme:new-skin'), 'the new name is published to the host')
  assert.deepEqual(plain(setTheme), ['new-skin'], 'the provider was handed the new active name')
  assert.deepEqual(plain(map.get('chroma-appearance-v1')).default,
    { theme: 'new-skin', mode: 'dark' }, 'the active record was moved')
  assert.ok(requests.some(([method, payload]) => method === 'config.set' && payload.value === 'new-skin'),
    'a global-scope rename still broadcasts the new name')
})

test('reset repaints the authored palette immediately, including an imported skin', async () => {
  const imported = {
    name: 'imported-x', label: 'Imported X', colors: { background: '#101010' },
    lightColors: { background: '#101010' }, darkColors: { background: '#000000' },
    themePickerSource: 'tweakcn', modeSupport: 'dynamic'
  }
  const setTheme = []
  const api = themeApi({ themeName: 'imported-x', availableThemes: [{ name: 'imported-x', label: 'Imported X' }] })
  api.api.setTheme = name => { setTheme.push(name) }
  const contributions = []
  const hook = stateHook({
    21: { 'imported-x': { light: { background: '#ff0000' }, dark: {} } },
    22: { name: 'imported-x' }
  })
  const { context } = await loadPlugin({
    stubbed: { useState: hook.useState, useTheme: () => api.api, ScrollArea: props => ({ type: 'div', props }) },
    host: { rest: async path => (path === 'overrides' ? { overrides: {} } : {}) }
  })
  register(context, { contributions })
  context.testHelpers.IMPORTED_SKINS.push(imported)
  context.localStorage.setItem('chroma-appearance-v1', JSON.stringify({ default: { theme: 'imported-x', mode: 'dark' } }))
  const tree = context.ThemePicker({})
  const reset = byText(tree, 'Reset')
  assert.ok(reset, 'an overridden imported skin shows Reset in the editor')
  reset.props.onClick() // onReset(scene.name)
  await tick()
  assert.deepEqual(plain(setTheme), ['imported-x'], 'the authored palette was re-handed-off, not deferred to next boot')
  assert.ok(contributions.some(c => c.id === 'theme:imported-x'), 'the reset scene was re-registered')
})

test('an imported-skin override save repaints the live surface too', async () => {
  const setTheme = []
  const api = themeApi({ themeName: 'imported-y', availableThemes: [{ name: 'imported-y', label: 'Imported Y' }] })
  api.api.setTheme = name => { setTheme.push(name) }
  const contributions = []
  const hook = stateHook({ 22: { name: 'imported-y' } })
  const { context } = await loadPlugin({
    stubbed: { useState: hook.useState, useTheme: () => api.api, ScrollArea: props => ({ type: 'div', props }) },
    host: { rest: async path => (path === 'overrides' ? { overrides: { 'imported-y': { light: { background: '#00ff00' }, dark: {} } } } : {}) }
  })
  register(context, { contributions })
  context.testHelpers.IMPORTED_SKINS.push({
    name: 'imported-y', label: 'Imported Y', colors: { background: '#101010' },
    lightColors: { background: '#101010' }, darkColors: { background: '#000000' },
    themePickerSource: 'tweakcn', modeSupport: 'dynamic'
  })
  context.localStorage.setItem('chroma-appearance-v1', JSON.stringify({ default: { theme: 'imported-y', mode: 'dark' } }))
  const save = byText(context.ThemePicker({}), 'Save')
  assert.ok(save, 'the editor Save button is rendered')
  save.props.onClick()
  await tick()
  assert.deepEqual(plain(setTheme), ['imported-y'], 'the edited imported palette reaches the provider')
  assert.ok(contributions.some(c => c.id === 'theme:imported-y'), 'the resolved scene was published')
})

test('applying a card clears the host-side preview overlay, not just our timer', async () => {
  const { api, calls } = themeApi({ themeName: 'nous', availableThemes: [] })
  const { context } = await loadPlugin({
    stubbed: { useTheme: () => api, ScrollArea: props => ({ type: 'div', props }) },
    host: { request: async () => ({}) }
  })
  const tree = context.ThemePicker({})
  const apply = find(tree, node => node.props && typeof node.props['aria-label'] === 'string'
    && /^Apply .+ \(dark variant\)$/.test(node.props['aria-label']))
  assert.ok(apply, 'the card is rendered')
  apply.props.onClick()
  assert.equal(calls.clearThemePreview.length, 1, 'the host was told to drop the preview before the apply')
})

test('a local-only import has a working local delete path', async () => {
  const map = new Map()
  const storage = { get: key => (map.has(key) ? map.get(key) : null), set: (key, value) => map.set(key, value) }
  const deletes = []
  const hook = stateHook({ 0: 'other', 18: {} })
  const { context } = await loadPlugin({
    stubbed: { useState: hook.useState, useTheme: () => themeApi({ themeName: 'other', availableThemes: [] }).api, ScrollArea: props => ({ type: 'div', props }) },
    host: { rest: async (path, options) => { deletes.push([path, options]); return { skins: [], overrides: {} } } }
  })
  register(context, { storage })
  const t = context.testHelpers
  t.IMPORTED_SKINS.push({
    name: 'local-only', label: 'Local Only', modeSupport: 'dynamic', colors: { background: '#101010' },
    lightColors: { background: '#101010' }, themePickerSource: 'local'
  })
  t.persistTheme({ name: 'local-only', themePickerSource: 'local', colors: { background: '#101010' } })

  hook.reset()
  let tree = context.ThemePicker({})
  const toolbar = find(tree, node => node.props && node.props['aria-label'] === 'Local Only manage actions')
  assert.ok(toolbar, 'a local import now has a manage row')
  const labels = collect(toolbar).map(node => node.props && node.props['aria-label']).filter(Boolean)
  const actions = plain(labels).filter(label => !/ manage actions$/.test(label))
  assert.deepEqual(actions, ['Delete Local Only (unindexed)'], 'only the force delete action is offered')
  assert.ok(find(tree, node => node.props && node.props.children === 'local only'), 'the card says it is local only')
  byLabel(toolbar, 'Delete Local Only (unindexed)').props.onClick()
  hook.reset()
  tree = context.ThemePicker({})
  byLabel(tree, 'Delete Local Only').props.onClick()
  await tick()
  assert.equal(deletes.length, 0, 'no backend DELETE is attempted for a skin with no backend record')
  assert.equal(t.IMPORTED_SKINS.some(scene => scene.name === 'local-only'), false, 'the card is gone')
  assert.equal(plain(map.get(t.CHROMA_THEMES_KEY))['local-only'], undefined, 'the boot record is gone')
})

test('register stays synchronous and writes no host-namespaced localStorage keys', async () => {
  const source = await readFile(new URL('../chroma/desktop/plugin.js', import.meta.url), 'utf8')
  const imports = source.match(/^import .*$/gm) || []
  assert.equal(imports.length, 3, 'only the three ESM specifiers are imported')

  const { context } = await loadPlugin()
  const keys = []
  const result = context.plugin.register({
    rest: async () => ({}),
    register() {},
    storage: {
      get: () => null,
      set: key => keys.push(key)
    }
  })
  assert.equal(result, undefined, 'register() does not return a promise')
  assert.equal(keys.some(key => typeof key === 'string' && key.startsWith('hermes.')), false,
    'no hermes.* app key is written by register()')
})
