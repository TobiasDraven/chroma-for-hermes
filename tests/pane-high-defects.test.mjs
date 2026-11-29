/**
 * V2.2 HIGH pane defects: R4 finding 2 and R5 findings 4 and 5.
 *
 * Each test drives the SHIPPED build (plugin.js) through the shared VM harness,
 * so it fails on the unfixed template and passes only after regenerate.py.
 * A hand-written element-shaped object is avoided: Button/Input stubs below are
 * real functions called by the harness's jsx(), which brands the result.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { loadPlugin } from './helpers/load-plugin.mjs'

const tick = () => new Promise(resolve => setTimeout(resolve, 10))

function collect(node, acc = []) {
  if (node === null || node === undefined || typeof node !== 'object') return acc
  if (Array.isArray(node)) { for (const child of node) collect(child, acc); return acc }
  acc.push(node)
  if (node.props && node.props.children !== undefined) collect(node.props.children, acc)
  if (node.props && node.props.management) collect(node.props.management, acc)
  return acc
}
const find = (tree, predicate) => collect(tree).find(predicate) || null
const byText = (tree, text) => find(tree, node => node.props && node.props.children === text)

/** Real per-index useState, so a click and a re-render observe the same state. */
function stateHook(initial = {}) {
  const state = []
  let i = 0
  const useState = (value) => {
    const index = i++
    if (!Object.prototype.hasOwnProperty.call(state, index)) {
      state[index] = Object.prototype.hasOwnProperty.call(initial, index)
        ? initial[index]
        : (typeof value === 'function' ? value() : value)
    }
    return [state[index], next => { state[index] = typeof next === 'function' ? next(state[index]) : next }]
  }
  return { useState, reset: () => { i = 0 } }
}

const PRESET = {
  name: 'late-import',
  cssVars: {
    light: {
      background: '#101010', foreground: '#f0f0f0', primary: '#00ff00',
      'primary-foreground': '#000000', border: '#333333'
    },
    dark: { background: '#000000', foreground: '#ffffff' }
  }
}

function register(ctx, rest) {
  ctx.plugin.register({
    rest: rest || (async () => ({})),
    register() {},
    storage: { get: () => null, set() {} },
    notify() {},
    navigate() {},
    onEvent: () => () => {}
  })
}

test('R4-F2: an import finishing after unmount writes neither the catalog nor the host', async () => {
  const notifications = []
  const requests = []
  const cleanups = []
  let releaseFetch
  // useState index 12 is importRef in ThemePicker (2 from useActiveSkin + q,
  // announcement, applying, mode, importMode, scope, shape, size, favorites,
  // groupMode). importMode's default is 'url', so the first await is fetch.
  const hook = stateHook({ 12: 'late-import' })
  const { context } = await loadPlugin({
    stubbed: {
      useState: hook.useState,
      useEffect: (fn) => { const off = fn(); if (typeof off === 'function') cleanups.push(off) },
      Button: props => ({ type: 'button', props }),
      Input: props => ({ type: 'input', props }),
      SegmentedControl: props => ({ type: 'div', props })
    },
    host: {
      request: async (method, payload) => { requests.push([method, payload]); return {} },
      notify: n => notifications.push(n),
      onEvent: () => () => {}
    }
  })
  register(context, async (path) => ({ skins: [], overrides: {}, packs: [], categories: [] }))
  context.fetch = () => new Promise(resolve => { releaseFetch = resolve })

  const importButton = byText(context.ThemePicker({}), 'Import')
  assert.ok(importButton, 'the pane offers the import button')
  const started = importButton.props.onClick()
  await tick()
  assert.ok(releaseFetch, 'the import is parked on the fetch await')
  for (const off of cleanups.splice(0)) off() // the user navigated away

  releaseFetch({ ok: true, status: 200, text: async () => JSON.stringify(PRESET) })
  await started
  await tick()

  const t = context.testHelpers
  assert.equal(t.IMPORTED_SKINS.some(s => s && s.name === 'late-import'), false,
    'a dead pane must not push into the shared catalog')
  assert.equal(requests.some(([method, body]) => method === 'config.set' && body.value === 'late-import'), false,
    'a dead pane must not set the host skin')
  assert.equal(notifications.some(n => /Imported late-import/.test(n.message || '')), false,
    'a dead pane must not raise a toast')
  assert.equal(context.localStorage.getItem(t.CHROMA_THEMES_KEY), null,
    'a dead pane must not persist a theme it cannot report')
})

