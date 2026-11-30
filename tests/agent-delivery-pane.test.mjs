// V2.3 P4b pane delivery: plugin.chroma.skins.changed (prefixed by
// hermes_cli/plugin_events.py:55-68, matched exactly by events.ts:31-47).
// These tests drive the shipped bundle through the shared VM harness.
import assert from 'node:assert/strict'
import test from 'node:test'

import { loadPlugin } from './helpers/load-plugin.mjs'

const tick = () => new Promise(resolve => setTimeout(resolve, 10))
const plain = value => JSON.parse(JSON.stringify(value))
const DELIVERY_EVENT = 'plugin.chroma.skins.changed'
const SKIN = {
  name: 'agent-skin', label: 'Agent Skin', source: 'agent', description: 'Agent authored skin',
  lightColors: { ui_accent: '#123456', background: '#ffffff' },
  darkColors: { ui_accent: '#654321', background: '#000000' }
}

function collect(node, acc = []) {
  if (node === null || node === undefined || typeof node !== 'object') return acc
  if (Array.isArray(node)) { for (const child of node) collect(child, acc); return acc }
  acc.push(node)
  if (node.props && node.props.children !== undefined) collect(node.props.children, acc)
  return acc
}
const find = (tree, predicate) => collect(tree).find(predicate) || null

/** Per-index state with real functional updates, as in ux-flows. */
function stateHook() {
  const state = []
  const calls = []
  let i = 0
  const useState = value => {
    const index = i++
    if (!Object.prototype.hasOwnProperty.call(state, index)) {
      state[index] = typeof value === 'function' ? value() : value
    }
    const set = next => {
      state[index] = typeof next === 'function' ? next(state[index]) : next
      calls.push({ index, value: state[index] })
    }
    return [state[index], set]
  }
  return { useState, state, calls, reset: () => { i = 0 } }
}

/** One harness per case with real rest, captured handlers and running effects. */
async function setup(options = {}) {
  const calls = []
  const events = new Map()
  const hook = stateHook()
  const name = SKIN.name
  const api = {
    themeName: 'nous', mode: 'dark', renderedMode: 'dark',
    availableThemes: [{ name, label: SKIN.label }],
    setTheme: picked => {
      calls.push('apply:' + picked)
      if (options.failApply) throw new Error('provider refused')
    },
    setMode() {}, previewTheme() {}, clearThemePreview() {}
  }
  const host = {
    onEvent(type, fn) {
      events.set(type, fn)
      return () => { if (events.get(type) === fn) events.delete(type) }
    },
    state: {
      profile: { get: () => options.profile || 'default' },
      viewport: { get: () => ({ width: 1200, height: 800, narrow: false }) }
    },
    notify() {}
  }
  const rest = async (path, optionsForCall) => {
    calls.push('rest:' + path)
    if (path === 'pending') {
      return { ok: true, profile: options.profile || 'default', pending: options.pending || null, corrupt: false }
    }
    if (path === 'pending/ack') {
      calls.push('ack:' + JSON.stringify(plain(optionsForCall.body)))
      return { ok: true, acked: true }
    }
    if (path === 'skins') return { skins: [SKIN] }
    if (path === 'skins/' + name + '/revert') {
      calls.push('revert:' + (optionsForCall && optionsForCall.method))
      if (options.revertError) throw options.revertError
      return { ok: true, name, restored: true }
    }
    if (path === 'overrides') return { overrides: {} }
    if (path === 'packs') return { packs: [] }
    if (path === 'categories') return { categories: [] }
    if (path === 'schema') return { ok: true, paletteKeys: ['background'], modes: ['light', 'dark'], caps: {} }
    return { ok: true }
  }
  const { context } = await loadPlugin({
    host,
    stubbed: {
      useEffect: fn => { const off = fn(); return typeof off === 'function' ? off : () => {} },
      useState: hook.useState,
      useTheme: () => api,
      ScrollArea: props => ({ type: 'div', props })
    }
  })
  context.plugin.register({
    rest, register() {}, storage: { get: async () => null, set: async () => {} },
    notify() {}, navigate() {}
  })
  const t = context.testHelpers
  const render = () => { hook.reset(); return t.ThemePicker({}) }
  const editor = extra => { hook.reset(); return t.EditorModal({
    scene: SKIN, overrides: {}, owned: true, mode: 'dark', busy: null,
    modes: ['light', 'dark'], caps: {}, announcement: '',
    onClose() {}, onSave() {}, onReset() {}, onDuplicate() {},
    agentAuthored: true, onReverted() {}, ...extra
  }) }
  return { t, context, calls, hook, events, api, render, editor }
}

const unseenNodes = tree => find(tree, node => node.props && typeof node.props.title === 'string'
  && node.props.title.indexOf('New from your agent:') === 0)
const applyButton = tree => find(tree, node => node.type === 'button' && node.props
  && node.props.title === 'Agent authored skin (dark variant)' && typeof node.props.onClick === 'function')
const revertButton = tree => find(tree, node => node.props && typeof node.props['aria-label'] === 'string'
  && node.props['aria-label'].indexOf('Revert ') === 0)
