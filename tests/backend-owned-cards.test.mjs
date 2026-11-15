import assert from 'node:assert/strict'
import test from 'node:test'

import { loadPlugin, REACT_ELEMENT } from './helpers/load-plugin.mjs'
import { digestElement, walk } from './helpers/card-cases.mjs'

/**
 * Lane B — a skin the backend owns must always have a card.
 *
 * The grid used to be built from SKINS + IMPORTED_SKINS + `live` (only skins
 * that fired `skin.changed` during this session); `GET /skins` was read ONLY to
 * mark cards that already existed. A skin whose Desktop record did not survive
 * a reinstall therefore had no card at all: it could not be deleted, and its
 * name could not be reused. The backend listing is now the source of every
 * owned skin, so a row with no card is synthesized from the palettes the row
 * carries (`source: 'backend'`) and registered so it can be applied.
 *
 * The harness executes function components, so a component boundary leaves no
 * trace in the rendered tree. The grid's scene list is therefore read from the
 * pure builder the pane's memo calls, and the card itself is rendered to prove
 * the manage action is offered for the synthesized scene.
 */

const BACKEND_ROW = {
  name: 'dark-lcars-copy',
  label: 'Lcars copy',
  source: 'user',
  owned: true,
  unindexed: false,
  lightColors: { background: '#1b1f27', ui_accent: '#5aa9e6' },
  darkColors: { background: '#10131a', ui_accent: '#7fb6ea' },
  typography: {},
  category: '',
  cliCapable: true,
  missing: false,
  gateway: {}
}

/** A plugin instance whose backend answers GET /skins with `rows`. */
async function backendContext(rows = [BACKEND_ROW]) {
  const { context } = await loadPlugin({
    stubbed: { ScrollArea: (props) => ({ $$typeof: REACT_ELEMENT, type: 'div', props }) }
  })
  const registered = []
  context.plugin.register({
    rest: async (path) => (path === 'skins' ? { ok: true, skins: rows } : {}),
    register: (contribution) => { registered.push(contribution); return () => {} },
    storage: { get: () => null, set: () => {} }
  })
  return { context, registered }
}

test('a backend-only skin becomes a card with source: backend', async () => {
  const { context } = await backendContext()
  const owned = await context.listOwnedSkins()
  const { usable } = context.paneSkinList(owned, [])

  const card = usable.find(scene => scene.name === BACKEND_ROW.name)
  assert.ok(card, 'the backend row has a card in the pane skin list')
  assert.equal(card.source, 'backend', 'it is marked as backend-owned, not an import')
  assert.equal(card.label, 'Lcars copy', 'the label comes from the row')
  assert.equal(card.category, 'New', 'an empty row category falls back to New')
  assert.equal(card.modeSupport, 'dynamic', 'both palettes are present')
  assert.equal(card.lightColors.background, '#1b1f27')
  assert.equal(card.darkColors.background, '#10131a')
})

test('a backend card is registered as a Desktop theme so it can be applied', async () => {
  const { context, registered } = await backendContext()
  const owned = await context.listOwnedSkins()
  const { usable } = context.paneSkinList(owned, [])
  const card = usable.find(scene => scene.name === BACKEND_ROW.name)

  assert.equal(context.reRegisterSceneTheme(card), true, 'the synthesized scene is publishable')
  const contribution = registered[registered.length - 1]
  assert.equal(contribution.id, 'theme:' + BACKEND_ROW.name, 'the boot contribution id')
  assert.equal(contribution.data.name, BACKEND_ROW.name)
  assert.equal(contribution.data.colors.background, '#1b1f27', 'the published theme carries the row palette')
})