test('R5-F4: Export all stays disabled when the only owned rows are unindexed', async () => {
  // useState index 18 is `owned` (the pane's index of backend rows).
  const orphan = { name: 'orphan', label: 'Orphan', unindexed: true, colors: { background: '#111111' } }
  const { context } = await loadPlugin({ stubbed: { useState: stateHook({ 18: { orphan } }).useState } })
  const button = byText(context.ThemePicker({}), 'Export all')
  assert.ok(button, 'the pane offers Export all')
  assert.equal(button.props.disabled, true,
    'an orphan has no index record, so the backend export cannot produce a file')
  assert.match(button.props.title, /indexed/i, 'the title must state the count it actually exports')

  const indexed = { name: 'real', label: 'Real', source: 'owned', colors: { background: '#111111' } }
  const second = await loadPlugin({ stubbed: { useState: stateHook({ 18: { real: indexed } }).useState } })
  const enabled = byText(second.context.ThemePicker({}), 'Export all')
  assert.equal(enabled.props.disabled, false, 'one indexed row is exportable')
  assert.match(enabled.props.title, /1 indexed/i, 'the honest count is on the control')
})

test('R5-F5: Save filter as pack never posts names the backend does not own', async () => {
  const requests = []
  const notices = []
  const rest = async (path, opts) => {
    requests.push([path, opts])
    if (path === 'packs/export') return { name: 'chroma-pack', members: [], skins: [], filename: 'chroma-pack.json' }
    return { skins: [], overrides: {}, packs: [], categories: [] }
  }
  const load = async (ownedState) => {
    // packsOpen is ThemePicker's index 13. Opening Manage is done through the
    // real control, so the deeper modal's hook index stays correct even when an
    // owned row adds a card before it.
    const hook = stateHook({ 13: true, ...(ownedState === undefined ? {} : { 18: ownedState }) })
    const built = await loadPlugin({
      stubbed: { useState: hook.useState, Button: props => ({ type: 'button', props }) },
      host: { notify: n => notices.push(n) }
    })
    register(built.context, rest)
    hook.reset()
    const manage = byText(built.context.ThemePicker({}), 'Manage packs…')
    assert.ok(manage, 'the pack dialog offers management')
    manage.props.onClick()
    hook.reset()
    const button = byText(built.context.ThemePicker({}), 'Save filter as pack')
    assert.ok(button, 'the pack control is in the pane')
    return button
  }

  // Default state: the whole catalogue is visible and NOTHING is owned.
  const defaultButton = await load()
  await defaultButton.props.onClick()
  await tick()
  assert.equal(requests.some(([path]) => path === 'packs/export'), false,
    'a default-state export must not send built-ins that the backend 404s')
  assert.ok(notices.some(n => /no owned skins in the current filter/i.test(n.message || '')),
    'the user is told why nothing was saved')

  // With one owned row, exactly that row may travel — never a catalogue name.
  requests.length = 0
  const ownedState = {
    'owned-one': {
      name: 'owned-one', label: 'Owned One', source: 'owned',
      colors: { background: '#111111' }, lightColors: { background: '#111111' },
      darkColors: { background: '#000000' }
    }
  }
  const button = await load(ownedState)
  await button.props.onClick()
  await tick()
  const exportCall = requests.find(([path]) => path === 'packs/export')
  assert.ok(exportCall, 'the owned filter has a pack to export')
  assert.deepEqual(JSON.parse(JSON.stringify(exportCall[1].body.members)), ['owned-one'],
    'every member must be an owned skin the backend can look up')
  assert.match(button.props.title, /owned skins in the current filter/i,
    'the title must not promise that built-ins are included')
})

// ---- Pane 2: R4 F4/F7 and R5 F6-F15 -----------------------------------------
// Every test below is written against the SHIPPED build. Each one must fail
// before its fix and pass only after regenerate.py.