test('mount applies a pending skin through applyScene and acks AFTER it', async () => {
  const h = await setup({ pending: { name: SKIN.name, profile: 'default', pending: true } })
  h.render()
  await tick()
  const applyAt = h.calls.indexOf('apply:' + SKIN.name)
  const ackAt = h.calls.findIndex(call => call.indexOf('ack:') === 0)
  assert.ok(applyAt >= 0, 'the pending skin reached the ONE applier')
  assert.ok(ackAt > applyAt, 'apply-then-ack, never the reverse')
  assert.equal(h.calls[ackAt], 'ack:' + JSON.stringify({ profile: 'default', name: SKIN.name }),
    'the ack carries the route body, not just a name')
})
test('an apply that throws leaves the pending record unacked', async () => {
  const h = await setup({
    failApply: true,
    pending: { name: SKIN.name, profile: 'default', pending: true }
  })
  h.render()
  await tick()
  assert.ok(h.calls.includes('apply:' + SKIN.name), 'the applier was still tried')
  assert.equal(h.calls.some(call => call.indexOf('ack:') === 0), false, 'a refused apply is not acked')
})
test('the prefixed delivery event applies for the active profile and marks unseen; foreign is ignored', async () => {
  const h = await setup()
  h.render()
  await tick()
  assert.ok(h.events.has(DELIVERY_EVENT), 'subscribed to the PREFIXED wire type')
  h.calls.length = 0
  const foreign = h.events.get(DELIVERY_EVENT)
  await foreign({ payload: { name: SKIN.name, label: SKIN.label, profile: 'other', pending: true } })
  await tick()
  assert.equal(h.calls.includes('apply:' + SKIN.name), false, 'a foreign profile paints nothing')
  // Assert the MARK, not internal state: an index into the hook array goes
  // vacuous the day a hook is added above it, and an array identity compare
  // can never be true. The DOM is the observable the user actually gets.
  assert.equal(unseenNodes(h.render()), null, 'and marks nothing unseen')

  await foreign({ payload: { name: SKIN.name, label: SKIN.label, profile: 'default', pending: true } })
  await tick()
  assert.ok(h.calls.includes('apply:' + SKIN.name), 'the active profile applies the named skin')
  assert.ok(unseenNodes(h.render()), 'the delivery is still unseen until the user looks')
})
test('applying the delivered card clears the mark and posts the ack', async () => {
  const h = await setup()
  h.render()
  await tick()
  await h.events.get(DELIVERY_EVENT)({ payload: { name: SKIN.name, profile: 'default', pending: true } })
  await tick()
  h.calls.length = 0
  const tree = h.render()
  const card = applyButton(tree)
  assert.ok(card, 'the delivered skin has a card')
  await card.props.onClick()
  await tick()
  const ackAt = h.calls.findIndex(call => call.indexOf('ack:') === 0)
  assert.ok(ackAt >= 0, 'the user acknowledgement reaches the ack route')
  assert.equal(h.calls[ackAt], 'ack:' + JSON.stringify({ profile: 'default', name: SKIN.name }))
  assert.equal(unseenNodes(h.render()), null, 'no unseen mark survives the apply')
})
test('Revert posts to the skin URL and rebuilds the editor from the restored file', async () => {
  const reverted = []
  const h = await setup()
  const button = revertButton(h.editor({ onReverted: (name, result) => reverted.push({ name, result }) }))
  assert.ok(button, 'an agent-authored skin offers Revert')
  await button.props.onClick()
  await tick()
  assert.ok(h.calls.includes('revert:POST'), 'POST to /skins/{name}/revert')
  assert.ok(h.calls.includes('rest:skins/' + SKIN.name + '/revert'), 'the name is in the URL')
  assert.deepEqual(plain(reverted), [{ name: SKIN.name, result: { ok: true, name: SKIN.name, restored: true } }],
    'the pane is told to refresh the scene')
  const live = find(h.editor(), node => node.props && node.props['aria-live'] === 'polite')
  assert.match(live.props.children, /Reverted Agent Skin/, 'announced with the modal live region')
})
test('Revert is disabled with a reason on 404 no snapshot', async () => {
  const h = await setup({ revertError: { status: 404, message: 'no snapshot for agent-skin' } })
  await revertButton(h.editor()).props.onClick()
  await tick()
  const tree = h.editor()
  const disabled = revertButton(tree)
  assert.ok(disabled && disabled.props.disabled === true, 'a control that cannot work is disabled')
  assert.match(disabled.props.title, /No snapshot/, 'and says why in place')
  const live = find(tree, node => node.props && node.props['aria-live'] === 'polite')
  assert.match(live.props.children, /No snapshot/, 'and says why on the live region')
})
test('Revert is not offered for a skin the agent did not author', async () => {
  const h = await setup()
  assert.equal(revertButton(h.editor({ agentAuthored: false })), null, 'no door for another skin')
  assert.equal(h.calls.some(call => call.indexOf('revert:') === 0), false, 'and no route is possible')
})