test('the backend card is owned, so the manage action is offered', async () => {
  const { context } = await backendContext()
  const owned = await context.listOwnedSkins()
  const { usable } = context.paneSkinList(owned, [])
  const card = usable.find(scene => scene.name === BACKEND_ROW.name)

  assert.equal(!!owned[card.name], true, 'the pane marks the synthesized card owned')

  const labels = []
  const tree = digestElement(context.testHelpers.ThemeCard({
    scene: card,
    mode: 'dark',
    active: null,
    applying: null,
    owned: !!owned[card.name],
    managing: null,
    onApply() {},
    onDelete() {},
    onRename() {},
    onExport() {},
    onPreview() {},
    onStopPreview() {},
    onEdit() {},
    onDuplicate() {},
    onToggleFavorite() {},
    favorited: false,
    previewing: false,
    previewUntil: 0,
    shape: 'square',
    localScope: false,
    categories: [],
    onSetCategory() {}
  }))
  walk(tree, el => { if (el.type === 'button' && typeof el['aria-label'] === 'string') labels.push(el['aria-label']) })

  assert.ok(labels.includes('Delete ' + card.label), 'the delete action is offered: ' + labels.join(', '))
})

test('a skin already in SKINS is not duplicated by a backend row', async () => {
  const { context } = await backendContext()
  const h = context.testHelpers
  const name = h.SKINS[0].name
  const owned = { [name]: { ...BACKEND_ROW, name, label: 'Dup' } }

  const { usable } = context.paneSkinList(owned, [])
  const matches = usable.filter(scene => scene.name === name)
  assert.equal(matches.length, 1, 'the catalogue card is not reported twice')
  assert.notEqual(matches[0].source, 'backend', 'the catalogue card keeps its own provenance')
})

test('a skin already seen live is not duplicated by a backend row', async () => {
  const { context } = await backendContext()
  const name = 'live-only-skin'
  const owned = { [name]: { ...BACKEND_ROW, name } }
  const live = [{
    name,
    source: 'live',
    lightColors: { background: '#202020' },
    darkColors: { background: '#000000' }
  }]

  const { usable } = context.paneSkinList(owned, live)
  const matches = usable.filter(scene => scene.name === name)
  assert.equal(matches.length, 1, 'the live card is not reported twice')
  assert.equal(matches[0].source, 'live', 'the live card wins over the backend row')
})

test('a backend row with only a dark palette reports modeSupport: dark', async () => {
  const { context } = await backendContext()
  const row = {
    name: 'dark-only-skin',
    label: 'Dark Only',
    source: 'user',
    owned: true,
    darkColors: { background: '#000000', ui_text: '#eeeeee' }
  }

  const { usable } = context.paneSkinList({ 'dark-only-skin': row }, [])
  const card = usable.find(scene => scene.name === 'dark-only-skin')
  assert.equal(card.modeSupport, 'dark', 'a row with no light palette is a dark-only skin')
})

test('a duplicate uses the name the backend returned', async () => {
  const { context } = await backendContext()
  assert.equal(
    context.duplicateResultName({ name: 'dark-lcars-copy-2' }, 'dark-lcars-copy'),
    'dark-lcars-copy-2',
    'the backend granted a free name and the pane must show it, not the name it asked for'
  )
  assert.equal(
    context.duplicateResultName({}, 'dark-lcars-copy'),
    'dark-lcars-copy',
    'a backend that answers without a name falls back to the request'
  )
  assert.equal(context.duplicateResultName(null, 'dark-lcars-copy'), 'dark-lcars-copy')
})

test('an unindexed delete asks the backend for the force it requires', async () => {
  // The backend refuses to trash a file it has no record of, because it cannot
  // tell Chroma's skin from one the user wrote. The pane passes force ONLY for a
  // row the backend itself called unindexed, so a hand-written skin is still safe.
  const calls = []
  const { context } = await loadPlugin()
  context.plugin.register({
    rest: async (path, options) => {
      calls.push([path, options && options.method])
      return { ok: true, deleted: true }
    },
    register: () => () => {}
  })

  await context.deleteOwnedSkin('orphan-skin', 'nous', true)
  await context.deleteOwnedSkin('owned-skin', '', false)

  assert.deepEqual(calls[0], ['skins/orphan-skin?active=nous&force=true', 'DELETE'],
    'an unindexed card carries force=true')
  assert.deepEqual(calls[1], ['skins/owned-skin', 'DELETE'],
    'an owned card asks for no force: the plain route is the safe one')
})