const stringChildren = node => collect(node)
  .map(n => n && n.props && n.props.children)
  .filter(v => typeof v === 'string').join(' ')

test('R4-F4: a throw on the apply path is reported, not swallowed', async () => {
  const notifications = []
  const first = await loadPlugin()
  const scene = first.context.testHelpers.SKINS.find(s => s && s.darkColors)
  const hook = stateHook({ 0: scene.name })
  const { context } = await loadPlugin({
    stubbed: { useState: hook.useState },
    host: { notify: n => notifications.push(n) }
  })
  const chip = context.ThemeChip({})
  const button = collect(chip).find(n => n.props && /^Switch to /.test(n.props.title || ''))
  assert.ok(button, 'the chip offers a mode toggle')
  context.applyScene = () => { throw new Error('host boom') }
  button.props.onClick()
  assert.ok(notifications.some(n => /Apply failed: host boom/.test(n.message || '')),
    'a throwing apply must raise a message instead of escaping into the host')
})

test('R4-F7: a manage action finishing after unmount writes neither file nor host', async () => {
  const notifications = []
  const cleanups = []
  let releaseExport
  const hook = stateHook({ 18: { real: { name: 'real', label: 'Real', source: 'owned', colors: { background: '#111111' } } } })
  const { context } = await loadPlugin({
    stubbed: {
      useState: hook.useState,
      useEffect: fn => { const off = fn(); if (typeof off === 'function') cleanups.push(off) }
    },
    host: { notify: n => notifications.push(n), onEvent: () => () => {} }
  })
  register(context, path => {
    if (path === 'export') return new Promise(resolve => { releaseExport = resolve })
    return Promise.resolve({ skins: [], overrides: {}, packs: [], categories: [] })
  })
  const button = byText(context.ThemePicker({}), 'Export all')
  assert.ok(button && button.props.disabled === false, 'the pane offers Export all')
  const started = button.props.onClick()
  await tick()
  assert.ok(releaseExport, 'the export is parked on the backend await')
  notifications.length = 0 // mount-time notices are not the action under test
  for (const off of cleanups.splice(0)) off() // the user navigated away
  releaseExport({ count: 1, filename: 'x.yaml', files: [{ yaml: 'x' }] })
  await started
  await tick()
  assert.equal(notifications.length, 0, 'a dead pane must not raise a toast')
  assert.equal(context.__anchors.length, 0, 'a dead pane must not save a file')
})

test('R5-F6: export-all names the files it could not read', async () => {
  const notifications = []
  const hook = stateHook({ 18: { real: { name: 'real', label: 'Real', source: 'owned', colors: { background: '#111111' } } } })
  const { context } = await loadPlugin({
    stubbed: { useState: hook.useState },
    host: { notify: n => notifications.push(n) }
  })
  register(context, path => path === 'export'
    ? Promise.resolve({ count: 2, filename: 'x.yaml', files: [{ yaml: 'a' }], unreadable: ['broken'] })
    : Promise.resolve({ skins: [], overrides: {}, packs: [], categories: [] }))
  const button = byText(context.ThemePicker({}), 'Export all')
  await button.props.onClick()
  await tick()
  assert.ok(notifications.some(n => /1 unreadable/.test(n.message || '')),
    'the count must admit the skin the backend could not read')
})

test('R5-F8: a 404 naming a missing file does not promise a restart', async () => {
  const { context } = await loadPlugin()
  const missing = context.overrideFailureNotice({ status: 404, message: "'x' has no skin file" }, 'save', 'skin')
  assert.doesNotMatch(missing.message, /restart/i, 'a restart cannot create a missing palette')
  assert.match(missing.message, /no authored palette/i, 'the user is told what is actually absent')
  assert.match(context.overrideFailureNotice({ status: 404 }, 'save', 'skin').message, /Restart Hermes/,
    'a bare route 404 still gets the restart instruction')
})

test('R5-F9: the pack delete confirm does not promise to trash every named skin', async () => {
  const { context } = await loadPlugin()
  const notice = context.packDeleteNotice({ name: 'p' }, true)
  assert.doesNotMatch(notice.message, /every skin it names go/i)
  assert.match(notice.message, /still exists|Chroma owns/i, 'the confirm names what the backend can actually trash')
})

