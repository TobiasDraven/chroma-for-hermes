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