test('R5-F10: an alpha value says that its opacity was dropped', async () => {
  const hook = stateHook()
  const { context } = await loadPlugin({ stubbed: { useState: hook.useState } })
  const props = { id: 'bg', value: '#000000', label: 'Background', onChange() {} }
  const input = collect(context.ColorField(props)).find(n => n.props && n.props.type === 'text')
  assert.ok(input, 'the hex field exists')
  input.props.onChange({ target: { value: '#11223344' } })
  hook.reset()
  assert.match(stringChildren(context.ColorField(props)), /Alpha dropped/,
    'the accepted 8-digit value must not hide the loss of alpha')
})

test('R5-F11: a failed Chroma-scene mode switch says why', async () => {
  const notifications = []
  const first = await loadPlugin()
  const scene = first.context.testHelpers.SKINS.find(s => s && s.darkColors)
  const hook = stateHook({
    0: scene.name,
    18: { [scene.name]: { name: scene.name, label: scene.label, source: 'owned', colors: scene.colors } }
  })
  const { context } = await loadPlugin({
    stubbed: { useState: hook.useState, SegmentedControl: props => ({ type: 'div', props }) },
    host: { notify: n => notifications.push(n) }
  })
  register(context)
  context.applyScene = () => { throw new Error('gateway refused') }
  const group = collect(context.ThemePicker({})).find(n => n.props && n.props.title === 'Preview in dark or light mode')
  assert.ok(group, 'the mode control is in the pane')
  const control = collect(group).find(n => n !== group && n.props && typeof n.props.onChange === 'function')
  assert.ok(control, 'the mode control has a change handler')
  control.props.onChange('dark')
  assert.ok(notifications.some(n => /Mode switch failed: gateway refused/.test(n.message || '')),
    'a snapped-back toggle must be explained on the Chroma-scene path too')
})

test('R5-F12: clicking preview on a host without previewTheme explains why', async () => {
  const notifications = []
  const { context } = await loadPlugin({
    stubbed: {
      // Let the gallery render past the host ScrollArea stub, so the real pill
      // (wired to the real startPreview) is reachable from the pane.
      ScrollArea: props => ({ type: 'div', props }),
      useTheme: () => ({ themeName: 'nous', mode: 'dark', setTheme() {}, setMode() {} })
    },
    host: { notify: n => notifications.push(n), onEvent: () => () => {} }
  })
  register(context)
  const pill = collect(context.ThemePicker({})).find(n => n.props && n.props.children === 'Preview 10s')
  assert.ok(pill, 'the preview pill is offered')
  pill.props.onClick()
  assert.ok(notifications.some(n => /not available in this Desktop/i.test(n.message || '')),
    'a click on an unsupported host must be explained instead of silently doing nothing')
})

test('R5-F14: a missing GET /schema is announced once', async () => {
  const notifications = []
  const { context } = await loadPlugin({
    stubbed: {
      // Run effects, but do not tear them down: the schema promise resolves on a
      // later microtask and needs its `alive` flag still set.
      useEffect: fn => { fn() }
    },
    host: { notify: n => notifications.push(n), onEvent: () => () => {} }
  })
  context.fetchEditorSchema = () => Promise.resolve(null)
  context.ThemePicker({})
  await tick()
  assert.ok(notifications.some(n => /without GET \/schema/i.test(n.message || '')),
    'the ready-made notice must actually be made')
})

test('R5-F15: an incomplete pack row carries the remedy, not just the fact', async () => {
  const { context } = await loadPlugin()
  const row = context.PackRow({
    pack: { name: 'Earth', slug: 'earth', memberCount: 2, members: ['a'], missing: ['b'] },
    busy: false, onExport() {}, onDelete() {}
  })
  assert.match(stringChildren(row), /Re-import it/,
    'the packMissingNotice advice must be rendered where the user can read it')
})

test('R4-F7: a toast after the refresh await is suppressed once the pane is gone', async () => {
  const notifications = []
  const cleanups = []
  let releaseRefresh
  const hook = stateHook({ 13: true, 18: { real: { name: 'real', label: 'Real', source: 'owned', colors: { background: '#111111' } } } })
  const { context } = await loadPlugin({
    stubbed: {
      useState: hook.useState,
      Button: props => ({ type: 'button', props }),
      useEffect: fn => { const off = fn(); if (typeof off === 'function') cleanups.push(off) }
    },
    host: { notify: n => notifications.push(n), onEvent: () => () => {} }
  })
  register(context, path => {
    if (path === 'packs/export') return Promise.resolve({ name: 'p' })
    if (path === 'skins') return new Promise(resolve => { releaseRefresh = resolve })
    return Promise.resolve({ skins: [], overrides: {}, packs: [], categories: [] })
  })
  hook.reset()
  const manage = byText(context.ThemePicker({}), 'Manage packs…')
  assert.ok(manage, 'the pack dialog offers management')
  manage.props.onClick()
  hook.reset()
  const button = byText(context.ThemePicker({}), 'Save filter as pack')
  assert.ok(button, 'the pane offers Save filter as pack')
  notifications.length = 0
  const started = button.props.onClick()
  await tick()
  assert.ok(releaseRefresh, 'refreshOwned is parked on the backend read')
  for (const off of cleanups.splice(0)) off() // the user navigated away mid-refresh
  releaseRefresh({ skins: [] })
  await started
  await tick()
  assert.ok(!notifications.some(n => /Pack exported/.test((n && (n.title || n.message)) || '')),
    'a dead pane must not announce an action whose refresh landed after unmount')
})

test('R5-F8b: a reset 404 does not claim the palette is missing', async () => {
  const { context } = await loadPlugin()
  const reset = context.overrideFailureNotice({ status: 404, message: "'x' has no override to reset" }, 'reset', 'override')
  assert.match(reset.message, /nothing to reset|no saved override/i,
    'a reset with no saved override is not an error about the palette')
  assert.doesNotMatch(reset.message, /no authored palette/i,
    'the authored palette is fine, so it must not be called missing')

  const save = context.overrideFailureNotice({ status: 404, message: "'x' has no skin file" }, 'save', 'skin')
  assert.match(save.message, /no authored palette/i,
    'a genuinely missing skin file still gets the authored-palette notice')
})

test('R4-F4b: the pack row names its missing skins and carries the advice', async () => {
  const { context } = await loadPlugin()
  const row = context.PackRow({
    pack: { name: 'Earth', slug: 'earth', memberCount: 3, members: ['a'], missing: ['b', 'c'] },
    busy: false, onExport() {}, onDelete() {}
  })
  const chip = collect(row).find(n => n.props && n.props.children === '2 missing' && typeof n.props.title === 'string')
  assert.ok(chip, 'the pack row offers the missing chip')
  assert.match(chip.props.title, /The pack record names skins whose files are gone: b, c/,
    'R4 wording and the member names must both survive on the chip')
  assert.match(chip.props.title, /Re-import it/, 'the ready-made advice must still be there')
})

test('R5-F6b: an export answer without a count never says undefined', async () => {
  const notifications = []
  const hook = stateHook({ 18: { real: { name: 'real', label: 'Real', source: 'owned', colors: { background: '#111111' } } } })
  const { context } = await loadPlugin({
    stubbed: { useState: hook.useState },
    host: { notify: n => notifications.push(n) }
  })
  register(context, path => path === 'export'
    ? Promise.resolve({ skins: [], filename: 'x.yaml', files: [{ yaml: 'a' }] })
    : Promise.resolve({ skins: [], overrides: {}, packs: [], categories: [] }))
  const button = byText(context.ThemePicker({}), 'Export all')
  assert.ok(button && button.props.disabled === false, 'the pane offers Export all')
  await button.props.onClick()
  await tick()
  const toast = notifications.find(n => /Exported/.test((n && n.message) || ''))
  assert.ok(toast, 'the export still raises its toast')
  assert.match(toast.message, /Exported 0/, 'a partial answer is counted as zero')
  assert.doesNotMatch(toast.message, /undefined/, 'no undefined may reach the toast')
})
