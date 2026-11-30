/**
 * chroma — browse and apply Hermes skins from a full-page picker.
 *
 * Self-contained: all scene color data is embedded (no Python backend, no REST),
 * so it works identically on any machine running Hermes Desktop. Applying a
 * scene paints Desktop's root tokens immediately AND hands the switch to
 * Desktop's own ThemeProvider (useTheme().setTheme/setMode), so the provider's
 * React state agrees and the next render keeps the theme instead of reverting to
 * its stale state. The scene and mode are saved for the next boot — no
 * navigation or renderer reload. The
 * selected concrete light/dark variant is also queued through gateway
 * `config.set`, which broadcasts it to every connected Desktop and CLI.
 *
 * It also registers every scene via THEMES_AREA, so the same scenes show up
 * in Settings → Appearance and can be switched there (works even offline).
 *
 * Live discovery: when a skin is applied from elsewhere (CLI /skin, another
 * surface) the `skin.changed` event carries its full palette, so a skin NOT in
 * the embedded catalog (e.g. one you just installed) appears in the picker
 * immediately. To also have it in the browsable catalog before applying, run
 * the regeneration script (see scripts/regenerate.py) and re-copy plugin.js.
 *
 * Plain ESM loaded uncompiled: UI is jsx() calls, NOT JSX syntax; only
 * @hermes/plugin-sdk, react, react/jsx-runtime resolve.
 */

import {
  Badge,
  Button,
  cn,
  EmptyState,
  haptic,
  host,
  Input,
  PALETTE_AREA,
  requestTheme,
  ROUTES_AREA,
  ScrollArea,
  SearchField,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SegmentedControl,
  SIDEBAR_NAV_AREA,
  STATUSBAR_AREAS,
  THEMES_AREA,
  useTheme,
  useValue
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { Component, cloneElement, useCallback, useEffect, useMemo, useRef, useState } from 'react'

let _rest = null
// The host's own registration function, kept so a scene created or edited
// mid-session can publish its theme WITHOUT a reload. The loader hands register()
// one bound function; re-registering the same id replaces the contribution, so a
// saved font change is visible to the provider's live theme list immediately.
let _pluginRegister = null
// Every theme name this session has published through ctx.register. The host
// registry is synchronous, but the `availableThemes` array a component captured
// at render is a SNAPSHOT: a theme imported one line ago is missing from it. A
// name in this set is registered, whatever that stale array says.
const _publishedThemeNames = new Set()

// Replaced with the real version at build time (scripts/regenerate.py).
const BUILD_STAMP = '2.11.2'

// The Python half is optional: the Desktop half applies and previews themes
// with no backend at all. When it is absent every backend call throws this exact
// message, and the UI recognises it so it can say "this Desktop only" instead of
// reporting a gateway skin that was never minted.
const BACKEND_MISSING_MESSAGE = 'plugin backend not ready'

const ID = 'chroma'

const IMPORTED_SKINS = []
const PAGE_PATH = '/chroma'
// Desktop reads this cache before plugins register, so a selected contributed
// theme remains resolvable during the next app startup.
// The app's own user-theme store. Read ONCE to seed our store for existing
// installations; never written. Core's store belongs to ThemeProvider.
const LEGACY_APP_THEMES_KEY = 'hermes-desktop-user-themes-v1'
// Chroma's own imported-theme store. Namespaced to us, so a Desktop update can
// never trample it and we never trample Desktop's.
const CHROMA_THEMES_KEY = 'chroma-imported-themes-v1'
// One-shot: the legacy seed ran. Without it, deleting the last import re-seeds it.
const CHROMA_SEEDED_KEY = 'chroma-imported-seeded-v1'
// Boot mirror of the backend override store. The host calls register()
// SYNCHRONOUSLY and restores its disposer tracker before any await resolves,
// so register() must not await a network read: a contribution registered after
// an await loses its disposer and can never be withdrawn. Every successful
// override write updates this mirror, so the next boot resolves the same
// palettes with no network at all. The backend remains the source of truth for
// the editor; this key exists only to make boot synchronous.
const OVERRIDES_MIRROR_KEY = 'chroma-overrides-v1'
const SKIN_KEY = 'hermes-desktop-theme-v2'
const MODE_KEY = 'hermes-desktop-mode-v1'
const PROFILE_SKINS_KEY = 'hermes-desktop-profile-themes-v1'
const PROFILE_MODES_KEY = 'hermes-desktop-profile-modes-v1'
// Plugin-owned and per profile, like the `chroma-*` keys below. The
// `hermes-desktop-*` keys above are the app's own, mirrored so a contributed
// theme stays resolvable at next startup; these are ours and the app never
// reads them.
const APPLY_SCOPE_KEY = 'chroma-apply-scope-v1'
// Also plugin-owned. The card shape is a view preference, not a per-profile
// selection, so it is not namespaced by profile the way the apply scope is:
// two profiles on one machine describe the same window.
const CARD_SHAPE_KEY = 'chroma-card-shape-v1'
const CARD_SIZE_KEY = 'chroma-card-size-v1'
const CARD_SHAPES = ['square', 'rectangle', 'circle']
const CARD_SIZES = ['sm', 'md', 'lg']
// Which lens the gallery groups by: the scene grouping that shipped first, or
// the broad style categories. Plugin-owned and per profile, like the rest.
const GROUP_MODE_KEY = 'chroma-group-mode-v1'
const GROUP_MODES = ['scene', 'theme', 'pack']
/** The twelve style categories, in display order. A scene lands in exactly one:
 *  see sceneCategory() for the rule that decides which.
 *
 *  Ordered deliberately: the measured CHARACTER buckets first (Minimal, Pastels,
 *  Vibrant, Muted, Earth - each a statement about lightness and saturation, not
 *  hue), then the one named family a colour cannot derive (Retro & Terminal),
 *  then the hue families a person actually names, green through violet. The
 *  shelf order in the UI follows this array.
 *
 *  None of these is a mode shelf. Light and Dark used to sit here for the
 *  mode-locked skins; every scene now ships both modes, so a mode shelf would
 *  render empty and a category that always renders nothing is a lie in the UI.
 *  The classifier still returns 'light'/'dark' for a single-mode scene, as a
 *  fallback for an import that arrives locked. */
const THEME_CATEGORIES = [
  { id: 'persimmon', title: 'Persimmon' },
  { id: 'apricot', title: 'Apricot' },
  { id: 'amber', title: 'Amber' },
  { id: 'gold', title: 'Gold' },
  { id: 'lemon', title: 'Lemon' },
  { id: 'fern', title: 'Fern' },
  { id: 'teal', title: 'Teal' },
  { id: 'cobalt', title: 'Cobalt' },
  { id: 'indigo', title: 'Indigo' },
  { id: 'violet', title: 'Violet' },
  { id: 'rose', title: 'Rose' },
  { id: 'neutral', title: 'Neutral' },
]
const MEASURED_CATEGORY_IDS = new Set(THEME_CATEGORIES.map(c => c.id))
// Names the HOST owns. Registering one is dropped by the app (themes/
// user-themes.ts filters BUILTIN_THEMES) while the app still LISTS its built-in
// under that name, so a contribution that looked registered would paint the
// built-in. RETIRED_SKINS are listed but rejected by normalizeSkin, which
// coerces to the default AND persists it. Both lists: themes/presets.ts:444-457
// and :468. Keep them in step with the host.
const CORE_DESKTOP_THEMES = new Set([
  // BUILTIN_THEMES
  'nous', 'github', 'catppuccin', 'everforest', 'solarized', 'nous-alt',
  'classic', 'midnight', 'ember', 'mono', 'slate', 'cyberpunk',
  // RETIRED_SKINS
  'nous-light', 'default', 'gold'
])
const EMOJI_FALLBACK = '"Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji", emoji'
const DEFAULT_FONT_SANS = '"Segoe WPC", "Segoe UI", -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", system-ui, sans-serif, ' + EMOJI_FALLBACK
const DEFAULT_FONT_MONO = 'Menlo, Monaco, "SF Mono", "Courier Prime", monospace, ' + EMOJI_FALLBACK
const SCENE_TYPOGRAPHY = {
  nous: { fontMono: `"Courier Prime", ${DEFAULT_FONT_MONO}` },
  midnight: { fontMono: `"JetBrains Mono", ${DEFAULT_FONT_MONO}` },
  ember: { fontMono: `"IBM Plex Mono", ${DEFAULT_FONT_MONO}` },
  cyberpunk: {
    fontSans: `"Courier New", Courier, monospace, ${EMOJI_FALLBACK}`,
    fontMono: `"Courier New", Courier, monospace, ${EMOJI_FALLBACK}`
  }
}
let gatewaySyncQueue = Promise.resolve()
let applyGeneration = 0
const latestAppearanceByProfile = new Map()

// Desktop's own ThemeProvider API, captured from a mounted host component.
// The plugin paints root tokens for an instant switch, but Desktop re-applies
// its React state on the next render — so a manual-only paint reverts on any
// navigation, click, or profile switch. Holding setTheme/setMode lets the
// plugin hand the switch to the provider so state, persistence, and the paint
// all agree. Null until a component mounts (e.g. under the test harness).
let desktopThemeApi = null
// How many mounted consumers (the picker page and the statusbar chip) are
// sharing that one slot. A single consumer's unmount must NOT clear a slot
// another mounted consumer still needs, so the slot is released only when the
// count returns to zero.
let desktopThemeApiConsumers = 0

// ---------------------------------------------------------------------------
// Embedded skin catalog — generated from ~/.hermes/skins/*.yaml + backend
// built-ins (see scripts/regenerate.py at the bottom of this folder).
// ---------------------------------------------------------------------------

const SKINS = [{"category":"indigo","colors":{"background":"#fdfdfa","banner_accent":"#3858b0","banner_border":"#909090","banner_dim":"#757575","banner_text":"#1a1a1a","banner_title":"#1a1a1a","completion_menu_bg":"#fdfdfa","input_rule":"#3858b0","prompt":"#1a1a1a","response_border":"#909090","session_border":"#b0b0b0","shell_dollar":"#3858b0","status_bar_bg":"#f0f0e8","status_bar_text":"#606060","ui_accent":"#3858b0","ui_border":"#909090","ui_error":"#b03838","ui_ok":"#388040","ui_text":"#1a1a1a","ui_tool":"#3858b0","ui_warn":"#b08020"},"darkColors":{"background":"#101009","banner_accent":"#7CA1FA","banner_border":"#36362E","banner_dim":"#A19E96","banner_text":"#EEEBE2","banner_title":"#EEEBE2","completion_menu_bg":"#242417","completion_menu_current_bg":"#2C2B1B","completion_menu_meta_bg":"#242417","input_rule":"#7CA1FA","prompt":"#EEEBE2","response_border":"#7CA1FA","session_border":"#36362E","session_label":"#8DAFFE","shell_dollar":"#8DAFFE","status_bar_bg":"#1D1C11","status_bar_critical":"#F0726D","status_bar_good":"#70B975","status_bar_text":"#EEEBE2","status_bar_warn":"#DAA84F","ui_accent":"#7CA1FA","ui_border":"#36362E","ui_error":"#F0726D","ui_ok":"#70B975","ui_text":"#EEEBE2","ui_tool":"#8DAFFE","ui_warn":"#DAA84F"},"darkName":null,"derivedDark":true,"description":"Pure white stone — almost-white canvas with charcoal text and a single cobalt thread","energy":"balanced","gatewayDarkName":"theme-picker-alabaster-dark","gatewayLightName":"theme-picker-alabaster-light","label":"Alabaster","lightColors":{"background":"#fdfdfa","banner_accent":"#3858b0","banner_border":"#909090","banner_dim":"#757575","banner_text":"#1a1a1a","banner_title":"#1a1a1a","completion_menu_bg":"#fdfdfa","input_rule":"#3858b0","prompt":"#1a1a1a","response_border":"#909090","session_border":"#b0b0b0","shell_dollar":"#3858b0","status_bar_bg":"#f0f0e8","status_bar_text":"#606060","ui_accent":"#3858b0","ui_border":"#909090","ui_error":"#b03838","ui_ok":"#388040","ui_text":"#1a1a1a","ui_tool":"#3858b0","ui_warn":"#b08020"},"lightName":"alabaster","modeSupport":"dynamic","name":"alabaster","pack":"earth","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Inter\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"amber","colors":{"background":"#F9F6F2","banner_accent":"#835A0F","banner_border":"#D7D0C7","banner_dim":"#67635C","banner_text":"#27241E","banner_title":"#27241E","completion_menu_bg":"#E9E2D9","completion_menu_current_bg":"#E5DBCE","completion_menu_meta_bg":"#E9E2D9","input_rule":"#835A0F","prompt":"#27241E","response_border":"#835A0F","session_border":"#D7D0C7","session_label":"#694E03","shell_dollar":"#694E03","status_bar_bg":"#F2ECE4","status_bar_critical":"#A62B0C","status_bar_good":"#6A5F0A","status_bar_text":"#27241E","status_bar_warn":"#836311","ui_accent":"#835A0F","ui_border":"#D7D0C7","ui_error":"#A62B0C","ui_ok":"#6A5F0A","ui_text":"#27241E","ui_tool":"#694E03","ui_warn":"#836311"},"darkColors":{"background":"#0c0804","banner_accent":"#c89030","banner_border":"#b08020","banner_dim":"#8e7446","banner_text":"#e0c088","banner_title":"#e0b040","completion_menu_bg":"#0c0804","input_rule":"#b08020","prompt":"#e0c088","response_border":"#e0b040","session_border":"#604818","shell_dollar":"#e0b040","status_bar_bg":"#060402","status_bar_text":"#a08048","ui_accent":"#c89030","ui_border":"#b08020","ui_error":"#e05030","ui_ok":"#c0b040","ui_text":"#e0c088","ui_tool":"#e0b040","ui_warn":"#e0b040"},"darkName":"amber-terminal","derivedLight":true,"description":"Classic CRT phosphor — warm amber text on a deep burnt-black tube with scanline vibes","energy":"balanced","gatewayDarkName":"theme-picker-amber-terminal-dark","gatewayLightName":"theme-picker-amber-terminal-light","label":"Amber Terminal","lightColors":{"background":"#F9F6F2","banner_accent":"#835A0F","banner_border":"#D7D0C7","banner_dim":"#67635C","banner_text":"#27241E","banner_title":"#27241E","completion_menu_bg":"#E9E2D9","completion_menu_current_bg":"#E5DBCE","completion_menu_meta_bg":"#E9E2D9","input_rule":"#835A0F","prompt":"#27241E","response_border":"#835A0F","session_border":"#D7D0C7","session_label":"#694E03","shell_dollar":"#694E03","status_bar_bg":"#F2ECE4","status_bar_critical":"#A62B0C","status_bar_good":"#6A5F0A","status_bar_text":"#27241E","status_bar_warn":"#836311","ui_accent":"#835A0F","ui_border":"#D7D0C7","ui_error":"#A62B0C","ui_ok":"#6A5F0A","ui_text":"#27241E","ui_tool":"#694E03","ui_warn":"#836311"},"lightName":null,"modeSupport":"dynamic","name":"amber-terminal","pack":"retro","source":"user","typography":{"fontMono":"\"Courier Prime\", \"Courier New\", Courier, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"gold","colors":{"background":"#F7F6FA","banner_accent":"#796009","banner_border":"#D2CFD9","banner_dim":"#646269","banner_text":"#242329","banner_title":"#242329","completion_menu_bg":"#E4E1EB","completion_menu_current_bg":"#DEDAE8","completion_menu_meta_bg":"#E4E1EB","input_rule":"#796009","prompt":"#242329","response_border":"#796009","session_border":"#D2CFD9","session_label":"#0B5786","shell_dollar":"#0B5786","status_bar_bg":"#EEEBF4","status_bar_critical":"#9E3144","status_bar_good":"#067040","status_bar_text":"#242329","status_bar_warn":"#806502","ui_accent":"#796009","ui_border":"#D2CFD9","ui_error":"#9E3144","ui_ok":"#067040","ui_text":"#242329","ui_tool":"#0B5786","ui_warn":"#806502"},"darkColors":{"background":"#161022","banner_accent":"#c0a040","banner_border":"#7a58a8","banner_dim":"#8674aa","banner_text":"#c8c0e0","banner_title":"#70b8f0","completion_menu_bg":"#161022","input_rule":"#c0a040","prompt":"#c8c0e0","response_border":"#70b8f0","session_border":"#3a2858","shell_dollar":"#70b8f0","status_bar_bg":"#0c0816","status_bar_text":"#8878a0","ui_accent":"#c0a040","ui_border":"#7a58a8","ui_error":"#c05060","ui_ok":"#50c080","ui_text":"#c8c0e0","ui_tool":"#70b8f0","ui_warn":"#c0a040"},"darkName":"arcane-tome","derivedLight":true,"description":"Wizard's spellbook — deep violet leather, glowing arcane blue, and aged gold foil","energy":"balanced","gatewayDarkName":"theme-picker-arcane-tome-dark","gatewayLightName":"theme-picker-arcane-tome-light","label":"Arcane Tome","lightColors":{"background":"#F7F6FA","banner_accent":"#796009","banner_border":"#D2CFD9","banner_dim":"#646269","banner_text":"#242329","banner_title":"#242329","completion_menu_bg":"#E4E1EB","completion_menu_current_bg":"#DEDAE8","completion_menu_meta_bg":"#E4E1EB","input_rule":"#796009","prompt":"#242329","response_border":"#796009","session_border":"#D2CFD9","session_label":"#0B5786","shell_dollar":"#0B5786","status_bar_bg":"#EEEBF4","status_bar_critical":"#9E3144","status_bar_good":"#067040","status_bar_text":"#242329","status_bar_warn":"#806502","ui_accent":"#796009","ui_border":"#D2CFD9","ui_error":"#9E3144","ui_ok":"#067040","ui_text":"#242329","ui_tool":"#0B5786","ui_warn":"#806502"},"lightName":null,"modeSupport":"dynamic","name":"arcane-tome","pack":"retro","source":"user","typography":{"fontMono":"\"Courier Prime\", \"Courier New\", Courier, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"cobalt","colors":{"background":"#F3F7FA","banner_accent":"#3664A0","banner_border":"#C9D3D9","banner_dim":"#5C6567","banner_text":"#1E2628","banner_title":"#1E2628","completion_menu_bg":"#DAE5EB","completion_menu_current_bg":"#D0DFE8","completion_menu_meta_bg":"#DAE5EB","input_rule":"#3664A0","prompt":"#1E2628","response_border":"#3664A0","session_border":"#C9D3D9","session_label":"#056248","shell_dollar":"#056248","status_bar_bg":"#E6EEF4","status_bar_critical":"#A4273F","status_bar_good":"#0A6F46","status_bar_text":"#1E2628","status_bar_warn":"#836311","ui_accent":"#3664A0","ui_border":"#C9D3D9","ui_error":"#A4273F","ui_ok":"#0A6F46","ui_text":"#1E2628","ui_tool":"#056248","ui_warn":"#836311"},"darkColors":{"background":"#0a1820","banner_accent":"#6090d0","banner_border":"#40b090","banner_dim":"#61839d","banner_text":"#c8e8f0","banner_title":"#80e8c0","completion_menu_bg":"#0a1820","input_rule":"#6090d0","prompt":"#c8e8f0","response_border":"#80e8c0","session_border":"#284860","shell_dollar":"#80e8c0","status_bar_bg":"#061014","status_bar_text":"#88b8c8","ui_accent":"#6090d0","ui_border":"#40b090","ui_error":"#e06070","ui_ok":"#60e0a0","ui_text":"#c8e8f0","ui_tool":"#80e8c0","ui_warn":"#e0b040"},"darkName":"aurora-boreal","derivedLight":true,"description":"Northern lights over frozen tundra — emerald, violet, and ice blue shimmer on darkest teal","energy":"balanced","gatewayDarkName":"theme-picker-aurora-boreal-dark","gatewayLightName":"theme-picker-aurora-boreal-light","label":"Aurora Boreal","lightColors":{"background":"#F3F7FA","banner_accent":"#3664A0","banner_border":"#C9D3D9","banner_dim":"#5C6567","banner_text":"#1E2628","banner_title":"#1E2628","completion_menu_bg":"#DAE5EB","completion_menu_current_bg":"#D0DFE8","completion_menu_meta_bg":"#DAE5EB","input_rule":"#3664A0","prompt":"#1E2628","response_border":"#3664A0","session_border":"#C9D3D9","session_label":"#056248","shell_dollar":"#056248","status_bar_bg":"#E6EEF4","status_bar_critical":"#A4273F","status_bar_good":"#0A6F46","status_bar_text":"#1E2628","status_bar_warn":"#836311","ui_accent":"#3664A0","ui_border":"#C9D3D9","ui_error":"#A4273F","ui_ok":"#0A6F46","ui_text":"#1E2628","ui_tool":"#056248","ui_warn":"#836311"},"lightName":null,"modeSupport":"dynamic","name":"aurora-boreal","pack":"noir","source":"user","typography":{"fontMono":"\"Source Code Pro\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"cobalt","colors":{"background":"#F5F7FB","banner_accent":"#486684","banner_border":"#CCD1DA","banner_dim":"#5E646A","banner_text":"#20252A","banner_title":"#20252A","completion_menu_bg":"#DEE3ED","completion_menu_current_bg":"#D6DDEA","completion_menu_meta_bg":"#DEE3ED","input_rule":"#486684","prompt":"#20252A","response_border":"#486684","session_border":"#CCD1DA","session_label":"#395571","shell_dollar":"#395571","status_bar_bg":"#E9EDF5","status_bar_critical":"#844A4C","status_bar_good":"#356B47","status_bar_text":"#20252A","status_bar_warn":"#7E6708","ui_accent":"#486684","ui_border":"#CCD1DA","ui_error":"#844A4C","ui_ok":"#356B47","ui_text":"#20252A","ui_tool":"#395571","ui_warn":"#7E6708"},"darkColors":{"background":"#181c24","banner_accent":"#80a0c0","banner_border":"#6888a8","banner_dim":"#748597","banner_text":"#d0dce8","banner_title":"#a0c0e0","completion_menu_bg":"#181c24","input_rule":"#80a0c0","prompt":"#d0dce8","response_border":"#a0c0e0","session_border":"#384858","shell_dollar":"#a0c0e0","status_bar_bg":"#0e1218","status_bar_text":"#8898a8","ui_accent":"#80a0c0","ui_border":"#6888a8","ui_error":"#c88888","ui_ok":"#88c098","ui_text":"#d0dce8","ui_tool":"#a0c0e0","ui_warn":"#c8b060"},"darkName":"baby-blue","derivedLight":true,"description":"Calm nursery tones — powder blue, soft cream, and gentle coral on muted navy, soothing","energy":"quiet","gatewayDarkName":"theme-picker-baby-blue-dark","gatewayLightName":"theme-picker-baby-blue-light","label":"Baby Blue","lightColors":{"background":"#F5F7FB","banner_accent":"#486684","banner_border":"#CCD1DA","banner_dim":"#5E646A","banner_text":"#20252A","banner_title":"#20252A","completion_menu_bg":"#DEE3ED","completion_menu_current_bg":"#D6DDEA","completion_menu_meta_bg":"#DEE3ED","input_rule":"#486684","prompt":"#20252A","response_border":"#486684","session_border":"#CCD1DA","session_label":"#395571","shell_dollar":"#395571","status_bar_bg":"#E9EDF5","status_bar_critical":"#844A4C","status_bar_good":"#356B47","status_bar_text":"#20252A","status_bar_warn":"#7E6708","ui_accent":"#486684","ui_border":"#CCD1DA","ui_error":"#844A4C","ui_ok":"#356B47","ui_text":"#20252A","ui_tool":"#395571","ui_warn":"#7E6708"},"lightName":null,"modeSupport":"dynamic","name":"baby-blue","pack":"zen","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Inter\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"lemon","colors":{"background":"#F8F7F2","banner_accent":"#74620E","banner_border":"#D4D1C7","banner_dim":"#66635C","banner_text":"#26241D","banner_title":"#26241D","completion_menu_bg":"#E6E3D9","completion_menu_current_bg":"#E1DCCE","completion_menu_meta_bg":"#E6E3D9","input_rule":"#74620E","prompt":"#26241D","response_border":"#74620E","session_border":"#D4D1C7","session_label":"#075787","shell_dollar":"#075787","status_bar_bg":"#F0EDE4","status_bar_critical":"#AF1016","status_bar_good":"#0B7037","status_bar_text":"#26241D","status_bar_warn":"#7B680B","ui_accent":"#74620E","ui_border":"#D4D1C7","ui_error":"#AF1016","ui_ok":"#0B7037","ui_text":"#26241D","ui_tool":"#075787","ui_warn":"#7B680B"},"darkColors":{"background":"#101010","banner_accent":"#ffd700","banner_border":"#ffd700","banner_dim":"#7c7c7c","banner_text":"#f0f0f0","banner_title":"#ffffff","completion_menu_bg":"#101010","input_rule":"#ffd700","prompt":"#f0f0f0","response_border":"#ffffff","session_border":"#606060","shell_dollar":"#40b0ff","status_bar_bg":"#080808","status_bar_text":"#b0b0b0","ui_accent":"#ffd700","ui_border":"#ffd700","ui_error":"#ff3030","ui_ok":"#00e070","ui_text":"#f0f0f0","ui_tool":"#40b0ff","ui_warn":"#ffd700"},"darkName":"black-canary","derivedLight":true,"description":"Aviation cockpit — bright yellow on matte black with crisp white signals, zero ambiguity","energy":"vivid","gatewayDarkName":"theme-picker-black-canary-dark","gatewayLightName":"theme-picker-black-canary-light","label":"Black Canary","lightColors":{"background":"#F8F7F2","banner_accent":"#74620E","banner_border":"#D4D1C7","banner_dim":"#66635C","banner_text":"#26241D","banner_title":"#26241D","completion_menu_bg":"#E6E3D9","completion_menu_current_bg":"#E1DCCE","completion_menu_meta_bg":"#E6E3D9","input_rule":"#74620E","prompt":"#26241D","response_border":"#74620E","session_border":"#D4D1C7","session_label":"#075787","shell_dollar":"#075787","status_bar_bg":"#F0EDE4","status_bar_critical":"#AF1016","status_bar_good":"#0B7037","status_bar_text":"#26241D","status_bar_warn":"#7B680B","ui_accent":"#74620E","ui_border":"#D4D1C7","ui_error":"#AF1016","ui_ok":"#0B7037","ui_text":"#26241D","ui_tool":"#075787","ui_warn":"#7B680B"},"lightName":null,"modeSupport":"dynamic","name":"black-canary","pack":"noir","source":"user","typography":{"fontMono":"\"Source Code Pro\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"indigo","colors":{"background":"#d8e4f0","banner_accent":"#2858a0","banner_border":"#3a6090","banner_dim":"#506784","banner_text":"#102848","banner_title":"#102848","completion_menu_bg":"#d8e4f0","input_rule":"#2858a0","prompt":"#102848","response_border":"#3a6090","session_border":"#8098b8","shell_dollar":"#2858a0","status_bar_bg":"#c8d8e8","status_bar_text":"#405870","ui_accent":"#2858a0","ui_border":"#3a6090","ui_error":"#902820","ui_ok":"#307050","ui_text":"#102848","ui_tool":"#2858a0","ui_warn":"#906020"},"darkColors":{"background":"#0B1015","banner_accent":"#72A5F4","banner_border":"#30363C","banner_dim":"#9A9FA6","banner_text":"#E6ECF3","banner_title":"#E6ECF3","completion_menu_bg":"#1A242D","completion_menu_current_bg":"#1F2B37","completion_menu_meta_bg":"#1A242D","input_rule":"#72A5F4","prompt":"#E6ECF3","response_border":"#72A5F4","session_border":"#30363C","session_label":"#81B2FD","shell_dollar":"#81B2FD","status_bar_bg":"#141D25","status_bar_critical":"#E9796B","status_bar_good":"#75B592","status_bar_text":"#E6ECF3","status_bar_warn":"#DAA669","ui_accent":"#72A5F4","ui_border":"#30363C","ui_error":"#E9796B","ui_ok":"#75B592","ui_text":"#E6ECF3","ui_tool":"#81B2FD","ui_warn":"#DAA669"},"darkName":null,"derivedDark":true,"description":"Architectural cyanotype — white lines on Prussian blue, crisp and technical","energy":"balanced","gatewayDarkName":"theme-picker-blueprint-dark","gatewayLightName":"theme-picker-blueprint-light","label":"Blueprint","lightColors":{"background":"#d8e4f0","banner_accent":"#2858a0","banner_border":"#3a6090","banner_dim":"#506784","banner_text":"#102848","banner_title":"#102848","completion_menu_bg":"#d8e4f0","input_rule":"#2858a0","prompt":"#102848","response_border":"#3a6090","session_border":"#8098b8","shell_dollar":"#2858a0","status_bar_bg":"#c8d8e8","status_bar_text":"#405870","ui_accent":"#2858a0","ui_border":"#3a6090","ui_error":"#902820","ui_ok":"#307050","ui_text":"#102848","ui_tool":"#2858a0","ui_warn":"#906020"},"lightName":"blueprint","modeSupport":"dynamic","name":"blueprint","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"neutral","colors":{"background":"#F8F7F2","banner_accent":"#376C79","banner_border":"#D4D1C7","banner_dim":"#66635C","banner_text":"#26241D","banner_title":"#26241D","completion_menu_bg":"#E6E3D9","completion_menu_current_bg":"#E1DCCE","completion_menu_meta_bg":"#E6E3D9","input_rule":"#376C79","prompt":"#26241D","response_border":"#376C79","session_border":"#D4D1C7","session_label":"#2F5A64","shell_dollar":"#2F5A64","status_bar_bg":"#F0EDE4","status_bar_critical":"#7C5051","status_bar_good":"#43684D","status_bar_text":"#26241D","status_bar_warn":"#756840","ui_accent":"#376C79","ui_border":"#D4D1C7","ui_error":"#7C5051","ui_ok":"#43684D","ui_text":"#26241D","ui_tool":"#2F5A64","ui_warn":"#756840"},"darkColors":{"background":"#1a1a1a","banner_accent":"#608088","banner_border":"#444a50","banner_dim":"#828282","banner_text":"#d8d8d8","banner_title":"#c8d0d8","completion_menu_bg":"#1a1a1a","input_rule":"#608088","prompt":"#d8d8d8","response_border":"#c8d0d8","session_border":"#383838","shell_dollar":"#608088","status_bar_bg":"#101010","status_bar_text":"#909090","ui_accent":"#608088","ui_border":"#444a50","ui_error":"#987878","ui_ok":"#789880","ui_text":"#d8d8d8","ui_tool":"#608088","ui_warn":"#989078"},"darkName":"bone-white","derivedLight":true,"description":"Pure minimalism — off-white text on soft black, with one muted teal accent","energy":"quiet","gatewayDarkName":"theme-picker-bone-white-dark","gatewayLightName":"theme-picker-bone-white-light","label":"Bone White","lightColors":{"background":"#F8F7F2","banner_accent":"#376C79","banner_border":"#D4D1C7","banner_dim":"#66635C","banner_text":"#26241D","banner_title":"#26241D","completion_menu_bg":"#E6E3D9","completion_menu_current_bg":"#E1DCCE","completion_menu_meta_bg":"#E6E3D9","input_rule":"#376C79","prompt":"#26241D","response_border":"#376C79","session_border":"#D4D1C7","session_label":"#2F5A64","shell_dollar":"#2F5A64","status_bar_bg":"#F0EDE4","status_bar_critical":"#7C5051","status_bar_good":"#43684D","status_bar_text":"#26241D","status_bar_warn":"#756840","ui_accent":"#376C79","ui_border":"#D4D1C7","ui_error":"#7C5051","ui_ok":"#43684D","ui_text":"#26241D","ui_tool":"#2F5A64","ui_warn":"#756840"},"lightName":null,"modeSupport":"dynamic","name":"bone-white","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"persimmon","colors":{"background":"#F8F7F2","banner_accent":"#AA3602","banner_border":"#D4D1C7","banner_dim":"#66635C","banner_text":"#26241D","banner_title":"#26241D","completion_menu_bg":"#E6E3D9","completion_menu_current_bg":"#E1DCCE","completion_menu_meta_bg":"#E6E3D9","input_rule":"#AA3602","prompt":"#26241D","response_border":"#AA3602","session_border":"#D4D1C7","session_label":"#8F2C00","shell_dollar":"#8F2C00","status_bar_bg":"#F0EDE4","status_bar_critical":"#AF1309","status_bar_good":"#2E6E30","status_bar_text":"#26241D","status_bar_warn":"#9D5206","ui_accent":"#AA3602","ui_border":"#D4D1C7","ui_error":"#AF1309","ui_ok":"#2E6E30","ui_text":"#26241D","ui_tool":"#8F2C00","ui_warn":"#9D5206"},"darkColors":{"background":"#202020","banner_accent":"#ff5500","banner_border":"#505050","banner_dim":"#878787","banner_text":"#c0c0c0","banner_title":"#a0a0a0","completion_menu_bg":"#202020","input_rule":"#ff5500","prompt":"#c0c0c0","response_border":"#505050","session_border":"#383838","shell_dollar":"#ff5500","status_bar_bg":"#141414","status_bar_text":"#787878","ui_accent":"#ff5500","ui_border":"#505050","ui_error":"#e04030","ui_ok":"#60a060","ui_text":"#c0c0c0","ui_tool":"#ff5500","ui_warn":"#ff8800"},"darkName":"brutalist-concrete","derivedLight":true,"description":"Raw architectural concrete — unflinching gray on gray with one fluorescent orange signal","energy":"vivid","gatewayDarkName":"theme-picker-brutalist-concrete-dark","gatewayLightName":"theme-picker-brutalist-concrete-light","label":"Brutalist Concrete","lightColors":{"background":"#F8F7F2","banner_accent":"#AA3602","banner_border":"#D4D1C7","banner_dim":"#66635C","banner_text":"#26241D","banner_title":"#26241D","completion_menu_bg":"#E6E3D9","completion_menu_current_bg":"#E1DCCE","completion_menu_meta_bg":"#E6E3D9","input_rule":"#AA3602","prompt":"#26241D","response_border":"#AA3602","session_border":"#D4D1C7","session_label":"#8F2C00","shell_dollar":"#8F2C00","status_bar_bg":"#F0EDE4","status_bar_critical":"#AF1309","status_bar_good":"#2E6E30","status_bar_text":"#26241D","status_bar_warn":"#9D5206","ui_accent":"#AA3602","ui_border":"#D4D1C7","ui_error":"#AF1309","ui_ok":"#2E6E30","ui_text":"#26241D","ui_tool":"#8F2C00","ui_warn":"#9D5206"},"lightName":null,"modeSupport":"dynamic","name":"brutalist-concrete","pack":"cyberpunk","source":"user","typography":{"fontMono":"\"Fira Code\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Space Grotesk\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"rose","colors":{"background":"#F6F6FB","banner_accent":"#A53065","banner_border":"#D0D0DA","banner_dim":"#646269","banner_text":"#252329","banner_title":"#252329","completion_menu_bg":"#E2E2EC","completion_menu_current_bg":"#DBDBE9","completion_menu_meta_bg":"#E2E2EC","input_rule":"#A53065","prompt":"#252329","response_border":"#A53065","session_border":"#D0D0DA","session_label":"#095B75","shell_dollar":"#095B75","status_bar_bg":"#ECECF5","status_bar_critical":"#B10702","status_bar_good":"#037139","status_bar_text":"#252329","status_bar_warn":"#7C670B","ui_accent":"#A53065","ui_border":"#D0D0DA","ui_error":"#B10702","ui_ok":"#037139","ui_text":"#252329","ui_tool":"#095B75","ui_warn":"#7C670B"},"darkColors":{"background":"#120c2e","banner_accent":"#e6398c","banner_border":"#e6398c","banner_dim":"#7f73b6","banner_text":"#e8def8","banner_title":"#4dc9f6","completion_menu_bg":"#120c2e","input_rule":"#e6398c","prompt":"#e8def8","response_border":"#4dc9f6","session_border":"#6b5fa0","shell_dollar":"#4dc9f6","status_bar_bg":"#0a081c","status_bar_text":"#c8c0d8","ui_accent":"#e6398c","ui_border":"#4dc9f6","ui_error":"#e74c3c","ui_ok":"#2ecc71","ui_text":"#e8def8","ui_tool":"#4dc9f6","ui_warn":"#f4d03f"},"darkName":"chrome-rain","derivedLight":true,"description":"Wet chrome streets at midnight — electric blue, hot pink, and acid yellow on deep indigo","energy":"vivid","gatewayDarkName":"theme-picker-chrome-rain-dark","gatewayLightName":"theme-picker-chrome-rain-light","label":"Chrome Rain","lightColors":{"background":"#F6F6FB","banner_accent":"#A53065","banner_border":"#D0D0DA","banner_dim":"#646269","banner_text":"#252329","banner_title":"#252329","completion_menu_bg":"#E2E2EC","completion_menu_current_bg":"#DBDBE9","completion_menu_meta_bg":"#E2E2EC","input_rule":"#A53065","prompt":"#252329","response_border":"#A53065","session_border":"#D0D0DA","session_label":"#095B75","shell_dollar":"#095B75","status_bar_bg":"#ECECF5","status_bar_critical":"#B10702","status_bar_good":"#037139","status_bar_text":"#252329","status_bar_warn":"#7C670B","ui_accent":"#A53065","ui_border":"#D0D0DA","ui_error":"#B10702","ui_ok":"#037139","ui_text":"#252329","ui_tool":"#095B75","ui_warn":"#7C670B"},"lightName":null,"modeSupport":"dynamic","name":"chrome-rain","pack":"cyberpunk","source":"user","typography":{"fontMono":"\"Fira Code\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Space Grotesk\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"violet","colors":{"background":"#F5F7FB","banner_accent":"#6E4DA9","banner_border":"#CDD1DA","banner_dim":"#62626A","banner_text":"#23232A","banner_title":"#23232A","completion_menu_bg":"#DFE3ED","completion_menu_current_bg":"#D7DCEA","completion_menu_meta_bg":"#DFE3ED","input_rule":"#6E4DA9","prompt":"#23232A","response_border":"#6E4DA9","session_border":"#CDD1DA","session_label":"#594091","shell_dollar":"#594091","status_bar_bg":"#E9EDF5","status_bar_critical":"#9E3337","status_bar_good":"#0B7218","status_bar_text":"#23232A","status_bar_warn":"#766A0E","ui_accent":"#6E4DA9","ui_border":"#CDD1DA","ui_error":"#9E3337","ui_ok":"#0B7218","ui_text":"#23232A","ui_tool":"#594091","ui_warn":"#766A0E"},"darkColors":{"background":"#202840","banner_accent":"#9070d0","banner_border":"#8068c0","banner_dim":"#9787bd","banner_text":"#c8c8e8","banner_title":"#a088e0","completion_menu_bg":"#202840","input_rule":"#9070d0","prompt":"#c8c8e8","response_border":"#a088e0","session_border":"#483868","shell_dollar":"#a088e0","status_bar_bg":"#141828","status_bar_text":"#8888a8","ui_accent":"#9070d0","ui_border":"#8068c0","ui_error":"#d06060","ui_ok":"#70d070","ui_text":"#c8c8e8","ui_tool":"#a088e0","ui_warn":"#d0c050"},"darkName":"commodore-64","derivedLight":true,"description":"1980s home computer — that specific washed-out blue background with purple-magenta titles","energy":"vivid","gatewayDarkName":"theme-picker-commodore-64-dark","gatewayLightName":"theme-picker-commodore-64-light","label":"Commodore 64","lightColors":{"background":"#F5F7FB","banner_accent":"#6E4DA9","banner_border":"#CDD1DA","banner_dim":"#62626A","banner_text":"#23232A","banner_title":"#23232A","completion_menu_bg":"#DFE3ED","completion_menu_current_bg":"#D7DCEA","completion_menu_meta_bg":"#DFE3ED","input_rule":"#6E4DA9","prompt":"#23232A","response_border":"#6E4DA9","session_border":"#CDD1DA","session_label":"#594091","shell_dollar":"#594091","status_bar_bg":"#E9EDF5","status_bar_critical":"#9E3337","status_bar_good":"#0B7218","status_bar_text":"#23232A","status_bar_warn":"#766A0E","ui_accent":"#6E4DA9","ui_border":"#CDD1DA","ui_error":"#9E3337","ui_ok":"#0B7218","ui_text":"#23232A","ui_tool":"#594091","ui_warn":"#766A0E"},"lightName":null,"modeSupport":"dynamic","name":"commodore-64","pack":"core","source":"user","typography":{"fontMono":"\"Courier Prime\", \"Courier New\", Courier, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"violet","colors":{"background":"#f6f3fb","banner_accent":"#7a5fc0","banner_border":"#ddd5ec","banner_dim":"#6f6590","banner_text":"#2a2438","banner_title":"#2a2438","completion_menu_bg":"#eae7ef","input_rule":"#7a5fc0","prompt":"#2a2438","response_border":"#7a5fc0","session_border":"#ddd5ec","status_bar_bg":"#f7f4fb","status_bar_text":"#2a2438","ui_accent":"#7a5fc0","ui_border":"#ddd5ec","ui_error":"#c65a5a","ui_ok":"#2f8e52","ui_text":"#2a2438","ui_tool":"#7a5fc0","ui_warn":"#a17a17"},"darkColors":{"background":"#150d22","banner_accent":"#c084fc","banner_border":"#3c2a55","banner_dim":"#8f7ab0","banner_text":"#f3e8ff","banner_title":"#f3e8ff","completion_menu_bg":"#221a2f","input_rule":"#c084fc","prompt":"#f3e8ff","response_border":"#7B2D8E","session_border":"#3c2a55","status_bar_bg":"#130c1f","status_bar_text":"#f3e8ff","ui_accent":"#c084fc","ui_border":"#3c2a55","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#f3e8ff","ui_tool":"#7B2D8E","ui_warn":"#fbbf24"},"darkName":"dark-aubergine","description":"Deep aubergine with violet accents","energy":"vivid","gatewayDarkName":"theme-picker-dark-aubergine-dark","gatewayLightName":"theme-picker-dark-aubergine-light","label":"Aubergine","lightColors":{"background":"#f6f3fb","banner_accent":"#7a5fc0","banner_border":"#ddd5ec","banner_dim":"#6f6590","banner_text":"#2a2438","banner_title":"#2a2438","completion_menu_bg":"#eae7ef","input_rule":"#7a5fc0","prompt":"#2a2438","response_border":"#7a5fc0","session_border":"#ddd5ec","status_bar_bg":"#f7f4fb","status_bar_text":"#2a2438","ui_accent":"#7a5fc0","ui_border":"#ddd5ec","ui_error":"#c65a5a","ui_ok":"#2f8e52","ui_text":"#2a2438","ui_tool":"#7a5fc0","ui_warn":"#a17a17"},"lightName":"light-lavender","modeSupport":"dynamic","name":"dark-aubergine","pack":"cyberpunk","source":"user","typography":{"fontMono":"\"Fira Code\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Space Grotesk\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"cobalt","colors":{"background":"#fafafa","banner_accent":"#a36229","banner_border":"#e8e8e8","banner_dim":"#6f737a","banner_text":"#555f6a","banner_title":"#555f6a","completion_menu_bg":"#f0f0f0","input_rule":"#a36229","prompt":"#555f6a","response_border":"#a36229","session_border":"#e8e8e8","status_bar_bg":"#f0f0f0","status_bar_text":"#555f6a","ui_accent":"#a36229","ui_border":"#e8e8e8","ui_error":"#bc453b","ui_ok":"#6e8e39","ui_text":"#555f6a","ui_tool":"#8a521f","ui_warn":"#936b09"},"darkColors":{"background":"#0b0e14","banner_accent":"#59c2ff","banner_border":"#1f2430","banner_dim":"#787b77","banner_text":"#b3b1ad","banner_title":"#b3b1ad","completion_menu_bg":"#0a0d12","input_rule":"#59c2ff","prompt":"#b3b1ad","response_border":"#59c2ff","session_border":"#1f2430","status_bar_bg":"#0a0d12","status_bar_text":"#b3b1ad","ui_accent":"#59c2ff","ui_border":"#1f2430","ui_error":"#f07178","ui_ok":"#a6cc70","ui_text":"#b3b1ad","ui_tool":"#8ad6ff","ui_warn":"#e6b450"},"darkName":"dark-ayu","description":"Ayu Dark, soft blue-charcoal","energy":"balanced","gatewayDarkName":"theme-picker-dark-ayu-dark","gatewayLightName":"theme-picker-dark-ayu-light","label":"Ayu","lightColors":{"background":"#fafafa","banner_accent":"#a36229","banner_border":"#e8e8e8","banner_dim":"#6f737a","banner_text":"#555f6a","banner_title":"#555f6a","completion_menu_bg":"#f0f0f0","input_rule":"#a36229","prompt":"#555f6a","response_border":"#a36229","session_border":"#e8e8e8","status_bar_bg":"#f0f0f0","status_bar_text":"#555f6a","ui_accent":"#a36229","ui_border":"#e8e8e8","ui_error":"#bc453b","ui_ok":"#6e8e39","ui_text":"#555f6a","ui_tool":"#8a521f","ui_warn":"#936b09"},"lightName":"light-ayu","modeSupport":"dynamic","name":"dark-ayu","pack":"studio","source":"user","typography":{"fontMono":"\"JetBrains Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Inter\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"neutral","colors":{"background":"#eae6dc","banner_accent":"#696458","banner_border":"#d4cebf","banner_dim":"#6b665c","banner_text":"#2e2b24","banner_title":"#2e2b24","completion_menu_bg":"#dfdbd1","input_rule":"#696458","prompt":"#2e2b24","response_border":"#8a8374","session_border":"#d4cebf","status_bar_bg":"#ece8df","status_bar_text":"#2e2b24","ui_accent":"#696458","ui_border":"#d4cebf","ui_error":"#bc5656","ui_ok":"#2c854d","ui_text":"#2e2b24","ui_tool":"#8a8374","ui_warn":"#977316"},"darkColors":{"background":"#1a1814","banner_accent":"#c9c2b4","banner_border":"#34302a","banner_dim":"#8f8a80","banner_text":"#f5f2ec","banner_title":"#f5f2ec","completion_menu_bg":"#181612","input_rule":"#c9c2b4","prompt":"#f5f2ec","response_border":"#c9c2b4","session_border":"#34302a","status_bar_bg":"#181612","status_bar_text":"#f5f2ec","ui_accent":"#c9c2b4","ui_border":"#34302a","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#f5f2ec","ui_tool":"#e8e2d6","ui_warn":"#fbbf24"},"darkName":"dark-bone","description":"Dark bone, warm charcoal with stone","energy":"quiet","gatewayDarkName":"theme-picker-dark-bone-dark","gatewayLightName":"theme-picker-dark-bone-light","label":"Bone","lightColors":{"background":"#eae6dc","banner_accent":"#696458","banner_border":"#d4cebf","banner_dim":"#6b665c","banner_text":"#2e2b24","banner_title":"#2e2b24","completion_menu_bg":"#dfdbd1","input_rule":"#696458","prompt":"#2e2b24","response_border":"#8a8374","session_border":"#d4cebf","status_bar_bg":"#ece8df","status_bar_text":"#2e2b24","ui_accent":"#696458","ui_border":"#d4cebf","ui_error":"#bc5656","ui_ok":"#2c854d","ui_text":"#2e2b24","ui_tool":"#8a8374","ui_warn":"#977316"},"lightName":"minimal-bone","modeSupport":"dynamic","name":"dark-bone","pack":"noir","source":"user","typography":{"fontMono":"\"Source Code Pro\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"indigo","colors":{"background":"#eff1f5","banner_accent":"#1d62eb","banner_border":"#ccd0da","banner_dim":"#686b7b","banner_text":"#4c4f69","banner_title":"#4c4f69","completion_menu_bg":"#e5e7eb","input_rule":"#1d62eb","prompt":"#4c4f69","response_border":"#1d62eb","session_border":"#ccd0da","status_bar_bg":"#e5e7eb","status_bar_text":"#4c4f69","ui_accent":"#1d62eb","ui_border":"#ccd0da","ui_error":"#bd0e33","ui_ok":"#3a9027","ui_text":"#4c4f69","ui_tool":"#1751c4","ui_warn":"#b27217"},"darkColors":{"background":"#1e1e2e","banner_accent":"#89b4fa","banner_border":"#313244","banner_dim":"#8489a0","banner_text":"#cdd6f4","banner_title":"#cdd6f4","completion_menu_bg":"#1c1c2a","input_rule":"#89b4fa","prompt":"#cdd6f4","response_border":"#89b4fa","session_border":"#313244","status_bar_bg":"#1c1c2a","status_bar_text":"#cdd6f4","ui_accent":"#89b4fa","ui_border":"#313244","ui_error":"#f38ba8","ui_ok":"#a6e3a1","ui_text":"#cdd6f4","ui_tool":"#a9c4f8","ui_warn":"#f9e2af"},"darkName":"dark-catppuccin","description":"Catppuccin Mocha, creamy pastel dark","energy":"balanced","gatewayDarkName":"theme-picker-dark-catppuccin-dark","gatewayLightName":"theme-picker-dark-catppuccin-light","label":"Catppuccin","lightColors":{"background":"#eff1f5","banner_accent":"#1d62eb","banner_border":"#ccd0da","banner_dim":"#686b7b","banner_text":"#4c4f69","banner_title":"#4c4f69","completion_menu_bg":"#e5e7eb","input_rule":"#1d62eb","prompt":"#4c4f69","response_border":"#1d62eb","session_border":"#ccd0da","status_bar_bg":"#e5e7eb","status_bar_text":"#4c4f69","ui_accent":"#1d62eb","ui_border":"#ccd0da","ui_error":"#bd0e33","ui_ok":"#3a9027","ui_text":"#4c4f69","ui_tool":"#1751c4","ui_warn":"#b27217"},"lightName":"light-catppuccin","modeSupport":"dynamic","name":"dark-catppuccin","pack":"studio","source":"user","typography":{"fontMono":"\"Fira Code\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Inter\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"cobalt","colors":{"background":"#f5f7fa","banner_accent":"#3b6ea8","banner_border":"#d9e0e8","banner_dim":"#5c6b7d","banner_text":"#1c2430","banner_title":"#1c2430","completion_menu_bg":"#e8eaee","input_rule":"#3b6ea8","prompt":"#1c2430","response_border":"#3b6ea8","session_border":"#d9e0e8","status_bar_bg":"#f6f8fa","status_bar_text":"#1c2430","ui_accent":"#3b6ea8","ui_border":"#d9e0e8","ui_error":"#d05f5f","ui_ok":"#2f8e52","ui_text":"#1c2430","ui_tool":"#3b6ea8","ui_warn":"#a17a17"},"darkColors":{"background":"#16181d","banner_accent":"#8ec5ff","banner_border":"#262a33","banner_dim":"#8b919c","banner_text":"#e6e9ef","banner_title":"#e6e9ef","completion_menu_bg":"#22252a","input_rule":"#8ec5ff","prompt":"#e6e9ef","response_border":"#4f9cf0","session_border":"#262a33","status_bar_bg":"#14161a","status_bar_text":"#e6e9ef","ui_accent":"#8ec5ff","ui_border":"#262a33","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#e6e9ef","ui_tool":"#4f9cf0","ui_warn":"#fbbf24"},"darkName":"dark-charcoal","description":"Steel gray-blue, calm and neutral","energy":"balanced","gatewayDarkName":"theme-picker-dark-charcoal-dark","gatewayLightName":"theme-picker-dark-charcoal-light","label":"Charcoal","lightColors":{"background":"#f5f7fa","banner_accent":"#3b6ea8","banner_border":"#d9e0e8","banner_dim":"#5c6b7d","banner_text":"#1c2430","banner_title":"#1c2430","completion_menu_bg":"#e8eaee","input_rule":"#3b6ea8","prompt":"#1c2430","response_border":"#3b6ea8","session_border":"#d9e0e8","status_bar_bg":"#f6f8fa","status_bar_text":"#1c2430","ui_accent":"#3b6ea8","ui_border":"#d9e0e8","ui_error":"#d05f5f","ui_ok":"#2f8e52","ui_text":"#1c2430","ui_tool":"#3b6ea8","ui_warn":"#a17a17"},"lightName":"light-cloud","modeSupport":"dynamic","name":"dark-charcoal","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"amber","colors":{"background":"#f7f4ec","banner_accent":"#8e623a","banner_border":"#ded7c9","banner_dim":"#6f675c","banner_text":"#2b2620","banner_title":"#2b2620","completion_menu_bg":"#ebe8e0","input_rule":"#8e623a","prompt":"#2b2620","response_border":"#9a6b3f","session_border":"#ded7c9","status_bar_bg":"#f8f5ee","status_bar_text":"#2b2620","ui_accent":"#8e623a","ui_border":"#ded7c9","ui_error":"#c65a5a","ui_ok":"#2f8e52","ui_text":"#2b2620","ui_tool":"#9a6b3f","ui_warn":"#a17a17"},"darkColors":{"background":"#232323","banner_accent":"#c9a87c","banner_border":"#3a3a3a","banner_dim":"#9a948a","banner_text":"#ddd7c9","banner_title":"#ddd7c9","completion_menu_bg":"#202020","input_rule":"#c9a87c","prompt":"#ddd7c9","response_border":"#c9a87c","session_border":"#3a3a3a","status_bar_bg":"#202020","status_bar_text":"#ddd7c9","ui_accent":"#c9a87c","ui_border":"#3a3a3a","ui_error":"#c97b7b","ui_ok":"#a8b57a","ui_text":"#ddd7c9","ui_tool":"#dcbc92","ui_warn":"#d8b26a"},"darkName":"dark-cozy-paper","description":"Cozy Paper, warm dark","energy":"balanced","gatewayDarkName":"theme-picker-dark-cozy-paper-dark","gatewayLightName":"theme-picker-dark-cozy-paper-light","label":"Cozy Paper","lightColors":{"background":"#f7f4ec","banner_accent":"#8e623a","banner_border":"#ded7c9","banner_dim":"#6f675c","banner_text":"#2b2620","banner_title":"#2b2620","completion_menu_bg":"#ebe8e0","input_rule":"#8e623a","prompt":"#2b2620","response_border":"#9a6b3f","session_border":"#ded7c9","status_bar_bg":"#f8f5ee","status_bar_text":"#2b2620","ui_accent":"#8e623a","ui_border":"#ded7c9","ui_error":"#c65a5a","ui_ok":"#2f8e52","ui_text":"#2b2620","ui_tool":"#9a6b3f","ui_warn":"#a17a17"},"lightName":"light-cozy-paper","modeSupport":"dynamic","name":"dark-cozy-paper","pack":"zen","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Inter\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"gold","colors":{"background":"#faf4f5","banner_accent":"#a2556d","banner_border":"#ead7dc","banner_dim":"#7d646d","banner_text":"#33262b","banner_title":"#33262b","completion_menu_bg":"#eee8e9","input_rule":"#a2556d","prompt":"#33262b","response_border":"#b05c77","session_border":"#ead7dc","status_bar_bg":"#faf5f6","status_bar_text":"#33262b","ui_accent":"#a2556d","ui_border":"#ead7dc","ui_error":"#d05f5f","ui_ok":"#2f8e52","ui_text":"#33262b","ui_tool":"#b05c77","ui_warn":"#a17a17"},"darkColors":{"background":"#200608","banner_accent":"#e8b84a","banner_border":"#3d1214","banner_dim":"#c09090","banner_text":"#f5d9d9","banner_title":"#f5d9d9","completion_menu_bg":"#2a0e10","input_rule":"#e8b84a","prompt":"#f5d9d9","response_border":"#c03030","session_border":"#3d1214","status_bar_bg":"#180406","status_bar_text":"#f5d9d9","ui_accent":"#e8b84a","ui_border":"#3d1214","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#f5d9d9","ui_tool":"#c03030","ui_warn":"#fbbf24"},"darkName":"dark-crimson","description":"Deep blood red with warm gold","energy":"balanced","gatewayDarkName":"theme-picker-dark-crimson-dark","gatewayLightName":"theme-picker-dark-crimson-light","label":"Crimson","lightColors":{"background":"#faf4f5","banner_accent":"#a2556d","banner_border":"#ead7dc","banner_dim":"#7d646d","banner_text":"#33262b","banner_title":"#33262b","completion_menu_bg":"#eee8e9","input_rule":"#a2556d","prompt":"#33262b","response_border":"#b05c77","session_border":"#ead7dc","status_bar_bg":"#faf5f6","status_bar_text":"#33262b","ui_accent":"#a2556d","ui_border":"#ead7dc","ui_error":"#d05f5f","ui_ok":"#2f8e52","ui_text":"#33262b","ui_tool":"#b05c77","ui_warn":"#a17a17"},"lightName":"light-rose","modeSupport":"dynamic","name":"dark-crimson","pack":"retro","source":"user","typography":{"fontMono":"\"Courier Prime\", \"Courier New\", Courier, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"violet","colors":{"background":"#f8f8f2","banner_accent":"#7b4fb8","banner_border":"#dcd9d0","banner_dim":"#4c5d99","banner_text":"#282a36","banner_title":"#282a36","completion_menu_bg":"#f4f4ee","input_rule":"#b33f8d","prompt":"#282a36","response_border":"#7b4fb8","session_border":"#dcd9d0","status_bar_bg":"#ecebe4","status_bar_text":"#282a36","ui_accent":"#7b4fb8","ui_border":"#dcd9d0","ui_error":"#c22f2f","ui_ok":"#1f7f3b","ui_text":"#282a36","ui_tool":"#0d6b85","ui_warn":"#8a8210"},"darkColors":{"background":"#282a36","banner_accent":"#bd93f9","banner_border":"#44475a","banner_dim":"#8b99c9","banner_text":"#f8f8f2","banner_title":"#f8f8f2","completion_menu_bg":"#21222c","input_rule":"#ff79c6","prompt":"#f8f8f2","response_border":"#bd93f9","session_border":"#44475a","status_bar_bg":"#21222c","status_bar_text":"#f8f8f2","ui_accent":"#bd93f9","ui_border":"#44475a","ui_error":"#ff5555","ui_ok":"#50fa7b","ui_text":"#f8f8f2","ui_tool":"#8be9fd","ui_warn":"#f1fa8c"},"darkName":"dark-dracula","description":"Dracula dark, purple on near-black","energy":"vivid","gatewayDarkName":"theme-picker-dark-dracula-dark","gatewayLightName":"theme-picker-dark-dracula-light","label":"Dracula","lightColors":{"background":"#f8f8f2","banner_accent":"#7b4fb8","banner_border":"#dcd9d0","banner_dim":"#4c5d99","banner_text":"#282a36","banner_title":"#282a36","completion_menu_bg":"#f4f4ee","input_rule":"#b33f8d","prompt":"#282a36","response_border":"#7b4fb8","session_border":"#dcd9d0","status_bar_bg":"#ecebe4","status_bar_text":"#282a36","ui_accent":"#7b4fb8","ui_border":"#dcd9d0","ui_error":"#c22f2f","ui_ok":"#1f7f3b","ui_text":"#282a36","ui_tool":"#0d6b85","ui_warn":"#8a8210"},"lightName":"light-dracula","modeSupport":"dynamic","name":"dark-dracula","pack":"core","source":"user","typography":{"fontMono":"\"Fira Code\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"fern","colors":{"background":"#fdf6e3","banner_accent":"#637242","banner_border":"#eae4d2","banner_dim":"#6a7268","banner_text":"#515d64","banner_title":"#515d64","completion_menu_bg":"#f3ecda","input_rule":"#637242","prompt":"#515d64","response_border":"#637242","session_border":"#eae4d2","status_bar_bg":"#f3ecda","status_bar_text":"#515d64","ui_accent":"#637242","ui_border":"#eae4d2","ui_error":"#9e4a39","ui_ok":"#536436","ui_text":"#515d64","ui_tool":"#556537","ui_warn":"#7d6230"},"darkColors":{"background":"#2f383e","banner_accent":"#a7c080","banner_border":"#475258","banner_dim":"#99a39c","banner_text":"#d3c6aa","banner_title":"#d3c6aa","completion_menu_bg":"#2b3439","input_rule":"#a7c080","prompt":"#d3c6aa","response_border":"#a7c080","session_border":"#475258","status_bar_bg":"#2b3439","status_bar_text":"#d3c6aa","ui_accent":"#a7c080","ui_border":"#475258","ui_error":"#e67e80","ui_ok":"#a7c080","ui_text":"#d3c6aa","ui_tool":"#c0d0a0","ui_warn":"#dbbc7f"},"darkName":"dark-everforest","description":"Everforest, green-tinted forest dark","energy":"balanced","gatewayDarkName":"theme-picker-dark-everforest-dark","gatewayLightName":"theme-picker-dark-everforest-light","label":"Everforest","lightColors":{"background":"#fdf6e3","banner_accent":"#637242","banner_border":"#eae4d2","banner_dim":"#6a7268","banner_text":"#515d64","banner_title":"#515d64","completion_menu_bg":"#f3ecda","input_rule":"#637242","prompt":"#515d64","response_border":"#637242","session_border":"#eae4d2","status_bar_bg":"#f3ecda","status_bar_text":"#515d64","ui_accent":"#637242","ui_border":"#eae4d2","ui_error":"#9e4a39","ui_ok":"#536436","ui_text":"#515d64","ui_tool":"#556537","ui_warn":"#7d6230"},"lightName":"light-everforest","modeSupport":"dynamic","name":"dark-everforest","pack":"studio","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Source Sans 3\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"indigo","colors":{"background":"#ffffff","banner_accent":"#0969da","banner_border":"#d1d9e0","banner_dim":"#59636e","banner_text":"#1f2328","banner_title":"#1f2328","completion_menu_bg":"#f5f5f5","input_rule":"#0969da","prompt":"#1f2328","response_border":"#0969da","session_border":"#d1d9e0","status_bar_bg":"#f5f5f5","status_bar_text":"#1f2328","ui_accent":"#0969da","ui_border":"#d1d9e0","ui_error":"#ba1f29","ui_ok":"#177232","ui_text":"#1f2328","ui_tool":"#0756b0","ui_warn":"#7b5200"},"darkColors":{"background":"#0d1117","banner_accent":"#2f81f7","banner_border":"#30363d","banner_dim":"#9198a1","banner_text":"#e6edf3","banner_title":"#e6edf3","completion_menu_bg":"#0c1015","input_rule":"#2f81f7","prompt":"#e6edf3","response_border":"#2f81f7","session_border":"#30363d","status_bar_bg":"#0c1015","status_bar_text":"#e6edf3","ui_accent":"#2f81f7","ui_border":"#30363d","ui_error":"#f85149","ui_ok":"#3fb950","ui_text":"#e6edf3","ui_tool":"#6cb0fa","ui_warn":"#d29922"},"darkName":"dark-github","description":"GitHub Dark, official GitHub theme","energy":"vivid","gatewayDarkName":"theme-picker-dark-github-dark","gatewayLightName":"theme-picker-dark-github-light","label":"Github","lightColors":{"background":"#ffffff","banner_accent":"#0969da","banner_border":"#d1d9e0","banner_dim":"#59636e","banner_text":"#1f2328","banner_title":"#1f2328","completion_menu_bg":"#f5f5f5","input_rule":"#0969da","prompt":"#1f2328","response_border":"#0969da","session_border":"#d1d9e0","status_bar_bg":"#f5f5f5","status_bar_text":"#1f2328","ui_accent":"#0969da","ui_border":"#d1d9e0","ui_error":"#ba1f29","ui_ok":"#177232","ui_text":"#1f2328","ui_tool":"#0756b0","ui_warn":"#7b5200"},"lightName":"light-github","modeSupport":"dynamic","name":"dark-github","pack":"studio","source":"user","typography":{"fontMono":"Menlo, Monaco, \"SF Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"gold","colors":{"background":"#fbf1c7","banner_accent":"#915e10","banner_border":"#d5c4a1","banner_dim":"#776b60","banner_text":"#3c3836","banner_title":"#3c3836","completion_menu_bg":"#f1e7bf","input_rule":"#915e10","prompt":"#3c3836","response_border":"#915e10","session_border":"#d5c4a1","status_bar_bg":"#f1e7bf","status_bar_text":"#3c3836","ui_accent":"#915e10","ui_border":"#d5c4a1","ui_error":"#a53427","ui_ok":"#64650e","ui_text":"#3c3836","ui_tool":"#7a4e0d","ui_warn":"#7b5d0d"},"darkColors":{"background":"#282828","banner_accent":"#fabd2f","banner_border":"#504945","banner_dim":"#9b8d7f","banner_text":"#ebdbb2","banner_title":"#ebdbb2","completion_menu_bg":"#252525","input_rule":"#fabd2f","prompt":"#ebdbb2","response_border":"#fabd2f","session_border":"#504945","status_bar_bg":"#252525","status_bar_text":"#ebdbb2","ui_accent":"#fabd2f","ui_border":"#504945","ui_error":"#fb4934","ui_ok":"#b8bb26","ui_text":"#ebdbb2","ui_tool":"#f4c856","ui_warn":"#fabd2f"},"darkName":"dark-gruvbox","description":"Gruvbox dark, retro warm groove","energy":"vivid","gatewayDarkName":"theme-picker-dark-gruvbox-dark","gatewayLightName":"theme-picker-dark-gruvbox-light","label":"Gruvbox","lightColors":{"background":"#fbf1c7","banner_accent":"#915e10","banner_border":"#d5c4a1","banner_dim":"#776b60","banner_text":"#3c3836","banner_title":"#3c3836","completion_menu_bg":"#f1e7bf","input_rule":"#915e10","prompt":"#3c3836","response_border":"#915e10","session_border":"#d5c4a1","status_bar_bg":"#f1e7bf","status_bar_text":"#3c3836","ui_accent":"#915e10","ui_border":"#d5c4a1","ui_error":"#a53427","ui_ok":"#64650e","ui_text":"#3c3836","ui_tool":"#7a4e0d","ui_warn":"#7b5d0d"},"lightName":"light-gruvbox","modeSupport":"dynamic","name":"dark-gruvbox","pack":"studio","source":"user","typography":{"fontMono":"\"JetBrains Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"indigo","colors":{"background":"#f2ecbc","banner_accent":"#47688f","banner_border":"#d8d0b0","banner_dim":"#6e6a5e","banner_text":"#545464","banner_title":"#545464","completion_menu_bg":"#e8e3b4","input_rule":"#47688f","prompt":"#545464","response_border":"#47688f","session_border":"#d8d0b0","status_bar_bg":"#e8e3b4","status_bar_text":"#545464","ui_accent":"#47688f","ui_border":"#d8d0b0","ui_error":"#ad354a","ui_ok":"#647b46","ui_text":"#545464","ui_tool":"#3b5878","ui_warn":"#7d6230"},"darkColors":{"background":"#1f1f28","banner_accent":"#7e9cd8","banner_border":"#363646","banner_dim":"#898881","banner_text":"#dcd7ba","banner_title":"#dcd7ba","completion_menu_bg":"#1d1d25","input_rule":"#7e9cd8","prompt":"#dcd7ba","response_border":"#7e9cd8","session_border":"#363646","status_bar_bg":"#1d1d25","status_bar_text":"#dcd7ba","ui_accent":"#7e9cd8","ui_border":"#363646","ui_error":"#e46876","ui_ok":"#98bb6c","ui_text":"#dcd7ba","ui_tool":"#a3c0e8","ui_warn":"#e6c384"},"darkName":"dark-kanagawa","description":"Kanagawa Wave, Japanese ink-wash dark","energy":"balanced","gatewayDarkName":"theme-picker-dark-kanagawa-dark","gatewayLightName":"theme-picker-dark-kanagawa-light","label":"Kanagawa","lightColors":{"background":"#f2ecbc","banner_accent":"#47688f","banner_border":"#d8d0b0","banner_dim":"#6e6a5e","banner_text":"#545464","banner_title":"#545464","completion_menu_bg":"#e8e3b4","input_rule":"#47688f","prompt":"#545464","response_border":"#47688f","session_border":"#d8d0b0","status_bar_bg":"#e8e3b4","status_bar_text":"#545464","ui_accent":"#47688f","ui_border":"#d8d0b0","ui_error":"#ad354a","ui_ok":"#647b46","ui_text":"#545464","ui_tool":"#3b5878","ui_warn":"#7d6230"},"lightName":"light-kanagawa","modeSupport":"dynamic","name":"dark-kanagawa","pack":"studio","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"amber","colors":{"background":"#F2F0EC","banner_accent":"#7a4c00","banner_border":"#1f4fa8","banner_dim":"#5a5a64","banner_text":"#0A0A14","banner_title":"#0A0A14","completion_menu_bg":"#F7F5F1","input_rule":"#7a4c00","prompt":"#0A0A14","response_border":"#1f4fa8","session_border":"#1f4fa8","status_bar_bg":"#E6E3DC","status_bar_text":"#0A0A14","ui_accent":"#7a4c00","ui_border":"#1f4fa8","ui_error":"#c22f2f","ui_ok":"#1f7f3b","ui_text":"#0A0A14","ui_tool":"#0d6b85","ui_warn":"#8a6d1a"},"darkColors":{"background":"#050510","banner_accent":"#FF9C00","banner_border":"#3366FF","banner_dim":"#999999","banner_text":"#FFFFFF","banner_title":"#FFFFFF","completion_menu_bg":"#0A0A1A","input_rule":"#FF9C00","prompt":"#FFFFFF","response_border":"#FF9C00","session_border":"#3366FF","status_bar_bg":"#0A0A1A","status_bar_text":"#FFFFFF","ui_accent":"#FF9C00","ui_border":"#3366FF","ui_error":"#FF5555","ui_ok":"#66FF99","ui_text":"#FFFFFF","ui_tool":"#66CCFF","ui_warn":"#FFCC66"},"darkName":"dark-lcars","description":"LCARS, Star Trek black with orange accents","energy":"vivid","gatewayDarkName":"theme-picker-dark-lcars-dark","gatewayLightName":"theme-picker-dark-lcars-light","label":"Lcars","lightColors":{"background":"#F2F0EC","banner_accent":"#7a4c00","banner_border":"#1f4fa8","banner_dim":"#5a5a64","banner_text":"#0A0A14","banner_title":"#0A0A14","completion_menu_bg":"#F7F5F1","input_rule":"#7a4c00","prompt":"#0A0A14","response_border":"#1f4fa8","session_border":"#1f4fa8","status_bar_bg":"#E6E3DC","status_bar_text":"#0A0A14","ui_accent":"#7a4c00","ui_border":"#1f4fa8","ui_error":"#c22f2f","ui_ok":"#1f7f3b","ui_text":"#0A0A14","ui_tool":"#0d6b85","ui_warn":"#8a6d1a"},"lightName":"light-lcars","modeSupport":"dynamic","name":"dark-lcars","pack":"retro","source":"user","typography":{"fontMono":"Menlo, Monaco, \"SF Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Space Grotesk\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"lemon","colors":{"background":"#fbf6e2","banner_accent":"#826d14","banner_border":"#e4dca8","banner_dim":"#77703f","banner_text":"#3a3313","banner_title":"#3a3313","completion_menu_bg":"#ffffff","input_rule":"#826d14","prompt":"#3a3313","response_border":"#ab9434","session_border":"#e4dca8","status_bar_bg":"#f0e8c0","status_bar_text":"#3a3313","ui_accent":"#826d14","ui_border":"#e4dca8","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#3a3313","ui_tool":"#726012","ui_warn":"#a87a1f"},"darkColors":{"background":"#1a1810","banner_accent":"#d4c84a","banner_border":"#33311e","banner_dim":"#9a9460","banner_text":"#f5f2ec","banner_title":"#f5f2ec","completion_menu_bg":"#18160f","input_rule":"#d4c84a","prompt":"#f5f2ec","response_border":"#d4c84a","session_border":"#33311e","status_bar_bg":"#18160f","status_bar_text":"#f5f2ec","ui_accent":"#d4c84a","ui_border":"#33311e","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#f5f2ec","ui_tool":"#e8de6e","ui_warn":"#fbbf24"},"darkName":"dark-lemon","description":"Dark lemon, olive-yellow on near-black","energy":"vivid","gatewayDarkName":"theme-picker-dark-lemon-dark","gatewayLightName":"theme-picker-dark-lemon-light","label":"Lemon","lightColors":{"background":"#fbf6e2","banner_accent":"#826d14","banner_border":"#e4dca8","banner_dim":"#77703f","banner_text":"#3a3313","banner_title":"#3a3313","completion_menu_bg":"#ffffff","input_rule":"#826d14","prompt":"#3a3313","response_border":"#ab9434","session_border":"#e4dca8","status_bar_bg":"#f0e8c0","status_bar_text":"#3a3313","ui_accent":"#826d14","ui_border":"#e4dca8","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#3a3313","ui_tool":"#726012","ui_warn":"#a87a1f"},"lightName":"light-lemon","modeSupport":"dynamic","name":"dark-lemon","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"cobalt","colors":{"background":"#e8e4da","banner_accent":"#245a8e","banner_border":"#b8b3a8","banner_dim":"#656057","banner_text":"#1f1f24","banner_title":"#1f1f24","completion_menu_bg":"#f4f1e8","input_rule":"#245a8e","prompt":"#1f1f24","response_border":"#4a7fa8","session_border":"#b8b3a8","status_bar_bg":"#d8d4c9","status_bar_text":"#1f1f24","ui_accent":"#245a8e","ui_border":"#b8b3a8","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#1f1f24","ui_tool":"#2e5f88","ui_warn":"#a87a1f"},"darkColors":{"background":"#1c1a16","banner_accent":"#6ea8d6","banner_border":"#35312b","banner_dim":"#9a958a","banner_text":"#f5f2ec","banner_title":"#f5f2ec","completion_menu_bg":"#1a1814","input_rule":"#6ea8d6","prompt":"#f5f2ec","response_border":"#6ea8d6","session_border":"#35312b","status_bar_bg":"#1a1814","status_bar_text":"#f5f2ec","ui_accent":"#6ea8d6","ui_border":"#35312b","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#f5f2ec","ui_tool":"#9cc8ea","ui_warn":"#fbbf24"},"darkName":"dark-mac","description":"Dark Mac, charcoal platinum with blue","energy":"balanced","gatewayDarkName":"theme-picker-dark-mac-dark","gatewayLightName":"theme-picker-dark-mac-light","label":"Mac","lightColors":{"background":"#e8e4da","banner_accent":"#245a8e","banner_border":"#b8b3a8","banner_dim":"#656057","banner_text":"#1f1f24","banner_title":"#1f1f24","completion_menu_bg":"#f4f1e8","input_rule":"#245a8e","prompt":"#1f1f24","response_border":"#4a7fa8","session_border":"#b8b3a8","status_bar_bg":"#d8d4c9","status_bar_text":"#1f1f24","ui_accent":"#245a8e","ui_border":"#b8b3a8","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#1f1f24","ui_tool":"#2e5f88","ui_warn":"#a87a1f"},"lightName":"retro-mac","modeSupport":"dynamic","name":"dark-mac","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"indigo","colors":{"background":"#fafafa","banner_accent":"#007e71","banner_border":"#e0e0e0","banner_dim":"#60737d","banner_text":"#263238","banner_title":"#263238","completion_menu_bg":"#f0f0f0","input_rule":"#007e71","prompt":"#263238","response_border":"#007e71","session_border":"#e0e0e0","status_bar_bg":"#f0f0f0","status_bar_text":"#263238","ui_accent":"#007e71","ui_border":"#e0e0e0","ui_error":"#b22424","ui_ok":"#29702d","ui_text":"#263238","ui_tool":"#00685e","ui_warn":"#936b09"},"darkColors":{"background":"#263238","banner_accent":"#82aaff","banner_border":"#37474f","banner_dim":"#b0bec5","banner_text":"#eceff1","banner_title":"#eceff1","completion_menu_bg":"#232e34","input_rule":"#82aaff","prompt":"#eceff1","response_border":"#82aaff","session_border":"#37474f","status_bar_bg":"#232e34","status_bar_text":"#eceff1","ui_accent":"#82aaff","ui_border":"#37474f","ui_error":"#ef9a9a","ui_ok":"#a5d6a7","ui_text":"#eceff1","ui_tool":"#a9c4ff","ui_warn":"#ffe082"},"darkName":"dark-material","description":"Material, blue-gray developer dark","energy":"balanced","gatewayDarkName":"theme-picker-dark-material-dark","gatewayLightName":"theme-picker-dark-material-light","label":"Material","lightColors":{"background":"#fafafa","banner_accent":"#007e71","banner_border":"#e0e0e0","banner_dim":"#60737d","banner_text":"#263238","banner_title":"#263238","completion_menu_bg":"#f0f0f0","input_rule":"#007e71","prompt":"#263238","response_border":"#007e71","session_border":"#e0e0e0","status_bar_bg":"#f0f0f0","status_bar_text":"#263238","ui_accent":"#007e71","ui_border":"#e0e0e0","ui_error":"#b22424","ui_ok":"#29702d","ui_text":"#263238","ui_tool":"#00685e","ui_warn":"#936b09"},"lightName":"light-material","modeSupport":"dynamic","name":"dark-material","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"cobalt","colors":{"background":"#e8f4fd","banner_accent":"#1a6fb5","banner_border":"#b8d4e8","banner_dim":"#4a6b85","banner_text":"#16324a","banner_title":"#16324a","completion_menu_bg":"#ffffff","input_rule":"#1a6fb5","prompt":"#16324a","response_border":"#4a90c4","session_border":"#b8d4e8","status_bar_bg":"#d8ebf7","status_bar_text":"#16324a","ui_accent":"#1a6fb5","ui_border":"#b8d4e8","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#16324a","ui_tool":"#1f5f8f","ui_warn":"#a87a1f"},"darkColors":{"background":"#0b1220","banner_accent":"#93c5fd","banner_border":"#1c2942","banner_dim":"#7c8aa5","banner_text":"#e2e8f0","banner_title":"#e2e8f0","completion_menu_bg":"#181f2c","input_rule":"#93c5fd","prompt":"#e2e8f0","response_border":"#3b82f6","session_border":"#1c2942","status_bar_bg":"#0a101d","status_bar_text":"#e2e8f0","ui_accent":"#93c5fd","ui_border":"#1c2942","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#e2e8f0","ui_tool":"#3b82f6","ui_warn":"#fbbf24"},"darkName":"dark-navy","description":"Deep ocean navy with clear blue accents","energy":"balanced","gatewayDarkName":"theme-picker-dark-navy-dark","gatewayLightName":"theme-picker-dark-navy-light","label":"Navy","lightColors":{"background":"#e8f4fd","banner_accent":"#1a6fb5","banner_border":"#b8d4e8","banner_dim":"#4a6b85","banner_text":"#16324a","banner_title":"#16324a","completion_menu_bg":"#ffffff","input_rule":"#1a6fb5","prompt":"#16324a","response_border":"#4a90c4","session_border":"#b8d4e8","status_bar_bg":"#d8ebf7","status_bar_text":"#16324a","ui_accent":"#1a6fb5","ui_border":"#b8d4e8","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#16324a","ui_tool":"#1f5f8f","ui_warn":"#a87a1f"},"lightName":"light-sky","modeSupport":"dynamic","name":"dark-navy","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"teal","colors":{"background":"#eceff4","banner_accent":"#4f6c90","banner_border":"#d8dee9","banner_dim":"#4c566a","banner_text":"#2e3440","banner_title":"#2e3440","completion_menu_bg":"#e3e5ea","input_rule":"#4f6c90","prompt":"#2e3440","response_border":"#4f6c90","session_border":"#d8dee9","status_bar_bg":"#e3e5ea","status_bar_text":"#2e3440","ui_accent":"#4f6c90","ui_border":"#d8dee9","ui_error":"#934646","ui_ok":"#547356","ui_text":"#2e3440","ui_tool":"#405a78","ui_warn":"#7b6632"},"darkColors":{"background":"#2e3440","banner_accent":"#88c0d0","banner_border":"#4c566a","banner_dim":"#81a1c1","banner_text":"#e5e9f0","banner_title":"#e5e9f0","completion_menu_bg":"#2a303b","input_rule":"#88c0d0","prompt":"#e5e9f0","response_border":"#88c0d0","session_border":"#4c566a","status_bar_bg":"#2a303b","status_bar_text":"#e5e9f0","ui_accent":"#88c0d0","ui_border":"#4c566a","ui_error":"#bf616a","ui_ok":"#a3be8c","ui_text":"#e5e9f0","ui_tool":"#a6d4e0","ui_warn":"#ebcb8b"},"darkName":"dark-nord","description":"Nord, arctic bluish calm","energy":"balanced","gatewayDarkName":"theme-picker-dark-nord-dark","gatewayLightName":"theme-picker-dark-nord-light","label":"Nord","lightColors":{"background":"#eceff4","banner_accent":"#4f6c90","banner_border":"#d8dee9","banner_dim":"#4c566a","banner_text":"#2e3440","banner_title":"#2e3440","completion_menu_bg":"#e3e5ea","input_rule":"#4f6c90","prompt":"#2e3440","response_border":"#4f6c90","session_border":"#d8dee9","status_bar_bg":"#e3e5ea","status_bar_text":"#2e3440","ui_accent":"#4f6c90","ui_border":"#d8dee9","ui_error":"#934646","ui_ok":"#547356","ui_text":"#2e3440","ui_tool":"#405a78","ui_warn":"#7b6632"},"lightName":"light-nord","modeSupport":"dynamic","name":"dark-nord","pack":"studio","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Inter\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"violet","colors":{"background":"#f8f9fa","banner_accent":"#3b6ea5","banner_border":"#c8cdd4","banner_dim":"#5a6270","banner_text":"#1f2328","banner_title":"#1f2328","completion_menu_bg":"#ffffff","input_rule":"#3b6ea5","prompt":"#1f2328","response_border":"#7a96b5","session_border":"#c8cdd4","status_bar_bg":"#e8eaed","status_bar_text":"#1f2328","ui_accent":"#3b6ea5","ui_border":"#c8cdd4","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#1f2328","ui_tool":"#2f5f8a","ui_warn":"#a87a1f"},"darkColors":{"background":"#0d0d12","banner_accent":"#b3a6ff","banner_border":"#232330","banner_dim":"#8a8699","banner_text":"#e8e6f2","banner_title":"#e8e6f2","completion_menu_bg":"#1a1a1f","input_rule":"#b3a6ff","prompt":"#e8e6f2","response_border":"#6e5ce6","session_border":"#232330","status_bar_bg":"#0c0c10","status_bar_text":"#e8e6f2","ui_accent":"#b3a6ff","ui_border":"#232330","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#e8e6f2","ui_tool":"#6e5ce6","ui_warn":"#fbbf24"},"darkName":"dark-obsidian","description":"Near-black with violet-gray light","energy":"balanced","gatewayDarkName":"theme-picker-dark-obsidian-dark","gatewayLightName":"theme-picker-dark-obsidian-light","label":"Obsidian Violet","lightColors":{"background":"#f8f9fa","banner_accent":"#3b6ea5","banner_border":"#c8cdd4","banner_dim":"#5a6270","banner_text":"#1f2328","banner_title":"#1f2328","completion_menu_bg":"#ffffff","input_rule":"#3b6ea5","prompt":"#1f2328","response_border":"#7a96b5","session_border":"#c8cdd4","status_bar_bg":"#e8eaed","status_bar_text":"#1f2328","ui_accent":"#3b6ea5","ui_border":"#c8cdd4","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#1f2328","ui_tool":"#2f5f8a","ui_warn":"#a87a1f"},"lightName":"light-porcelain","modeSupport":"dynamic","name":"dark-obsidian","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"cobalt","colors":{"background":"#fafafa","banner_accent":"#386ad5","banner_border":"#e5e5e6","banner_dim":"#6d6d72","banner_text":"#383a42","banner_title":"#383a42","completion_menu_bg":"#f0f0f0","input_rule":"#386ad5","prompt":"#383a42","response_border":"#386ad5","session_border":"#e5e5e6","status_bar_bg":"#f0f0f0","status_bar_text":"#383a42","ui_accent":"#386ad5","ui_border":"#e5e5e6","ui_error":"#cd4d42","ui_ok":"#489147","ui_text":"#383a42","ui_tool":"#2f5ab3","ui_warn":"#9a6a01"},"darkColors":{"background":"#282c34","banner_accent":"#61afef","banner_border":"#3e4451","banner_dim":"#90959e","banner_text":"#abb2bf","banner_title":"#abb2bf","completion_menu_bg":"#252830","input_rule":"#61afef","prompt":"#abb2bf","response_border":"#61afef","session_border":"#3e4451","status_bar_bg":"#252830","status_bar_text":"#abb2bf","ui_accent":"#61afef","ui_border":"#3e4451","ui_error":"#e06c75","ui_ok":"#98c379","ui_text":"#abb2bf","ui_tool":"#8ec7f5","ui_warn":"#e5c07b"},"darkName":"dark-one","description":"One Dark, Atom's default editor theme","energy":"balanced","gatewayDarkName":"theme-picker-dark-one-dark","gatewayLightName":"theme-picker-dark-one-light","label":"One","lightColors":{"background":"#fafafa","banner_accent":"#386ad5","banner_border":"#e5e5e6","banner_dim":"#6d6d72","banner_text":"#383a42","banner_title":"#383a42","completion_menu_bg":"#f0f0f0","input_rule":"#386ad5","prompt":"#383a42","response_border":"#386ad5","session_border":"#e5e5e6","status_bar_bg":"#f0f0f0","status_bar_text":"#383a42","ui_accent":"#386ad5","ui_border":"#e5e5e6","ui_error":"#cd4d42","ui_ok":"#489147","ui_text":"#383a42","ui_tool":"#2f5ab3","ui_warn":"#9a6a01"},"lightName":"light-one","modeSupport":"dynamic","name":"dark-one","pack":"studio","source":"user","typography":{"fontMono":"\"JetBrains Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Inter\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"gold","colors":{"background":"#FEFAF0","banner_accent":"#EFD292","banner_border":"#F0E3C6","banner_dim":"#7f7352","banner_text":"#4A4028","banner_title":"#4A4028","completion_menu_bg":"#FAF2DF","input_rule":"#A88A3E","prompt":"#4A4028","response_border":"#A88A3E","session_border":"#F0E3C6","shell_dollar":"#A88A3E","status_bar_bg":"#FAF2DF","status_bar_text":"#4A4028","ui_accent":"#EFD292","ui_border":"#F0E3C6","ui_error":"#BA6B65","ui_ok":"#6E8A5F","ui_text":"#4A4028","ui_tool":"#A88A3E","ui_warn":"#B5813A"},"darkColors":{"background":"#201C12","banner_accent":"#F0DCA4","banner_border":"#453D26","banner_dim":"#ADA286","banner_text":"#F7F0DF","banner_title":"#F7F0DF","completion_menu_bg":"#2A2517","input_rule":"#F0DCA4","prompt":"#F7F0DF","response_border":"#F0DCA4","session_border":"#453D26","shell_dollar":"#F7E9C4","status_bar_bg":"#2A2517","status_bar_text":"#F7F0DF","ui_accent":"#F0DCA4","ui_border":"#453D26","ui_error":"#DF918B","ui_ok":"#A9C39C","ui_text":"#F7F0DF","ui_tool":"#F7E9C4","ui_warn":"#E4BE7C"},"darkName":"dark-pastel-buttercup","description":"Buttercup — warm butter and cream, gentle as morning light","energy":"balanced","gatewayDarkName":"theme-picker-dark-pastel-buttercup-dark","gatewayLightName":"theme-picker-dark-pastel-buttercup-light","label":"Pastel Buttercup","lightColors":{"background":"#FEFAF0","banner_accent":"#EFD292","banner_border":"#F0E3C6","banner_dim":"#7f7352","banner_text":"#4A4028","banner_title":"#4A4028","completion_menu_bg":"#FAF2DF","input_rule":"#A88A3E","prompt":"#4A4028","response_border":"#A88A3E","session_border":"#F0E3C6","shell_dollar":"#A88A3E","status_bar_bg":"#FAF2DF","status_bar_text":"#4A4028","ui_accent":"#EFD292","ui_border":"#F0E3C6","ui_error":"#BA6B65","ui_ok":"#6E8A5F","ui_text":"#4A4028","ui_tool":"#A88A3E","ui_warn":"#B5813A"},"lightName":"light-pastel-buttercup","modeSupport":"dynamic","name":"dark-pastel-buttercup","pack":"retro","source":"user","typography":{"fontMono":"\"Courier Prime\", \"Courier New\", Courier, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"rose","colors":{"background":"#FDF3F8","banner_accent":"#E795BE","banner_border":"#F1D3E3","banner_dim":"#876878","banner_text":"#4A3341","banner_title":"#4A3341","completion_menu_bg":"#F8E7F0","input_rule":"#B85F8A","prompt":"#4A3341","response_border":"#B85F8A","session_border":"#F1D3E3","shell_dollar":"#B85F8A","status_bar_bg":"#F8E7F0","status_bar_text":"#4A3341","ui_accent":"#E795BE","ui_border":"#F1D3E3","ui_error":"#BE6E6C","ui_ok":"#6F9469","ui_text":"#4A3341","ui_tool":"#B85F8A","ui_warn":"#BD8A4A"},"darkColors":{"background":"#231A1F","banner_accent":"#F2ACC9","banner_border":"#46323E","banner_dim":"#A98EA0","banner_text":"#F6E6EE","banner_title":"#F6E6EE","completion_menu_bg":"#2C2128","input_rule":"#F2ACC9","prompt":"#F6E6EE","response_border":"#F2ACC9","session_border":"#46323E","shell_dollar":"#F7C6DB","status_bar_bg":"#2C2128","status_bar_text":"#F6E6EE","ui_accent":"#F2ACC9","ui_border":"#46323E","ui_error":"#E39293","ui_ok":"#A8C6A6","ui_text":"#F6E6EE","ui_tool":"#F7C6DB","ui_warn":"#E2B77E"},"darkName":"dark-pastel-cotton-candy","description":"Cotton candy — blush and lilac, soft as spun sugar","energy":"balanced","gatewayDarkName":"theme-picker-dark-pastel-cotton-candy-dark","gatewayLightName":"theme-picker-dark-pastel-cotton-candy-light","label":"Pastel Cotton Candy","lightColors":{"background":"#FDF3F8","banner_accent":"#E795BE","banner_border":"#F1D3E3","banner_dim":"#876878","banner_text":"#4A3341","banner_title":"#4A3341","completion_menu_bg":"#F8E7F0","input_rule":"#B85F8A","prompt":"#4A3341","response_border":"#B85F8A","session_border":"#F1D3E3","shell_dollar":"#B85F8A","status_bar_bg":"#F8E7F0","status_bar_text":"#4A3341","ui_accent":"#E795BE","ui_border":"#F1D3E3","ui_error":"#BE6E6C","ui_ok":"#6F9469","ui_text":"#4A3341","ui_tool":"#B85F8A","ui_warn":"#BD8A4A"},"lightName":"light-pastel-cotton-candy","modeSupport":"dynamic","name":"dark-pastel-cotton-candy","pack":"earth","source":"user","typography":{"fontMono":"\"Cascadia Mono\", Consolas, \"SF Mono\", monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Source Sans 3\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"teal","colors":{"background":"#F2FAF6","banner_accent":"#9CD3BA","banner_border":"#D8EAE1","banner_dim":"#5d786f","banner_text":"#2F463D","banner_title":"#2F463D","completion_menu_bg":"#E7F4EE","input_rule":"#4F8E74","prompt":"#2F463D","response_border":"#4F8E74","session_border":"#D8EAE1","shell_dollar":"#4F8E74","status_bar_bg":"#E7F4EE","status_bar_text":"#2F463D","ui_accent":"#9CD3BA","ui_border":"#D8EAE1","ui_error":"#BC7571","ui_ok":"#66956D","ui_text":"#2F463D","ui_tool":"#4F8E74","ui_warn":"#B98C50"},"darkColors":{"background":"#14201B","banner_accent":"#A9E0C6","banner_border":"#2E453C","banner_dim":"#8FA9A0","banner_text":"#E7F3ED","banner_title":"#E7F3ED","completion_menu_bg":"#1B2A24","input_rule":"#A9E0C6","prompt":"#E7F3ED","response_border":"#A9E0C6","session_border":"#2E453C","shell_dollar":"#C3EBD9","status_bar_bg":"#1B2A24","status_bar_text":"#E7F3ED","ui_accent":"#A9E0C6","ui_border":"#2E453C","ui_error":"#E0938E","ui_ok":"#A3C6A4","ui_text":"#E7F3ED","ui_tool":"#C3EBD9","ui_warn":"#E0BA85"},"darkName":"dark-pastel-mint-sorbet","description":"Mint sorbet — cool mint over clean porcelain","energy":"balanced","gatewayDarkName":"theme-picker-dark-pastel-mint-sorbet-dark","gatewayLightName":"theme-picker-dark-pastel-mint-sorbet-light","label":"Pastel Mint Sorbet","lightColors":{"background":"#F2FAF6","banner_accent":"#9CD3BA","banner_border":"#D8EAE1","banner_dim":"#5d786f","banner_text":"#2F463D","banner_title":"#2F463D","completion_menu_bg":"#E7F4EE","input_rule":"#4F8E74","prompt":"#2F463D","response_border":"#4F8E74","session_border":"#D8EAE1","shell_dollar":"#4F8E74","status_bar_bg":"#E7F4EE","status_bar_text":"#2F463D","ui_accent":"#9CD3BA","ui_border":"#D8EAE1","ui_error":"#BC7571","ui_ok":"#66956D","ui_text":"#2F463D","ui_tool":"#4F8E74","ui_warn":"#B98C50"},"lightName":"light-pastel-mint-sorbet","modeSupport":"dynamic","name":"dark-pastel-mint-sorbet","pack":"zen","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Inter\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"apricot","colors":{"background":"#FFF6F1","banner_accent":"#F0B694","banner_border":"#F3DFD2","banner_dim":"#886c5d","banner_text":"#4A362C","banner_title":"#4A362C","completion_menu_bg":"#FBEADF","input_rule":"#B0703F","prompt":"#4A362C","response_border":"#B0703F","session_border":"#F3DFD2","shell_dollar":"#B0703F","status_bar_bg":"#FBEADF","status_bar_text":"#4A362C","ui_accent":"#F0B694","ui_border":"#F3DFD2","ui_error":"#BA6A63","ui_ok":"#6E8A60","ui_text":"#4A362C","ui_tool":"#B0703F","ui_warn":"#B98C50"},"darkColors":{"background":"#231A15","banner_accent":"#F3C4A4","banner_border":"#46342A","banner_dim":"#AE9384","banner_text":"#F7EAE1","banner_title":"#F7EAE1","completion_menu_bg":"#2C221B","input_rule":"#F3C4A4","prompt":"#F7EAE1","response_border":"#F3C4A4","session_border":"#46342A","shell_dollar":"#F8D8C0","status_bar_bg":"#2C221B","status_bar_text":"#F7EAE1","ui_accent":"#F3C4A4","ui_border":"#46342A","ui_error":"#E09189","ui_ok":"#A7C29A","ui_text":"#F7EAE1","ui_tool":"#F8D8C0","ui_warn":"#E2B87C"},"darkName":"dark-pastel-peach-blossom","description":"Peach blossom — ripe peach and warm cream","energy":"balanced","gatewayDarkName":"theme-picker-dark-pastel-peach-blossom-dark","gatewayLightName":"theme-picker-dark-pastel-peach-blossom-light","label":"Pastel Peach Blossom","lightColors":{"background":"#FFF6F1","banner_accent":"#F0B694","banner_border":"#F3DFD2","banner_dim":"#886c5d","banner_text":"#4A362C","banner_title":"#4A362C","completion_menu_bg":"#FBEADF","input_rule":"#B0703F","prompt":"#4A362C","response_border":"#B0703F","session_border":"#F3DFD2","shell_dollar":"#B0703F","status_bar_bg":"#FBEADF","status_bar_text":"#4A362C","ui_accent":"#F0B694","ui_border":"#F3DFD2","ui_error":"#BA6A63","ui_ok":"#6E8A60","ui_text":"#4A362C","ui_tool":"#B0703F","ui_warn":"#B98C50"},"lightName":"light-pastel-peach-blossom","modeSupport":"dynamic","name":"dark-pastel-peach-blossom","pack":"zen","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Inter\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"cobalt","colors":{"background":"#F3F8FD","banner_accent":"#A9C6E6","banner_border":"#DAE7F3","banner_dim":"#5f748c","banner_text":"#2C3D4F","banner_title":"#2C3D4F","completion_menu_bg":"#E8F1FA","input_rule":"#5279A6","prompt":"#2C3D4F","response_border":"#5279A6","session_border":"#DAE7F3","shell_dollar":"#5279A6","status_bar_bg":"#E8F1FA","status_bar_text":"#2C3D4F","ui_accent":"#A9C6E6","ui_border":"#DAE7F3","ui_error":"#BC7276","ui_ok":"#6A9179","ui_text":"#2C3D4F","ui_tool":"#5279A6","ui_warn":"#B98C50"},"darkColors":{"background":"#151E27","banner_accent":"#B4D0EC","banner_border":"#2C3D4C","banner_dim":"#93A7BA","banner_text":"#E7EFF7","banner_title":"#E7EFF7","completion_menu_bg":"#1C2833","input_rule":"#B4D0EC","prompt":"#E7EFF7","response_border":"#B4D0EC","session_border":"#2C3D4C","shell_dollar":"#D0E3F6","status_bar_bg":"#1C2833","status_bar_text":"#E7EFF7","ui_accent":"#B4D0EC","ui_border":"#2C3D4C","ui_error":"#E0959A","ui_ok":"#A2C2AE","ui_text":"#E7EFF7","ui_tool":"#D0E3F6","ui_warn":"#E0B981"},"darkName":"dark-pastel-powder-blue","description":"Powder blue — calm sky over fresh snow","energy":"quiet","gatewayDarkName":"theme-picker-dark-pastel-powder-blue-dark","gatewayLightName":"theme-picker-dark-pastel-powder-blue-light","label":"Pastel Powder Blue","lightColors":{"background":"#F3F8FD","banner_accent":"#A9C6E6","banner_border":"#DAE7F3","banner_dim":"#5f748c","banner_text":"#2C3D4F","banner_title":"#2C3D4F","completion_menu_bg":"#E8F1FA","input_rule":"#5279A6","prompt":"#2C3D4F","response_border":"#5279A6","session_border":"#DAE7F3","shell_dollar":"#5279A6","status_bar_bg":"#E8F1FA","status_bar_text":"#2C3D4F","ui_accent":"#A9C6E6","ui_border":"#DAE7F3","ui_error":"#BC7276","ui_ok":"#6A9179","ui_text":"#2C3D4F","ui_tool":"#5279A6","ui_warn":"#B98C50"},"lightName":"light-pastel-powder-blue","modeSupport":"dynamic","name":"dark-pastel-powder-blue","pack":"zen","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Inter\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"violet","colors":{"background":"#f6eff7","banner_accent":"#7d4a96","banner_border":"#dccce2","banner_dim":"#6d5280","banner_text":"#33203f","banner_title":"#33203f","completion_menu_bg":"#ffffff","input_rule":"#7d4a96","prompt":"#33203f","response_border":"#a06ab8","session_border":"#dccce2","status_bar_bg":"#eae0ee","status_bar_text":"#33203f","ui_accent":"#7d4a96","ui_border":"#dccce2","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#33203f","ui_tool":"#6a3f82","ui_warn":"#a87a1f"},"darkColors":{"background":"#1a0f2e","banner_accent":"#a56ae0","banner_border":"#2f1f4a","banner_dim":"#9a8ab5","banner_text":"#f0e8f8","banner_title":"#f0e8f8","completion_menu_bg":"#251841","input_rule":"#a56ae0","prompt":"#f0e8f8","response_border":"#7b2d8e","session_border":"#2f1f4a","status_bar_bg":"#150c26","status_bar_text":"#f0e8f8","ui_accent":"#a56ae0","ui_border":"#2f1f4a","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#f0e8f8","ui_tool":"#8b4fc8","ui_warn":"#fbbf24"},"darkName":"dark-plum","description":"Deep royal purple with orchid","energy":"vivid","gatewayDarkName":"theme-picker-dark-plum-dark","gatewayLightName":"theme-picker-dark-plum-light","label":"Plum","lightColors":{"background":"#f6eff7","banner_accent":"#7d4a96","banner_border":"#dccce2","banner_dim":"#6d5280","banner_text":"#33203f","banner_title":"#33203f","completion_menu_bg":"#ffffff","input_rule":"#7d4a96","prompt":"#33203f","response_border":"#a06ab8","session_border":"#dccce2","status_bar_bg":"#eae0ee","status_bar_text":"#33203f","ui_accent":"#7d4a96","ui_border":"#dccce2","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#33203f","ui_tool":"#6a3f82","ui_warn":"#a87a1f"},"lightName":"light-grape","modeSupport":"dynamic","name":"dark-plum","pack":"cyberpunk","source":"user","typography":{"fontMono":"\"Fira Code\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Space Grotesk\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"persimmon","colors":{"background":"#faf4ed","banner_accent":"#9b5e5b","banner_border":"#f2e9e1","banner_dim":"#6f6c87","banner_text":"#575279","banner_title":"#575279","completion_menu_bg":"#f0eae4","input_rule":"#9b5e5b","prompt":"#575279","response_border":"#9b5e5b","session_border":"#f2e9e1","status_bar_bg":"#f0eae4","status_bar_text":"#575279","ui_accent":"#9b5e5b","ui_border":"#f2e9e1","ui_error":"#a2596e","ui_ok":"#4d858f","ui_text":"#575279","ui_tool":"#7e4a48","ui_warn":"#ac6865"},"darkColors":{"background":"#191724","banner_accent":"#ebbcba","banner_border":"#26233a","banner_dim":"#908caa","banner_text":"#e0def4","banner_title":"#e0def4","completion_menu_bg":"#171521","input_rule":"#ebbcba","prompt":"#e0def4","response_border":"#ebbcba","session_border":"#26233a","status_bar_bg":"#171521","status_bar_text":"#e0def4","ui_accent":"#ebbcba","ui_border":"#26233a","ui_error":"#eb6f92","ui_ok":"#9ccfd8","ui_text":"#e0def4","ui_tool":"#f2cfcd","ui_warn":"#f6c177"},"darkName":"dark-rosepine","description":"Rosé Pine, rose-tinted dusk","energy":"quiet","gatewayDarkName":"theme-picker-dark-rosepine-dark","gatewayLightName":"theme-picker-dark-rosepine-light","label":"Rosepine","lightColors":{"background":"#faf4ed","banner_accent":"#9b5e5b","banner_border":"#f2e9e1","banner_dim":"#6f6c87","banner_text":"#575279","banner_title":"#575279","completion_menu_bg":"#f0eae4","input_rule":"#9b5e5b","prompt":"#575279","response_border":"#9b5e5b","session_border":"#f2e9e1","status_bar_bg":"#f0eae4","status_bar_text":"#575279","ui_accent":"#9b5e5b","ui_border":"#f2e9e1","ui_error":"#a2596e","ui_ok":"#4d858f","ui_text":"#575279","ui_tool":"#7e4a48","ui_warn":"#ac6865"},"lightName":"light-rosepine","modeSupport":"dynamic","name":"dark-rosepine","pack":"zen","source":"user","typography":{"fontMono":"\"JetBrains Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Inter\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"fern","colors":{"background":"#f0f4ea","banner_accent":"#52703a","banner_border":"#d2dcc4","banner_dim":"#627054","banner_text":"#2c3a26","banner_title":"#2c3a26","completion_menu_bg":"#ffffff","input_rule":"#52703a","prompt":"#2c3a26","response_border":"#7a9658","session_border":"#d2dcc4","status_bar_bg":"#e2e9d8","status_bar_text":"#2c3a26","ui_accent":"#52703a","ui_border":"#d2dcc4","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#2c3a26","ui_tool":"#4a6634","ui_warn":"#a87a1f"},"darkColors":{"background":"#141812","banner_accent":"#8fae6a","banner_border":"#2a3223","banner_dim":"#7d8a70","banner_text":"#f5f2ec","banner_title":"#f5f2ec","completion_menu_bg":"#121611","input_rule":"#8fae6a","prompt":"#f5f2ec","response_border":"#8fae6a","session_border":"#2a3223","status_bar_bg":"#121611","status_bar_text":"#f5f2ec","ui_accent":"#8fae6a","ui_border":"#2a3223","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#f5f2ec","ui_tool":"#b3cc8f","ui_warn":"#fbbf24"},"darkName":"dark-sage","description":"Dark sage, olive on near-black","energy":"balanced","gatewayDarkName":"theme-picker-dark-sage-dark","gatewayLightName":"theme-picker-dark-sage-light","label":"Sage","lightColors":{"background":"#f0f4ea","banner_accent":"#52703a","banner_border":"#d2dcc4","banner_dim":"#627054","banner_text":"#2c3a26","banner_title":"#2c3a26","completion_menu_bg":"#ffffff","input_rule":"#52703a","prompt":"#2c3a26","response_border":"#7a9658","session_border":"#d2dcc4","status_bar_bg":"#e2e9d8","status_bar_text":"#2c3a26","ui_accent":"#52703a","ui_border":"#d2dcc4","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#2c3a26","ui_tool":"#4a6634","ui_warn":"#a87a1f"},"lightName":"light-sage","modeSupport":"dynamic","name":"dark-sage","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"cobalt","colors":{"background":"#fdf6e3","banner_accent":"#2075b0","banner_border":"#eee8d5","banner_dim":"#647072","banner_text":"#4d6167","banner_title":"#4d6167","completion_menu_bg":"#f3ecda","input_rule":"#2075b0","prompt":"#4d6167","response_border":"#2075b0","session_border":"#eee8d5","status_bar_bg":"#f3ecda","status_bar_text":"#4d6167","ui_accent":"#2075b0","ui_border":"#eee8d5","ui_error":"#9f3429","ui_ok":"#4f6e00","ui_text":"#4d6167","ui_tool":"#1a5e8a","ui_warn":"#6e5800"},"darkColors":{"background":"#002b36","banner_accent":"#3794d6","banner_border":"#073642","banner_dim":"#7e9097","banner_text":"#9ca9a9","banner_title":"#9ca9a9","completion_menu_bg":"#002832","input_rule":"#3794d6","prompt":"#9ca9a9","response_border":"#3794d6","session_border":"#073642","status_bar_bg":"#002832","status_bar_text":"#9ca9a9","ui_accent":"#3794d6","ui_border":"#073642","ui_error":"#dc322f","ui_ok":"#859900","ui_text":"#9ca9a9","ui_tool":"#6db3e8","ui_warn":"#b58900"},"darkName":"dark-solarized","description":"Solarized dark, teal-black with cyan blue","energy":"balanced","gatewayDarkName":"theme-picker-dark-solarized-dark","gatewayLightName":"theme-picker-dark-solarized-light","label":"Solarized","lightColors":{"background":"#fdf6e3","banner_accent":"#2075b0","banner_border":"#eee8d5","banner_dim":"#647072","banner_text":"#4d6167","banner_title":"#4d6167","completion_menu_bg":"#f3ecda","input_rule":"#2075b0","prompt":"#4d6167","response_border":"#2075b0","session_border":"#eee8d5","status_bar_bg":"#f3ecda","status_bar_text":"#4d6167","ui_accent":"#2075b0","ui_border":"#eee8d5","ui_error":"#9f3429","ui_ok":"#4f6e00","ui_text":"#4d6167","ui_tool":"#1a5e8a","ui_warn":"#6e5800"},"lightName":"light-solarized","modeSupport":"dynamic","name":"dark-solarized","pack":"studio","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"indigo","colors":{"background":"#e1e2e7","banner_accent":"#235fb1","banner_border":"#c4c8da","banner_dim":"#565a6e","banner_text":"#343b58","banner_title":"#343b58","completion_menu_bg":"#d8d9de","input_rule":"#235fb1","prompt":"#343b58","response_border":"#235fb1","session_border":"#c4c8da","status_bar_bg":"#d8d9de","status_bar_text":"#343b58","ui_accent":"#235fb1","ui_border":"#c4c8da","ui_error":"#af3a46","ui_ok":"#2a6334","ui_text":"#343b58","ui_tool":"#1c4f8f","ui_warn":"#7b5519"},"darkColors":{"background":"#1a1b26","banner_accent":"#7aa2f7","banner_border":"#2f334d","banner_dim":"#7f85a5","banner_text":"#c0caf5","banner_title":"#c0caf5","completion_menu_bg":"#181923","input_rule":"#7aa2f7","prompt":"#c0caf5","response_border":"#7aa2f7","session_border":"#2f334d","status_bar_bg":"#181923","status_bar_text":"#c0caf5","ui_accent":"#7aa2f7","ui_border":"#2f334d","ui_error":"#f7768e","ui_ok":"#9ece6a","ui_text":"#c0caf5","ui_tool":"#a9c2fb","ui_warn":"#e0af68"},"darkName":"dark-tokyo-night","description":"Tokyo Night, blue-purple dusk","energy":"balanced","gatewayDarkName":"theme-picker-dark-tokyo-night-dark","gatewayLightName":"theme-picker-dark-tokyo-night-light","label":"Tokyo Night","lightColors":{"background":"#e1e2e7","banner_accent":"#235fb1","banner_border":"#c4c8da","banner_dim":"#565a6e","banner_text":"#343b58","banner_title":"#343b58","completion_menu_bg":"#d8d9de","input_rule":"#235fb1","prompt":"#343b58","response_border":"#235fb1","session_border":"#c4c8da","status_bar_bg":"#d8d9de","status_bar_text":"#343b58","ui_accent":"#235fb1","ui_border":"#c4c8da","ui_error":"#af3a46","ui_ok":"#2a6334","ui_text":"#343b58","ui_tool":"#1c4f8f","ui_warn":"#7b5519"},"lightName":"light-tokyo-day","modeSupport":"dynamic","name":"dark-tokyo-night","pack":"core","source":"user","typography":{"fontMono":"\"JetBrains Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"gold","colors":{"background":"#faf5ea","banner_accent":"#8a6a2f","banner_border":"#e3d9c2","banner_dim":"#7a6f58","banner_text":"#3c3323","banner_title":"#3c3323","completion_menu_bg":"#ffffff","input_rule":"#8a6a2f","prompt":"#3c3323","response_border":"#b0925a","session_border":"#e3d9c2","status_bar_bg":"#f0e8d2","status_bar_text":"#3c3323","ui_accent":"#8a6a2f","ui_border":"#e3d9c2","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#3c3323","ui_tool":"#785e2a","ui_warn":"#a87a1f"},"darkColors":{"background":"#1c1711","banner_accent":"#d9a83c","banner_border":"#352b1c","banner_dim":"#9a8a6a","banner_text":"#f5f2ec","banner_title":"#f5f2ec","completion_menu_bg":"#1a1510","input_rule":"#d9a83c","prompt":"#f5f2ec","response_border":"#d9a83c","session_border":"#352b1c","status_bar_bg":"#1a1510","status_bar_text":"#f5f2ec","ui_accent":"#d9a83c","ui_border":"#352b1c","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#f5f2ec","ui_tool":"#e8c06a","ui_warn":"#fbbf24"},"darkName":"dark-vanilla","description":"Dark vanilla, honey on warm dark","energy":"balanced","gatewayDarkName":"theme-picker-dark-vanilla-dark","gatewayLightName":"theme-picker-dark-vanilla-light","label":"Vanilla","lightColors":{"background":"#faf5ea","banner_accent":"#8a6a2f","banner_border":"#e3d9c2","banner_dim":"#7a6f58","banner_text":"#3c3323","banner_title":"#3c3323","completion_menu_bg":"#ffffff","input_rule":"#8a6a2f","prompt":"#3c3323","response_border":"#b0925a","session_border":"#e3d9c2","status_bar_bg":"#f0e8d2","status_bar_text":"#3c3323","ui_accent":"#8a6a2f","ui_border":"#e3d9c2","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#3c3323","ui_tool":"#785e2a","ui_warn":"#a87a1f"},"lightName":"light-vanilla","modeSupport":"dynamic","name":"dark-vanilla","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"cobalt","colors":{"background":"#ffffff","banner_accent":"#0066b8","banner_border":"#e5e5e5","banner_dim":"#6a6a6a","banner_text":"#333333","banner_title":"#333333","completion_menu_bg":"#f5f5f5","input_rule":"#0066b8","prompt":"#333333","response_border":"#0066b8","session_border":"#e5e5e5","status_bar_bg":"#f5f5f5","status_bar_text":"#333333","ui_accent":"#0066b8","ui_border":"#e5e5e5","ui_error":"#b82c2c","ui_ok":"#007300","ui_text":"#333333","ui_tool":"#00539a","ui_warn":"#614b1e"},"darkColors":{"background":"#1e1e1e","banner_accent":"#298fd4","banner_border":"#3a3a3a","banner_dim":"#8a8a8a","banner_text":"#d4d4d4","banner_title":"#d4d4d4","completion_menu_bg":"#1c1c1c","input_rule":"#298fd4","prompt":"#d4d4d4","response_border":"#298fd4","session_border":"#3a3a3a","status_bar_bg":"#1c1c1c","status_bar_text":"#d4d4d4","ui_accent":"#298fd4","ui_border":"#3a3a3a","ui_error":"#f48771","ui_ok":"#4ec9b0","ui_text":"#d4d4d4","ui_tool":"#4fa8e0","ui_warn":"#dcdcaa"},"darkName":"dark-vscode","description":"VSCode Dark+, the most-used editor default","energy":"balanced","gatewayDarkName":"theme-picker-dark-vscode-dark","gatewayLightName":"theme-picker-dark-vscode-light","label":"Vscode","lightColors":{"background":"#ffffff","banner_accent":"#0066b8","banner_border":"#e5e5e5","banner_dim":"#6a6a6a","banner_text":"#333333","banner_title":"#333333","completion_menu_bg":"#f5f5f5","input_rule":"#0066b8","prompt":"#333333","response_border":"#0066b8","session_border":"#e5e5e5","status_bar_bg":"#f5f5f5","status_bar_text":"#333333","ui_accent":"#0066b8","ui_border":"#e5e5e5","ui_error":"#b82c2c","ui_ok":"#007300","ui_text":"#333333","ui_tool":"#00539a","ui_warn":"#614b1e"},"lightName":"light-vscode","modeSupport":"dynamic","name":"dark-vscode","pack":"studio","source":"user","typography":{"fontMono":"\"Cascadia Mono\", Consolas, \"SF Mono\", monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"teal","colors":{"background":"#F3F8FA","banner_accent":"#0C707D","banner_border":"#C8D3D8","banner_dim":"#5C6565","banner_text":"#1D2626","banner_title":"#1D2626","completion_menu_bg":"#DAE5EA","completion_menu_current_bg":"#CFE0E6","completion_menu_meta_bg":"#DAE5EA","input_rule":"#0C707D","prompt":"#1D2626","response_border":"#0C707D","session_border":"#C8D3D8","session_label":"#055E63","shell_dollar":"#055E63","status_bar_bg":"#E5EFF3","status_bar_critical":"#A5263D","status_bar_good":"#0B6F50","status_bar_text":"#1D2626","status_bar_warn":"#816512","ui_accent":"#0C707D","ui_border":"#C8D3D8","ui_error":"#A5263D","ui_ok":"#0B6F50","ui_text":"#1D2626","ui_tool":"#055E63","ui_warn":"#816512"},"darkColors":{"background":"#0a1a20","banner_accent":"#3098a8","banner_border":"#206880","banner_dim":"#598798","banner_text":"#c0e8e8","banner_title":"#50c8d0","completion_menu_bg":"#0a1a20","input_rule":"#3098a8","prompt":"#c0e8e8","response_border":"#50c8d0","session_border":"#1a4858","shell_dollar":"#50c8d0","status_bar_bg":"#061014","status_bar_text":"#80b0b0","ui_accent":"#3098a8","ui_border":"#206880","ui_error":"#d05060","ui_ok":"#50d0a0","ui_text":"#c0e8e8","ui_tool":"#50c8d0","ui_warn":"#d0a840"},"darkName":"deep-ocean","derivedLight":true,"description":"Abyssal trench — darkest teal, bioluminescent blue-green, and pale sea-foam highlights","energy":"balanced","gatewayDarkName":"theme-picker-deep-ocean-dark","gatewayLightName":"theme-picker-deep-ocean-light","label":"Deep Ocean","lightColors":{"background":"#F3F8FA","banner_accent":"#0C707D","banner_border":"#C8D3D8","banner_dim":"#5C6565","banner_text":"#1D2626","banner_title":"#1D2626","completion_menu_bg":"#DAE5EA","completion_menu_current_bg":"#CFE0E6","completion_menu_meta_bg":"#DAE5EA","input_rule":"#0C707D","prompt":"#1D2626","response_border":"#0C707D","session_border":"#C8D3D8","session_label":"#055E63","shell_dollar":"#055E63","status_bar_bg":"#E5EFF3","status_bar_critical":"#A5263D","status_bar_good":"#0B6F50","status_bar_text":"#1D2626","status_bar_warn":"#816512","ui_accent":"#0C707D","ui_border":"#C8D3D8","ui_error":"#A5263D","ui_ok":"#0B6F50","ui_text":"#1D2626","ui_tool":"#055E63","ui_warn":"#816512"},"lightName":null,"modeSupport":"dynamic","name":"deep-ocean","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"violet","colors":{"background":"#FAF5F6","banner_accent":"#675796","banner_border":"#D9CDD0","banner_dim":"#656169","banner_text":"#262329","banner_title":"#262329","completion_menu_bg":"#EBDFE2","completion_menu_current_bg":"#E9D7DC","completion_menu_meta_bg":"#EBDFE2","input_rule":"#675796","prompt":"#262329","response_border":"#675796","session_border":"#D9CDD0","session_label":"#41507E","shell_dollar":"#41507E","status_bar_bg":"#F4EAEC","status_bar_critical":"#914141","status_bar_good":"#3B6B3C","status_bar_text":"#262329","status_bar_warn":"#776838","ui_accent":"#675796","ui_border":"#D9CDD0","ui_error":"#914141","ui_ok":"#3B6B3C","ui_text":"#262329","ui_tool":"#41507E","ui_warn":"#776838"},"darkColors":{"background":"#000000","banner_accent":"#7060a0","banner_border":"#3a3050","banner_dim":"#796f94","banner_text":"#b0a0c0","banner_title":"#9080c0","completion_menu_bg":"#050508","input_rule":"#3a3050","prompt":"#b0a0c0","response_border":"#7060a0","session_border":"#2a2040","shell_dollar":"#6070a0","status_bar_bg":"#000000","status_bar_text":"#807090","ui_accent":"#7060a0","ui_border":"#3a3050","ui_error":"#904040","ui_ok":"#508050","ui_text":"#b0a0c0","ui_tool":"#6070a0","ui_warn":"#908050"},"darkName":"deep-void","derivedLight":true,"description":"True AMOLED black with barely-there violet undertones — the darkest readable theme possible","energy":"balanced","gatewayDarkName":"theme-picker-deep-void-dark","gatewayLightName":"theme-picker-deep-void-light","label":"Deep Void","lightColors":{"background":"#FAF5F6","banner_accent":"#675796","banner_border":"#D9CDD0","banner_dim":"#656169","banner_text":"#262329","banner_title":"#262329","completion_menu_bg":"#EBDFE2","completion_menu_current_bg":"#E9D7DC","completion_menu_meta_bg":"#EBDFE2","input_rule":"#675796","prompt":"#262329","response_border":"#675796","session_border":"#D9CDD0","session_label":"#41507E","shell_dollar":"#41507E","status_bar_bg":"#F4EAEC","status_bar_critical":"#914141","status_bar_good":"#3B6B3C","status_bar_text":"#262329","status_bar_warn":"#776838","ui_accent":"#675796","ui_border":"#D9CDD0","ui_error":"#914141","ui_ok":"#3B6B3C","ui_text":"#262329","ui_tool":"#41507E","ui_warn":"#776838"},"lightName":null,"modeSupport":"dynamic","name":"deep-void","pack":"noir","source":"user","typography":{"fontMono":"\"Source Code Pro\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"gold","colors":{"background":"#FAF6F3","banner_accent":"#805C10","banner_border":"#D7CFC8","banner_dim":"#68625C","banner_text":"#28231E","banner_title":"#28231E","completion_menu_bg":"#EAE1D9","completion_menu_current_bg":"#E6DACF","completion_menu_meta_bg":"#EAE1D9","input_rule":"#805C10","prompt":"#28231E","response_border":"#805C10","session_border":"#D7CFC8","session_label":"#085F5F","shell_dollar":"#085F5F","status_bar_bg":"#F2EBE5","status_bar_critical":"#AA0B53","status_bar_good":"#0A7037","status_bar_text":"#28231E","status_bar_warn":"#88610A","ui_accent":"#805C10","ui_border":"#D7CFC8","ui_error":"#AA0B53","ui_ok":"#0A7037","ui_text":"#28231E","ui_tool":"#085F5F","ui_warn":"#88610A"},"darkColors":{"background":"#14100c","banner_accent":"#ffb800","banner_border":"#ff4088","banner_dim":"#8f7765","banner_text":"#e8d8c8","banner_title":"#00e8e8","completion_menu_bg":"#14100c","input_rule":"#ffb800","prompt":"#e8d8c8","response_border":"#00e8e8","session_border":"#443020","shell_dollar":"#00e8e8","status_bar_bg":"#0a0804","status_bar_text":"#a89080","ui_accent":"#ffb800","ui_border":"#ff4088","ui_error":"#ff4088","ui_ok":"#40e880","ui_text":"#e8d8c8","ui_tool":"#00e8e8","ui_warn":"#ffb800"},"darkName":"desert-neon","derivedLight":true,"description":"Vegas motel sign at 3am — hot turquoise, flamingo pink, and desert gold on baked black","energy":"vivid","gatewayDarkName":"theme-picker-desert-neon-dark","gatewayLightName":"theme-picker-desert-neon-light","label":"Desert Neon","lightColors":{"background":"#FAF6F3","banner_accent":"#805C10","banner_border":"#D7CFC8","banner_dim":"#68625C","banner_text":"#28231E","banner_title":"#28231E","completion_menu_bg":"#EAE1D9","completion_menu_current_bg":"#E6DACF","completion_menu_meta_bg":"#EAE1D9","input_rule":"#805C10","prompt":"#28231E","response_border":"#805C10","session_border":"#D7CFC8","session_label":"#085F5F","shell_dollar":"#085F5F","status_bar_bg":"#F2EBE5","status_bar_critical":"#AA0B53","status_bar_good":"#0A7037","status_bar_text":"#28231E","status_bar_warn":"#88610A","ui_accent":"#805C10","ui_border":"#D7CFC8","ui_error":"#AA0B53","ui_ok":"#0A7037","ui_text":"#28231E","ui_tool":"#085F5F","ui_warn":"#88610A"},"lightName":null,"modeSupport":"dynamic","name":"desert-neon","pack":"cyberpunk","source":"user","typography":{"fontMono":"\"Fira Code\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Space Grotesk\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"persimmon","colors":{"background":"#FBF5F5","banner_accent":"#AC3031","banner_border":"#DACDCD","banner_dim":"#68625C","banner_text":"#28231E","banner_title":"#28231E","completion_menu_bg":"#ECDFDF","completion_menu_current_bg":"#E9D7D7","completion_menu_meta_bg":"#ECDFDF","input_rule":"#AC3031","prompt":"#28231E","response_border":"#AC3031","session_border":"#DACDCD","session_label":"#645005","shell_dollar":"#645005","status_bar_bg":"#F5EAEA","status_bar_critical":"#AF0F18","status_bar_good":"#1C7021","status_bar_text":"#28231E","status_bar_warn":"#7F6603","ui_accent":"#AC3031","ui_border":"#DACDCD","ui_error":"#AF0F18","ui_ok":"#1C7021","ui_text":"#28231E","ui_tool":"#645005","ui_warn":"#7F6603"},"darkColors":{"background":"#141010","banner_accent":"#d04040","banner_border":"#b83030","banner_dim":"#a56d6c","banner_text":"#e0d0c0","banner_title":"#f0c840","completion_menu_bg":"#141010","input_rule":"#d04040","prompt":"#e0d0c0","response_border":"#f0c840","session_border":"#582828","shell_dollar":"#f0c840","status_bar_bg":"#0a0808","status_bar_text":"#a08070","ui_accent":"#d04040","ui_border":"#b83030","ui_error":"#e03030","ui_ok":"#50a050","ui_text":"#e0d0c0","ui_tool":"#f0c840","ui_warn":"#f0c840"},"darkName":"dragon-blood","derivedLight":true,"description":"Ancient wyrm — dark crimson, molten gold, and charcoal black, forged in fire","energy":"vivid","gatewayDarkName":"theme-picker-dragon-blood-dark","gatewayLightName":"theme-picker-dragon-blood-light","label":"Dragon Blood","lightColors":{"background":"#FBF5F5","banner_accent":"#AC3031","banner_border":"#DACDCD","banner_dim":"#68625C","banner_text":"#28231E","banner_title":"#28231E","completion_menu_bg":"#ECDFDF","completion_menu_current_bg":"#E9D7D7","completion_menu_meta_bg":"#ECDFDF","input_rule":"#AC3031","prompt":"#28231E","response_border":"#AC3031","session_border":"#DACDCD","session_label":"#645005","shell_dollar":"#645005","status_bar_bg":"#F5EAEA","status_bar_critical":"#AF0F18","status_bar_good":"#1C7021","status_bar_text":"#28231E","status_bar_warn":"#7F6603","ui_accent":"#AC3031","ui_border":"#DACDCD","ui_error":"#AF0F18","ui_ok":"#1C7021","ui_text":"#28231E","ui_tool":"#645005","ui_warn":"#7F6603"},"lightName":null,"modeSupport":"dynamic","name":"dragon-blood","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"rose","colors":{"background":"#FAF5F8","banner_accent":"#805464","banner_border":"#D8CDD3","banner_dim":"#696165","banner_text":"#292225","banner_title":"#292225","completion_menu_bg":"#EADFE5","completion_menu_current_bg":"#E7D7DF","completion_menu_meta_bg":"#EADFE5","input_rule":"#805464","prompt":"#292225","response_border":"#805464","session_border":"#D8CDD3","session_label":"#3C556D","shell_dollar":"#3C556D","status_bar_bg":"#F3EAEE","status_bar_critical":"#924042","status_bar_good":"#3C694D","status_bar_text":"#292225","status_bar_warn":"#81642C","ui_accent":"#805464","ui_border":"#D8CDD3","ui_error":"#924042","ui_ok":"#3C694D","ui_text":"#292225","ui_tool":"#3C556D","ui_warn":"#81642C"},"darkColors":{"background":"#1c181a","banner_accent":"#b88898","banner_border":"#a87088","banner_dim":"#8f7c85","banner_text":"#d8d0d4","banner_title":"#d0a0b8","completion_menu_bg":"#1c181a","input_rule":"#b88898","prompt":"#d8d0d4","response_border":"#d0a0b8","session_border":"#483840","shell_dollar":"#88a0b8","status_bar_bg":"#120e10","status_bar_text":"#988890","ui_accent":"#b88898","ui_border":"#a87088","ui_error":"#c87070","ui_ok":"#88b898","ui_text":"#d8d0d4","ui_tool":"#88a0b8","ui_warn":"#c8a870"},"darkName":"dusty-rose","derivedLight":true,"description":"Antique velvet — muted rose, dusty mauve, and faded sage on warm charcoal","energy":"balanced","gatewayDarkName":"theme-picker-dusty-rose-dark","gatewayLightName":"theme-picker-dusty-rose-light","label":"Dusty Rose","lightColors":{"background":"#FAF5F8","banner_accent":"#805464","banner_border":"#D8CDD3","banner_dim":"#696165","banner_text":"#292225","banner_title":"#292225","completion_menu_bg":"#EADFE5","completion_menu_current_bg":"#E7D7DF","completion_menu_meta_bg":"#EADFE5","input_rule":"#805464","prompt":"#292225","response_border":"#805464","session_border":"#D8CDD3","session_label":"#3C556D","shell_dollar":"#3C556D","status_bar_bg":"#F3EAEE","status_bar_critical":"#924042","status_bar_good":"#3C694D","status_bar_text":"#292225","status_bar_warn":"#81642C","ui_accent":"#805464","ui_border":"#D8CDD3","ui_error":"#924042","ui_ok":"#3C694D","ui_text":"#292225","ui_tool":"#3C556D","ui_warn":"#81642C"},"lightName":null,"modeSupport":"dynamic","name":"dusty-rose","pack":"earth","source":"user","typography":{"fontMono":"\"Cascadia Mono\", Consolas, \"SF Mono\", monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Source Sans 3\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"violet","colors":{"background":"#F6F6FB","banner_accent":"#6A588C","banner_border":"#D0D0DA","banner_dim":"#62626A","banner_text":"#23232A","banner_title":"#23232A","completion_menu_bg":"#E2E2EC","completion_menu_current_bg":"#DBDBE9","completion_menu_meta_bg":"#E2E2EC","input_rule":"#6A588C","prompt":"#23232A","response_border":"#6A588C","session_border":"#D0D0DA","session_label":"#3D5377","shell_dollar":"#3D5377","status_bar_bg":"#ECECF5","status_bar_critical":"#8F4344","status_bar_good":"#3D6A3E","status_bar_text":"#23232A","status_bar_warn":"#81642C","ui_accent":"#6A588C","ui_border":"#D0D0DA","ui_error":"#8F4344","ui_ok":"#3D6A3E","ui_text":"#23232A","ui_tool":"#3D5377","ui_warn":"#81642C"},"darkColors":{"background":"#18181a","banner_accent":"#9a88c0","banner_border":"#6a5a8a","banner_dim":"#857ba0","banner_text":"#d0d0d8","banner_title":"#c8b8e8","completion_menu_bg":"#18181a","input_rule":"#9a88c0","prompt":"#d0d0d8","response_border":"#c8b8e8","session_border":"#3a3050","shell_dollar":"#7890b8","status_bar_bg":"#101012","status_bar_text":"#9898a0","ui_accent":"#9a88c0","ui_border":"#6a5a8a","ui_error":"#b86868","ui_ok":"#78a878","ui_text":"#d0d0d8","ui_tool":"#7890b8","ui_warn":"#c8a870"},"darkName":"eclipse","derivedLight":true,"description":"Total solar eclipse — charcoal field with a corona ring of soft lilac and electric white","energy":"balanced","gatewayDarkName":"theme-picker-eclipse-dark","gatewayLightName":"theme-picker-eclipse-light","label":"Eclipse","lightColors":{"background":"#F6F6FB","banner_accent":"#6A588C","banner_border":"#D0D0DA","banner_dim":"#62626A","banner_text":"#23232A","banner_title":"#23232A","completion_menu_bg":"#E2E2EC","completion_menu_current_bg":"#DBDBE9","completion_menu_meta_bg":"#E2E2EC","input_rule":"#6A588C","prompt":"#23232A","response_border":"#6A588C","session_border":"#D0D0DA","session_label":"#3D5377","shell_dollar":"#3D5377","status_bar_bg":"#ECECF5","status_bar_critical":"#8F4344","status_bar_good":"#3D6A3E","status_bar_text":"#23232A","status_bar_warn":"#81642C","ui_accent":"#6A588C","ui_border":"#D0D0DA","ui_error":"#8F4344","ui_ok":"#3D6A3E","ui_text":"#23232A","ui_tool":"#3D5377","ui_warn":"#81642C"},"lightName":null,"modeSupport":"dynamic","name":"eclipse","pack":"noir","source":"user","typography":{"fontMono":"\"Source Code Pro\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"lemon","colors":{"background":"#F3F8F6","banner_accent":"#746301","banner_border":"#C9D4CF","banner_dim":"#5D6561","banner_text":"#1F2622","banner_title":"#1F2622","completion_menu_bg":"#DBE6E1","completion_menu_current_bg":"#D0E1DA","completion_menu_meta_bg":"#DBE6E1","input_rule":"#746301","prompt":"#1F2622","response_border":"#746301","session_border":"#C9D4CF","session_label":"#0D6241","shell_dollar":"#0D6241","status_bar_bg":"#E6F0EB","status_bar_critical":"#9E3337","status_bar_good":"#046F49","status_bar_text":"#1F2622","status_bar_warn":"#7A680D","ui_accent":"#746301","ui_border":"#C9D4CF","ui_error":"#9E3337","ui_ok":"#046F49","ui_text":"#1F2622","ui_tool":"#0D6241","ui_warn":"#7A680D"},"darkColors":{"background":"#0e1814","banner_accent":"#c8b040","banner_border":"#388060","banner_dim":"#658774","banner_text":"#c0e0d0","banner_title":"#60d8a0","completion_menu_bg":"#0e1814","input_rule":"#c8b040","prompt":"#c0e0d0","response_border":"#60d8a0","session_border":"#284838","shell_dollar":"#60d8a0","status_bar_bg":"#08100c","status_bar_text":"#80a090","ui_accent":"#c8b040","ui_border":"#388060","ui_error":"#d06060","ui_ok":"#60d8a0","ui_text":"#c0e0d0","ui_tool":"#60d8a0","ui_warn":"#c8b040"},"darkName":"enchanted-forest","derivedLight":true,"description":"Feywild glade — deep viridian, bioluminescent teal, pale gold motes on woodland shadow","energy":"balanced","gatewayDarkName":"theme-picker-enchanted-forest-dark","gatewayLightName":"theme-picker-enchanted-forest-light","label":"Enchanted Forest","lightColors":{"background":"#F3F8F6","banner_accent":"#746301","banner_border":"#C9D4CF","banner_dim":"#5D6561","banner_text":"#1F2622","banner_title":"#1F2622","completion_menu_bg":"#DBE6E1","completion_menu_current_bg":"#D0E1DA","completion_menu_meta_bg":"#DBE6E1","input_rule":"#746301","prompt":"#1F2622","response_border":"#746301","session_border":"#C9D4CF","session_label":"#0D6241","shell_dollar":"#0D6241","status_bar_bg":"#E6F0EB","status_bar_critical":"#9E3337","status_bar_good":"#046F49","status_bar_text":"#1F2622","status_bar_warn":"#7A680D","ui_accent":"#746301","ui_border":"#C9D4CF","ui_error":"#9E3337","ui_ok":"#046F49","ui_text":"#1F2622","ui_tool":"#0D6241","ui_warn":"#7A680D"},"lightName":null,"modeSupport":"dynamic","name":"enchanted-forest","pack":"earth","source":"user","typography":{"fontMono":"\"Cascadia Mono\", Consolas, \"SF Mono\", monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Source Sans 3\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"cobalt","colors":{"background":"#FAF6F3","banner_accent":"#476685","banner_border":"#D7CFC8","banner_dim":"#66635C","banner_text":"#27241E","banner_title":"#27241E","completion_menu_bg":"#E9E1D9","completion_menu_current_bg":"#E6DACF","completion_menu_meta_bg":"#E9E1D9","input_rule":"#476685","prompt":"#27241E","response_border":"#476685","session_border":"#D7CFC8","session_label":"#375573","shell_dollar":"#375573","status_bar_bg":"#F2EBE5","status_bar_critical":"#AD180C","status_bar_good":"#266F29","status_bar_text":"#27241E","status_bar_warn":"#955811","ui_accent":"#476685","ui_border":"#D7CFC8","ui_error":"#AD180C","ui_ok":"#266F29","ui_text":"#27241E","ui_tool":"#375573","ui_warn":"#955811"},"darkColors":{"background":"#141210","banner_accent":"#6888a8","banner_border":"#c86030","banner_dim":"#937765","banner_text":"#d0c8b8","banner_title":"#f0a050","completion_menu_bg":"#141210","input_rule":"#c86030","prompt":"#d0c8b8","response_border":"#f0a050","session_border":"#483020","shell_dollar":"#6888a8","status_bar_bg":"#0a0808","status_bar_text":"#908870","ui_accent":"#6888a8","ui_border":"#c86030","ui_error":"#d04030","ui_ok":"#60a860","ui_text":"#d0c8b8","ui_tool":"#6888a8","ui_warn":"#f0a050"},"darkName":"forge-master","derivedLight":true,"description":"Dwarven smithy — hot ember orange, cooling steel blue, and soot black, hammer on anvil","energy":"balanced","gatewayDarkName":"theme-picker-forge-master-dark","gatewayLightName":"theme-picker-forge-master-light","label":"Forge Master","lightColors":{"background":"#FAF6F3","banner_accent":"#476685","banner_border":"#D7CFC8","banner_dim":"#66635C","banner_text":"#27241E","banner_title":"#27241E","completion_menu_bg":"#E9E1D9","completion_menu_current_bg":"#E6DACF","completion_menu_meta_bg":"#E9E1D9","input_rule":"#476685","prompt":"#27241E","response_border":"#476685","session_border":"#D7CFC8","session_label":"#375573","shell_dollar":"#375573","status_bar_bg":"#F2EBE5","status_bar_critical":"#AD180C","status_bar_good":"#266F29","status_bar_text":"#27241E","status_bar_warn":"#955811","ui_accent":"#476685","ui_border":"#D7CFC8","ui_error":"#AD180C","ui_ok":"#266F29","ui_text":"#27241E","ui_tool":"#375573","ui_warn":"#955811"},"lightName":null,"modeSupport":"dynamic","name":"forge-master","pack":"earth","source":"user","typography":{"fontMono":"\"Cascadia Mono\", Consolas, \"SF Mono\", monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Source Sans 3\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"persimmon","colors":{"background":"#F8F7F2","banner_accent":"#AC3038","banner_border":"#D4D1C7","banner_dim":"#5F655F","banner_text":"#212620","banner_title":"#212620","completion_menu_bg":"#E6E3D9","completion_menu_current_bg":"#E1DCCE","completion_menu_meta_bg":"#E6E3D9","input_rule":"#AC3038","prompt":"#212620","response_border":"#AC3038","session_border":"#D4D1C7","session_label":"#146407","shell_dollar":"#146407","status_bar_bg":"#F0EDE4","status_bar_critical":"#AF0C28","status_bar_good":"#127201","status_bar_text":"#212620","status_bar_warn":"#9D5206","ui_accent":"#AC3038","ui_border":"#D4D1C7","ui_error":"#AF0C28","ui_ok":"#127201","ui_text":"#212620","ui_tool":"#146407","ui_warn":"#9D5206"},"darkColors":{"background":"#0d0d0d","banner_accent":"#ff003c","banner_border":"#39ff14","banner_dim":"#48883e","banner_text":"#c0ffc0","banner_title":"#39ff14","completion_menu_bg":"#0d0d0d","input_rule":"#39ff14","prompt":"#c0ffc0","response_border":"#ff003c","session_border":"#3a7a30","shell_dollar":"#39ff14","status_bar_bg":"#050505","status_bar_text":"#a0d0a0","ui_accent":"#ff003c","ui_border":"#39ff14","ui_error":"#ff003c","ui_ok":"#39ff14","ui_text":"#c0ffc0","ui_tool":"#39ff14","ui_warn":"#ff8800"},"darkName":"glitch-punk","derivedLight":true,"description":"Broken signal aesthetic — toxic green on corrupted black with flickering red accents","energy":"vivid","gatewayDarkName":"theme-picker-glitch-punk-dark","gatewayLightName":"theme-picker-glitch-punk-light","label":"Glitch Punk","lightColors":{"background":"#F8F7F2","banner_accent":"#AC3038","banner_border":"#D4D1C7","banner_dim":"#5F655F","banner_text":"#212620","banner_title":"#212620","completion_menu_bg":"#E6E3D9","completion_menu_current_bg":"#E1DCCE","completion_menu_meta_bg":"#E6E3D9","input_rule":"#AC3038","prompt":"#212620","response_border":"#AC3038","session_border":"#D4D1C7","session_label":"#146407","shell_dollar":"#146407","status_bar_bg":"#F0EDE4","status_bar_critical":"#AF0C28","status_bar_good":"#127201","status_bar_text":"#212620","status_bar_warn":"#9D5206","ui_accent":"#AC3038","ui_border":"#D4D1C7","ui_error":"#AF0C28","ui_ok":"#127201","ui_text":"#212620","ui_tool":"#146407","ui_warn":"#9D5206"},"lightName":null,"modeSupport":"dynamic","name":"glitch-punk","pack":"cyberpunk","source":"user","typography":{"fontMono":"\"Fira Code\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Space Grotesk\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"neutral","colors":{"background":"#F8F7F2","banner_accent":"#356E6E","banner_border":"#D4D1C7","banner_dim":"#66635C","banner_text":"#26241D","banner_title":"#26241D","completion_menu_bg":"#E6E3D9","completion_menu_current_bg":"#E1DCCE","completion_menu_meta_bg":"#E6E3D9","input_rule":"#356E6E","prompt":"#26241D","response_border":"#356E6E","session_border":"#D4D1C7","session_label":"#37576B","shell_dollar":"#37576B","status_bar_bg":"#F0EDE4","status_bar_critical":"#7C5050","status_bar_good":"#426942","status_bar_text":"#26241D","status_bar_warn":"#736940","ui_accent":"#356E6E","ui_border":"#D4D1C7","ui_error":"#7C5050","ui_ok":"#426942","ui_text":"#26241D","ui_tool":"#37576B","ui_warn":"#736940"},"darkColors":{"background":"#1e1e1e","banner_accent":"#608080","banner_border":"#4a4a4a","banner_dim":"#858585","banner_text":"#c8c8c8","banner_title":"#809090","completion_menu_bg":"#1e1e1e","input_rule":"#4a4a4a","prompt":"#c8c8c8","response_border":"#608080","session_border":"#3a3a3a","shell_dollar":"#607888","status_bar_bg":"#141414","status_bar_text":"#909090","ui_accent":"#608080","ui_border":"#4a4a4a","ui_error":"#886060","ui_ok":"#608860","ui_text":"#c8c8c8","ui_tool":"#607888","ui_warn":"#888060"},"darkName":"graphite","derivedLight":true,"description":"Dark pencil-lead tones — warm graphite grays with subtle blue-green accent, no harsh contrast","energy":"quiet","gatewayDarkName":"theme-picker-graphite-dark","gatewayLightName":"theme-picker-graphite-light","label":"Graphite","lightColors":{"background":"#F8F7F2","banner_accent":"#356E6E","banner_border":"#D4D1C7","banner_dim":"#66635C","banner_text":"#26241D","banner_title":"#26241D","completion_menu_bg":"#E6E3D9","completion_menu_current_bg":"#E1DCCE","completion_menu_meta_bg":"#E6E3D9","input_rule":"#356E6E","prompt":"#26241D","response_border":"#356E6E","session_border":"#D4D1C7","session_label":"#37576B","shell_dollar":"#37576B","status_bar_bg":"#F0EDE4","status_bar_critical":"#7C5050","status_bar_good":"#426942","status_bar_text":"#26241D","status_bar_warn":"#736940","ui_accent":"#356E6E","ui_border":"#D4D1C7","ui_error":"#7C5050","ui_ok":"#426942","ui_text":"#26241D","ui_tool":"#37576B","ui_warn":"#736940"},"lightName":null,"modeSupport":"dynamic","name":"graphite","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"fern","colors":{"background":"#F5F8F4","banner_accent":"#0E7814","banner_border":"#CDD3CA","banner_dim":"#5F655F","banner_text":"#212620","banner_title":"#212620","completion_menu_bg":"#DFE5DC","completion_menu_current_bg":"#D7E0D2","completion_menu_meta_bg":"#DFE5DC","input_rule":"#0E7814","prompt":"#212620","response_border":"#0E7814","session_border":"#CDD3CA","session_label":"#09650E","shell_dollar":"#09650E","status_bar_bg":"#E9EFE7","status_bar_critical":"#AC1826","status_bar_good":"#02720B","status_bar_text":"#212620","status_bar_warn":"#6E6D04","ui_accent":"#0E7814","ui_border":"#CDD3CA","ui_error":"#AC1826","ui_ok":"#02720B","ui_text":"#212620","ui_tool":"#09650E","ui_warn":"#6E6D04"},"darkColors":{"background":"#0a0e08","banner_accent":"#40b840","banner_border":"#308830","banner_dim":"#50864d","banner_text":"#b0e8b0","banner_title":"#50e050","completion_menu_bg":"#0a0e08","input_rule":"#40b840","prompt":"#b0e8b0","response_border":"#50e050","session_border":"#1a5018","shell_dollar":"#50e050","status_bar_bg":"#050804","status_bar_text":"#70a070","ui_accent":"#40b840","ui_border":"#308830","ui_error":"#e05050","ui_ok":"#50e050","ui_text":"#b0e8b0","ui_tool":"#50e050","ui_warn":"#e0e050"},"darkName":"green-screen","derivedLight":true,"description":"Vintage IBM monochrome — phosphor green on dark tube glass, with a slight glow bloom","energy":"vivid","gatewayDarkName":"theme-picker-green-screen-dark","gatewayLightName":"theme-picker-green-screen-light","label":"Green Screen","lightColors":{"background":"#F5F8F4","banner_accent":"#0E7814","banner_border":"#CDD3CA","banner_dim":"#5F655F","banner_text":"#212620","banner_title":"#212620","completion_menu_bg":"#DFE5DC","completion_menu_current_bg":"#D7E0D2","completion_menu_meta_bg":"#DFE5DC","input_rule":"#0E7814","prompt":"#212620","response_border":"#0E7814","session_border":"#CDD3CA","session_label":"#09650E","shell_dollar":"#09650E","status_bar_bg":"#E9EFE7","status_bar_critical":"#AC1826","status_bar_good":"#02720B","status_bar_text":"#212620","status_bar_warn":"#6E6D04","ui_accent":"#0E7814","ui_border":"#CDD3CA","ui_error":"#AC1826","ui_ok":"#02720B","ui_text":"#212620","ui_tool":"#09650E","ui_warn":"#6E6D04"},"lightName":null,"modeSupport":"dynamic","name":"green-screen","pack":"retro","source":"user","typography":{"fontMono":"\"Courier Prime\", \"Courier New\", Courier, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"indigo","colors":{"background":"#f5f5f0","banner_accent":"#3366aa","banner_border":"#335588","banner_dim":"#637282","banner_text":"#1a2a44","banner_title":"#1a2a44","completion_menu_bg":"#f5f5f0","input_rule":"#3366aa","prompt":"#1a2a44","response_border":"#335588","session_border":"#8898a8","shell_dollar":"#3366aa","status_bar_bg":"#e8e8e0","status_bar_text":"#445566","ui_accent":"#3366aa","ui_border":"#335588","ui_error":"#aa2222","ui_ok":"#227744","ui_text":"#1a2a44","ui_tool":"#3366aa","ui_warn":"#aa6622"},"darkColors":{"background":"#101009","banner_accent":"#71A7F0","banner_border":"#36362E","banner_dim":"#9A9FA6","banner_text":"#E6EBF3","banner_title":"#E6EBF3","completion_menu_bg":"#242417","completion_menu_current_bg":"#2C2B1B","completion_menu_meta_bg":"#242417","input_rule":"#71A7F0","prompt":"#E6EBF3","response_border":"#71A7F0","session_border":"#36362E","session_label":"#7DB3FD","shell_dollar":"#7DB3FD","status_bar_bg":"#1D1C11","status_bar_critical":"#F76C62","status_bar_good":"#69B982","status_bar_text":"#E6EBF3","status_bar_warn":"#E79F5F","ui_accent":"#71A7F0","ui_border":"#36362E","ui_error":"#F76C62","ui_ok":"#69B982","ui_text":"#E6EBF3","ui_tool":"#7DB3FD","ui_warn":"#E79F5F"},"darkName":null,"derivedDark":true,"description":"Bright terminal for daylight — dark navy text on soft white, readable in direct sun","energy":"balanced","gatewayDarkName":"theme-picker-high-noon-dark","gatewayLightName":"theme-picker-high-noon-light","label":"High Noon","lightColors":{"background":"#f5f5f0","banner_accent":"#3366aa","banner_border":"#335588","banner_dim":"#637282","banner_text":"#1a2a44","banner_title":"#1a2a44","completion_menu_bg":"#f5f5f0","input_rule":"#3366aa","prompt":"#1a2a44","response_border":"#335588","session_border":"#8898a8","shell_dollar":"#3366aa","status_bar_bg":"#e8e8e0","status_bar_text":"#445566","ui_accent":"#3366aa","ui_border":"#335588","ui_error":"#aa2222","ui_ok":"#227744","ui_text":"#1a2a44","ui_tool":"#3366aa","ui_warn":"#aa6622"},"lightName":"high-noon","modeSupport":"dynamic","name":"high-noon","pack":"noir","source":"user","typography":{"fontMono":"\"Source Code Pro\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"violet","colors":{"background":"#F7F6FA","banner_accent":"#6D5591","banner_border":"#D1CFD9","banner_dim":"#646269","banner_text":"#252329","banner_title":"#252329","completion_menu_bg":"#E3E1EB","completion_menu_current_bg":"#DDDAE9","completion_menu_meta_bg":"#E3E1EB","input_rule":"#6D5591","prompt":"#252329","response_border":"#6D5591","session_border":"#D1CFD9","session_label":"#2B596E","shell_dollar":"#2B596E","status_bar_bg":"#EDEBF4","status_bar_critical":"#913F49","status_bar_good":"#2E6D42","status_bar_text":"#252329","status_bar_warn":"#816335","ui_accent":"#6D5591","ui_border":"#D1CFD9","ui_error":"#913F49","ui_ok":"#2E6D42","ui_text":"#252329","ui_tool":"#2B596E","ui_warn":"#816335"},"darkColors":{"background":"#1e1a2a","banner_accent":"#a088c8","banner_border":"#8870a8","banner_dim":"#8e7da1","banner_text":"#d8d0e8","banner_title":"#c0a8e0","completion_menu_bg":"#1e1a2a","input_rule":"#a088c8","prompt":"#d8d0e8","response_border":"#c0a8e0","session_border":"#483858","shell_dollar":"#88b8d0","status_bar_bg":"#141020","status_bar_text":"#9888a8","ui_accent":"#a088c8","ui_border":"#8870a8","ui_error":"#c87078","ui_ok":"#88c898","ui_text":"#d8d0e8","ui_tool":"#88b8d0","ui_warn":"#c8a878"},"darkName":"lavender-dream","derivedLight":true,"description":"Soft purple twilight — gentle lavender, blush pink, and mint on deep plum, no eye strain","energy":"balanced","gatewayDarkName":"theme-picker-lavender-dream-dark","gatewayLightName":"theme-picker-lavender-dream-light","label":"Lavender Dream","lightColors":{"background":"#F7F6FA","banner_accent":"#6D5591","banner_border":"#D1CFD9","banner_dim":"#646269","banner_text":"#252329","banner_title":"#252329","completion_menu_bg":"#E3E1EB","completion_menu_current_bg":"#DDDAE9","completion_menu_meta_bg":"#E3E1EB","input_rule":"#6D5591","prompt":"#252329","response_border":"#6D5591","session_border":"#D1CFD9","session_label":"#2B596E","shell_dollar":"#2B596E","status_bar_bg":"#EDEBF4","status_bar_critical":"#913F49","status_bar_good":"#2E6D42","status_bar_text":"#252329","status_bar_warn":"#816335","ui_accent":"#6D5591","ui_border":"#D1CFD9","ui_error":"#913F49","ui_ok":"#2E6D42","ui_text":"#252329","ui_tool":"#2B596E","ui_warn":"#816335"},"lightName":null,"modeSupport":"dynamic","name":"lavender-dream","pack":"earth","source":"user","typography":{"fontMono":"\"Cascadia Mono\", Consolas, \"SF Mono\", monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Source Sans 3\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"fern","colors":{"background":"#f4f0e8","banner_accent":"#687858","banner_border":"#889878","banner_dim":"#69705a","banner_text":"#384830","banner_title":"#384830","completion_menu_bg":"#f4f0e8","input_rule":"#687858","prompt":"#384830","response_border":"#889878","session_border":"#a8b098","shell_dollar":"#587088","status_bar_bg":"#e8e4d8","status_bar_text":"#585848","ui_accent":"#687858","ui_border":"#889878","ui_error":"#905048","ui_ok":"#588050","ui_text":"#384830","ui_tool":"#587088","ui_warn":"#907048"},"darkColors":{"background":"#120F08","banner_accent":"#99AD85","banner_border":"#39352D","banner_dim":"#9BA099","banner_text":"#E8EDE5","banner_title":"#E8EDE5","completion_menu_bg":"#282217","completion_menu_current_bg":"#31291A","completion_menu_meta_bg":"#282217","input_rule":"#99AD85","prompt":"#E8EDE5","response_border":"#99AD85","session_border":"#39352D","session_label":"#99B4D0","shell_dollar":"#99B4D0","status_bar_bg":"#201B11","status_bar_critical":"#CF8980","status_bar_good":"#88B280","status_bar_text":"#E8EDE5","status_bar_warn":"#CDAA81","ui_accent":"#99AD85","ui_border":"#39352D","ui_error":"#CF8980","ui_ok":"#88B280","ui_text":"#E8EDE5","ui_tool":"#99B4D0","ui_warn":"#CDAA81"},"darkName":null,"derivedDark":true,"description":"Linen fabric — natural flax background with muted sage green and soft clay accents","energy":"balanced","gatewayDarkName":"theme-picker-linen-sage-dark","gatewayLightName":"theme-picker-linen-sage-light","label":"Linen Sage","lightColors":{"background":"#f4f0e8","banner_accent":"#687858","banner_border":"#889878","banner_dim":"#69705a","banner_text":"#384830","banner_title":"#384830","completion_menu_bg":"#f4f0e8","input_rule":"#687858","prompt":"#384830","response_border":"#889878","session_border":"#a8b098","shell_dollar":"#587088","status_bar_bg":"#e8e4d8","status_bar_text":"#585848","ui_accent":"#687858","ui_border":"#889878","ui_error":"#905048","ui_ok":"#588050","ui_text":"#384830","ui_tool":"#587088","ui_warn":"#907048"},"lightName":"linen-sage","modeSupport":"dynamic","name":"linen-sage","pack":"zen","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Inter\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"neutral","colors":{"background":"#F6F6FB","banner_accent":"#605E84","banner_border":"#D0D0DA","banner_dim":"#62626A","banner_text":"#23232A","banner_title":"#23232A","completion_menu_bg":"#E2E2EC","completion_menu_current_bg":"#DBDBE9","completion_menu_meta_bg":"#E2E2EC","input_rule":"#605E84","prompt":"#23232A","response_border":"#605E84","session_border":"#D0D0DA","session_label":"#315773","shell_dollar":"#315773","status_bar_bg":"#ECECF5","status_bar_critical":"#844858","status_bar_good":"#346B4E","status_bar_text":"#23232A","status_bar_warn":"#776839","ui_accent":"#605E84","ui_border":"#D0D0DA","ui_error":"#844858","ui_ok":"#346B4E","ui_text":"#23232A","ui_tool":"#315773","ui_warn":"#776839"},"darkColors":{"background":"#121216","banner_accent":"#9090a8","banner_border":"#707080","banner_dim":"#7c7c85","banner_text":"#d0d0d8","banner_title":"#c0c0d0","completion_menu_bg":"#121216","input_rule":"#9090a8","prompt":"#d0d0d8","response_border":"#c0c0d0","session_border":"#383840","shell_dollar":"#78a0c0","status_bar_bg":"#08080c","status_bar_text":"#888898","ui_accent":"#9090a8","ui_border":"#707080","ui_error":"#b07080","ui_ok":"#78b090","ui_text":"#d0d0d8","ui_tool":"#78a0c0","ui_warn":"#b0a070"},"darkName":"liquid-silver","derivedLight":true,"description":"Mercury runoff — reflective silver, liquid chrome gradients, and deep void black accents","energy":"quiet","gatewayDarkName":"theme-picker-liquid-silver-dark","gatewayLightName":"theme-picker-liquid-silver-light","label":"Liquid Silver","lightColors":{"background":"#F6F6FB","banner_accent":"#605E84","banner_border":"#D0D0DA","banner_dim":"#62626A","banner_text":"#23232A","banner_title":"#23232A","completion_menu_bg":"#E2E2EC","completion_menu_current_bg":"#DBDBE9","completion_menu_meta_bg":"#E2E2EC","input_rule":"#605E84","prompt":"#23232A","response_border":"#605E84","session_border":"#D0D0DA","session_label":"#315773","shell_dollar":"#315773","status_bar_bg":"#ECECF5","status_bar_critical":"#844858","status_bar_good":"#346B4E","status_bar_text":"#23232A","status_bar_warn":"#776839","ui_accent":"#605E84","ui_border":"#D0D0DA","ui_error":"#844858","ui_ok":"#346B4E","ui_text":"#23232A","ui_tool":"#315773","ui_warn":"#776839"},"lightName":null,"modeSupport":"dynamic","name":"liquid-silver","pack":"retro","source":"user","typography":{"fontMono":"\"Courier Prime\", \"Courier New\", Courier, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"gold","colors":{"background":"#F6F6FB","banner_accent":"#7F5D01","banner_border":"#CFD0DA","banner_dim":"#68625C","banner_text":"#28231E","banner_title":"#28231E","completion_menu_bg":"#E1E2EC","completion_menu_current_bg":"#DADBEA","completion_menu_meta_bg":"#E1E2EC","input_rule":"#7F5D01","prompt":"#28231E","response_border":"#7F5D01","session_border":"#CFD0DA","session_label":"#3D5378","shell_dollar":"#3D5378","status_bar_bg":"#EBECF5","status_bar_critical":"#943F39","status_bar_good":"#446934","status_bar_text":"#28231E","status_bar_warn":"#8B6005","ui_accent":"#7F5D01","ui_border":"#CFD0DA","ui_error":"#943F39","ui_ok":"#446934","ui_text":"#28231E","ui_tool":"#3D5378","ui_warn":"#8B6005"},"darkColors":{"background":"#1a1a2e","banner_accent":"#c8a050","banner_border":"#c8a050","banner_dim":"#877fa2","banner_text":"#d8d0c8","banner_title":"#e8d080","completion_menu_bg":"#1a1a2e","input_rule":"#c8a050","prompt":"#d8d0c8","response_border":"#e8d080","session_border":"#504868","shell_dollar":"#7088b0","status_bar_bg":"#121224","status_bar_text":"#a09888","ui_accent":"#c8a050","ui_border":"#504868","ui_error":"#b05850","ui_ok":"#80a870","ui_text":"#d8d0c8","ui_tool":"#7088b0","ui_warn":"#d8a040"},"darkName":"midnight-studio","derivedLight":true,"description":"Late-night coding den — dark indigo, warm gold accents, and soft amber glow","energy":"balanced","gatewayDarkName":"theme-picker-midnight-studio-dark","gatewayLightName":"theme-picker-midnight-studio-light","label":"Midnight Studio","lightColors":{"background":"#F6F6FB","banner_accent":"#7F5D01","banner_border":"#CFD0DA","banner_dim":"#68625C","banner_text":"#28231E","banner_title":"#28231E","completion_menu_bg":"#E1E2EC","completion_menu_current_bg":"#DADBEA","completion_menu_meta_bg":"#E1E2EC","input_rule":"#7F5D01","prompt":"#28231E","response_border":"#7F5D01","session_border":"#CFD0DA","session_label":"#3D5378","shell_dollar":"#3D5378","status_bar_bg":"#EBECF5","status_bar_critical":"#943F39","status_bar_good":"#446934","status_bar_text":"#28231E","status_bar_warn":"#8B6005","ui_accent":"#7F5D01","ui_border":"#CFD0DA","ui_error":"#943F39","ui_ok":"#446934","ui_text":"#28231E","ui_tool":"#3D5378","ui_warn":"#8B6005"},"lightName":null,"modeSupport":"dynamic","name":"midnight-studio","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"neutral","colors":{"background":"#f4f5f7","banner_accent":"#5b6572","banner_border":"#c9cdd3","banner_dim":"#565d66","banner_text":"#2e3033","banner_title":"#2e3033","completion_menu_bg":"#ffffff","input_rule":"#5b6572","prompt":"#2e3033","response_border":"#9aa1aa","session_border":"#c9cdd3","status_bar_bg":"#e6e8eb","status_bar_text":"#2e3033","ui_accent":"#5b6572","ui_border":"#c9cdd3","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#2e3033","ui_tool":"#6b7684","ui_warn":"#a87a1f"},"darkColors":{"background":"#17181a","banner_accent":"#c3cad2","banner_border":"#26272b","banner_dim":"#8f959c","banner_text":"#e8eaec","banner_title":"#e8eaec","completion_menu_bg":"#242527","input_rule":"#c3cad2","prompt":"#e8eaec","response_border":"#9aa3ad","session_border":"#26272b","status_bar_bg":"#151617","status_bar_text":"#e8eaec","ui_accent":"#c3cad2","ui_border":"#26272b","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#e8eaec","ui_tool":"#9aa3ad","ui_warn":"#fbbf24"},"darkName":"minimal-graphite","description":"Gray monochrome, quiet and precise","energy":"quiet","gatewayDarkName":"theme-picker-minimal-graphite-dark","gatewayLightName":"theme-picker-minimal-graphite-light","label":"Minimal Graphite","lightColors":{"background":"#f4f5f7","banner_accent":"#5b6572","banner_border":"#c9cdd3","banner_dim":"#565d66","banner_text":"#2e3033","banner_title":"#2e3033","completion_menu_bg":"#ffffff","input_rule":"#5b6572","prompt":"#2e3033","response_border":"#9aa1aa","session_border":"#c9cdd3","status_bar_bg":"#e6e8eb","status_bar_text":"#2e3033","ui_accent":"#5b6572","ui_border":"#c9cdd3","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#2e3033","ui_tool":"#6b7684","ui_warn":"#a87a1f"},"lightName":"minimal-pearl","modeSupport":"dynamic","name":"minimal-graphite","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"fern","colors":{"background":"#F5F8F3","banner_accent":"#5B6A43","banner_border":"#CED3C9","banner_dim":"#62645D","banner_text":"#23251F","banner_title":"#23251F","completion_menu_bg":"#E0E5DB","completion_menu_current_bg":"#D8DFD1","completion_menu_meta_bg":"#E0E5DB","input_rule":"#5B6A43","prompt":"#23251F","response_border":"#5B6A43","session_border":"#CED3C9","session_label":"#2F5A62","shell_dollar":"#2F5A62","status_bar_bg":"#EAEEE6","status_bar_critical":"#8B4839","status_bar_good":"#386D27","status_bar_text":"#23251F","status_bar_warn":"#7D6619","ui_accent":"#5B6A43","ui_border":"#CED3C9","ui_error":"#8B4839","ui_ok":"#386D27","ui_text":"#23251F","ui_tool":"#2F5A62","ui_warn":"#7D6619"},"darkColors":{"background":"#1c2018","banner_accent":"#788860","banner_border":"#6a7a5a","banner_dim":"#7e8973","banner_text":"#c8d0b8","banner_title":"#90a878","completion_menu_bg":"#1c2018","input_rule":"#788860","prompt":"#c8d0b8","response_border":"#90a878","session_border":"#3a4430","shell_dollar":"#7098a0","status_bar_bg":"#121610","status_bar_text":"#909880","ui_accent":"#788860","ui_border":"#6a7a5a","ui_error":"#b87060","ui_ok":"#80b870","ui_text":"#c8d0b8","ui_tool":"#7098a0","ui_warn":"#c0a860"},"darkName":"moss-stone","derivedLight":true,"description":"Cool forest stone — gray-green granite, soft olive, and earthy brown warmth","energy":"balanced","gatewayDarkName":"theme-picker-moss-stone-dark","gatewayLightName":"theme-picker-moss-stone-light","label":"Moss Stone","lightColors":{"background":"#F5F8F3","banner_accent":"#5B6A43","banner_border":"#CED3C9","banner_dim":"#62645D","banner_text":"#23251F","banner_title":"#23251F","completion_menu_bg":"#E0E5DB","completion_menu_current_bg":"#D8DFD1","completion_menu_meta_bg":"#E0E5DB","input_rule":"#5B6A43","prompt":"#23251F","response_border":"#5B6A43","session_border":"#CED3C9","session_label":"#2F5A62","shell_dollar":"#2F5A62","status_bar_bg":"#EAEEE6","status_bar_critical":"#8B4839","status_bar_good":"#386D27","status_bar_text":"#23251F","status_bar_warn":"#7D6619","ui_accent":"#5B6A43","ui_border":"#CED3C9","ui_error":"#8B4839","ui_ok":"#386D27","ui_text":"#23251F","ui_tool":"#2F5A62","ui_warn":"#7D6619"},"lightName":null,"modeSupport":"dynamic","name":"moss-stone","pack":"earth","source":"user","typography":{"fontMono":"\"Cascadia Mono\", Consolas, \"SF Mono\", monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Source Sans 3\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"apricot","colors":{"background":"#fdf1e6","banner_accent":"#b04f22","banner_border":"#ecd2b8","banner_dim":"#8a624a","banner_text":"#43281c","banner_title":"#43281c","completion_menu_bg":"#ffffff","input_rule":"#b04f22","prompt":"#43281c","response_border":"#d47a3c","session_border":"#ecd2b8","status_bar_bg":"#f6e2cc","status_bar_text":"#43281c","ui_accent":"#b04f22","ui_border":"#ecd2b8","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#43281c","ui_tool":"#9a451e","ui_warn":"#a87a1f"},"darkColors":{"background":"#241510","banner_accent":"#e07b39","banner_border":"#3d2418","banner_dim":"#b89880","banner_text":"#f5e8d8","banner_title":"#f5e8d8","completion_menu_bg":"#2e1c13","input_rule":"#e07b39","prompt":"#f5e8d8","response_border":"#c25a24","session_border":"#3d2418","status_bar_bg":"#1d110c","status_bar_text":"#f5e8d8","ui_accent":"#e07b39","ui_border":"#3d2418","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#f5e8d8","ui_tool":"#c25a24","ui_warn":"#fbbf24"},"darkName":"nature-autumn","description":"Rust and burnt orange on warm earth","energy":"vivid","gatewayDarkName":"theme-picker-nature-autumn-dark","gatewayLightName":"theme-picker-nature-autumn-light","label":"Nature Autumn","lightColors":{"background":"#fdf1e6","banner_accent":"#b04f22","banner_border":"#ecd2b8","banner_dim":"#8a624a","banner_text":"#43281c","banner_title":"#43281c","completion_menu_bg":"#ffffff","input_rule":"#b04f22","prompt":"#43281c","response_border":"#d47a3c","session_border":"#ecd2b8","status_bar_bg":"#f6e2cc","status_bar_text":"#43281c","ui_accent":"#b04f22","ui_border":"#ecd2b8","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#43281c","ui_tool":"#9a451e","ui_warn":"#a87a1f"},"lightName":"light-melon","modeSupport":"dynamic","name":"nature-autumn","pack":"earth","source":"user","typography":{"fontMono":"\"Cascadia Mono\", Consolas, \"SF Mono\", monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Source Sans 3\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"amber","colors":{"background":"#f6f1e4","banner_accent":"#667433","banner_border":"#e0d8bf","banner_dim":"#716b54","banner_text":"#2e2a1e","banner_title":"#2e2a1e","completion_menu_bg":"#eae5d8","input_rule":"#667433","prompt":"#2e2a1e","response_border":"#7a8a3d","session_border":"#e0d8bf","status_bar_bg":"#f7f2e6","status_bar_text":"#2e2a1e","ui_accent":"#667433","ui_border":"#e0d8bf","ui_error":"#c65a5a","ui_ok":"#2f8e52","ui_text":"#2e2a1e","ui_tool":"#7a8a3d","ui_warn":"#a17a17"},"darkColors":{"background":"#1d1710","banner_accent":"#f0c07a","banner_border":"#3a2c1c","banner_dim":"#a89072","banner_text":"#f0e6d8","banner_title":"#f0e6d8","completion_menu_bg":"#2a231c","input_rule":"#f0c07a","prompt":"#f0e6d8","response_border":"#d99a3d","session_border":"#3a2c1c","status_bar_bg":"#1a150e","status_bar_text":"#f0e6d8","ui_accent":"#f0c07a","ui_border":"#3a2c1c","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#f0e6d8","ui_tool":"#d99a3d","ui_warn":"#fbbf24"},"darkName":"nature-desert","description":"Sand dune amber on warm dark","energy":"balanced","gatewayDarkName":"theme-picker-nature-desert-dark","gatewayLightName":"theme-picker-nature-desert-light","label":"Nature Desert","lightColors":{"background":"#f6f1e4","banner_accent":"#667433","banner_border":"#e0d8bf","banner_dim":"#716b54","banner_text":"#2e2a1e","banner_title":"#2e2a1e","completion_menu_bg":"#eae5d8","input_rule":"#667433","prompt":"#2e2a1e","response_border":"#7a8a3d","session_border":"#e0d8bf","status_bar_bg":"#f7f2e6","status_bar_text":"#2e2a1e","ui_accent":"#667433","ui_border":"#e0d8bf","ui_error":"#c65a5a","ui_ok":"#2f8e52","ui_text":"#2e2a1e","ui_tool":"#7a8a3d","ui_warn":"#a17a17"},"lightName":"light-sand","modeSupport":"dynamic","name":"nature-desert","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"fern","colors":{"background":"#eff5ec","banner_accent":"#3f7a45","banner_border":"#d0dcc8","banner_dim":"#5f745f","banner_text":"#233a26","banner_title":"#233a26","completion_menu_bg":"#ffffff","input_rule":"#3f7a45","prompt":"#233a26","response_border":"#6a9a68","session_border":"#d0dcc8","status_bar_bg":"#dfe8d8","status_bar_text":"#233a26","ui_accent":"#3f7a45","ui_border":"#d0dcc8","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#233a26","ui_tool":"#356a3a","ui_warn":"#a87a1f"},"darkColors":{"background":"#0f1a12","banner_accent":"#8fe08f","banner_border":"#24382a","banner_dim":"#86a086","banner_text":"#d9ead9","banner_title":"#d9ead9","completion_menu_bg":"#1b261e","input_rule":"#8fe08f","prompt":"#d9ead9","response_border":"#4caf50","session_border":"#24382a","status_bar_bg":"#0e1710","status_bar_text":"#d9ead9","ui_accent":"#8fe08f","ui_border":"#24382a","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#d9ead9","ui_tool":"#4caf50","ui_warn":"#fbbf24"},"darkName":"nature-forest","description":"Moss and pine, deep green calm","energy":"balanced","gatewayDarkName":"theme-picker-nature-forest-dark","gatewayLightName":"theme-picker-nature-forest-light","label":"Nature Forest","lightColors":{"background":"#eff5ec","banner_accent":"#3f7a45","banner_border":"#d0dcc8","banner_dim":"#5f745f","banner_text":"#233a26","banner_title":"#233a26","completion_menu_bg":"#ffffff","input_rule":"#3f7a45","prompt":"#233a26","response_border":"#6a9a68","session_border":"#d0dcc8","status_bar_bg":"#dfe8d8","status_bar_text":"#233a26","ui_accent":"#3f7a45","ui_border":"#d0dcc8","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#233a26","ui_tool":"#356a3a","ui_warn":"#a87a1f"},"lightName":"light-fern","modeSupport":"dynamic","name":"nature-forest","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"teal","colors":{"background":"#eef4f8","banner_accent":"#2f6f9f","banner_border":"#d3e0ea","banner_dim":"#5b6f80","banner_text":"#22303b","banner_title":"#22303b","completion_menu_bg":"#e2e8ed","input_rule":"#2f6f9f","prompt":"#22303b","response_border":"#2f6f9f","session_border":"#d3e0ea","status_bar_bg":"#eff5f9","status_bar_text":"#22303b","ui_accent":"#2f6f9f","ui_border":"#d3e0ea","ui_error":"#c65a5a","ui_ok":"#2f8e52","ui_text":"#22303b","ui_tool":"#2f6f9f","ui_warn":"#a17a17"},"darkColors":{"background":"#121a20","banner_accent":"#b7dbe8","banner_border":"#26343e","banner_dim":"#8ba0ad","banner_text":"#dfe8ee","banner_title":"#dfe8ee","completion_menu_bg":"#1e262c","input_rule":"#b7dbe8","prompt":"#dfe8ee","response_border":"#7fb2c5","session_border":"#26343e","status_bar_bg":"#10171d","status_bar_text":"#dfe8ee","ui_accent":"#b7dbe8","ui_border":"#26343e","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#dfe8ee","ui_tool":"#7fb2c5","ui_warn":"#fbbf24"},"darkName":"nature-nordic","description":"Frosted fjord blue-gray","energy":"quiet","gatewayDarkName":"theme-picker-nature-nordic-dark","gatewayLightName":"theme-picker-nature-nordic-light","label":"Nature Nordic","lightColors":{"background":"#eef4f8","banner_accent":"#2f6f9f","banner_border":"#d3e0ea","banner_dim":"#5b6f80","banner_text":"#22303b","banner_title":"#22303b","completion_menu_bg":"#e2e8ed","input_rule":"#2f6f9f","prompt":"#22303b","response_border":"#2f6f9f","session_border":"#d3e0ea","status_bar_bg":"#eff5f9","status_bar_text":"#22303b","ui_accent":"#2f6f9f","ui_border":"#d3e0ea","ui_error":"#c65a5a","ui_ok":"#2f8e52","ui_text":"#22303b","ui_tool":"#2f6f9f","ui_warn":"#a17a17"},"lightName":"light-frost","modeSupport":"dynamic","name":"nature-nordic","pack":"zen","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Inter\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"teal","colors":{"background":"#e9f5f2","banner_accent":"#127a7a","banner_border":"#bcd8d4","banner_dim":"#3f6666","banner_text":"#143838","banner_title":"#143838","completion_menu_bg":"#ffffff","input_rule":"#127a7a","prompt":"#143838","response_border":"#3ea0a0","session_border":"#bcd8d4","status_bar_bg":"#d4e8e4","status_bar_text":"#143838","ui_accent":"#127a7a","ui_border":"#bcd8d4","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#143838","ui_tool":"#106666","ui_warn":"#a87a1f"},"darkColors":{"background":"#0a1a24","banner_accent":"#4dd8d8","banner_border":"#14303f","banner_dim":"#7fa8b5","banner_text":"#d8f0f5","banner_title":"#d8f0f5","completion_menu_bg":"#122630","input_rule":"#4dd8d8","prompt":"#d8f0f5","response_border":"#2db4b4","session_border":"#14303f","status_bar_bg":"#081520","status_bar_text":"#d8f0f5","ui_accent":"#4dd8d8","ui_border":"#14303f","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#d8f0f5","ui_tool":"#2db4b4","ui_warn":"#fbbf24"},"darkName":"nature-ocean","description":"Deep sea teal with foam white","energy":"balanced","gatewayDarkName":"theme-picker-nature-ocean-dark","gatewayLightName":"theme-picker-nature-ocean-light","label":"Nature Ocean","lightColors":{"background":"#e9f5f2","banner_accent":"#127a7a","banner_border":"#bcd8d4","banner_dim":"#3f6666","banner_text":"#143838","banner_title":"#143838","completion_menu_bg":"#ffffff","input_rule":"#127a7a","prompt":"#143838","response_border":"#3ea0a0","session_border":"#bcd8d4","status_bar_bg":"#d4e8e4","status_bar_text":"#143838","ui_accent":"#127a7a","ui_border":"#bcd8d4","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#143838","ui_tool":"#106666","ui_warn":"#a87a1f"},"lightName":"light-tide","modeSupport":"dynamic","name":"nature-ocean","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"rose","colors":{"background":"#F6F6FB","banner_accent":"#913990","banner_border":"#D0D0DA","banner_dim":"#62626A","banner_text":"#23232A","banner_title":"#23232A","completion_menu_bg":"#E2E2EC","completion_menu_current_bg":"#DBDBEA","completion_menu_meta_bg":"#E2E2EC","input_rule":"#913990","prompt":"#23232A","response_border":"#913990","session_border":"#D0D0DA","session_label":"#055F5F","shell_dollar":"#055F5F","status_bar_bg":"#ECECF5","status_bar_critical":"#AE083D","status_bar_good":"#027139","status_bar_text":"#23232A","status_bar_warn":"#8F5D00","ui_accent":"#913990","ui_border":"#D0D0DA","ui_error":"#AE083D","ui_ok":"#027139","ui_text":"#23232A","ui_tool":"#055F5F","ui_warn":"#8F5D00"},"darkColors":{"background":"#0a0a0f","banner_accent":"#ff00ff","banner_border":"#ff00ff","banner_dim":"#9f5ebc","banner_text":"#e0e0ff","banner_title":"#00ffff","completion_menu_bg":"#0a0a0f","input_rule":"#ff00ff","prompt":"#e0e0ff","response_border":"#00ffff","session_border":"#7d3c98","shell_dollar":"#00ffff","status_bar_bg":"#05050a","status_bar_text":"#c0c0d0","ui_accent":"#ff00ff","ui_border":"#ff00ff","ui_error":"#ff3366","ui_ok":"#00ff88","ui_text":"#e0e0ff","ui_tool":"#00ffff","ui_warn":"#ffaa00"},"darkName":"neon-ghost","derivedLight":true,"description":"Electric ghost in the machine — hot magenta on void black with cyan whispers","energy":"vivid","gatewayDarkName":"theme-picker-neon-ghost-dark","gatewayLightName":"theme-picker-neon-ghost-light","label":"Neon Ghost","lightColors":{"background":"#F6F6FB","banner_accent":"#913990","banner_border":"#D0D0DA","banner_dim":"#62626A","banner_text":"#23232A","banner_title":"#23232A","completion_menu_bg":"#E2E2EC","completion_menu_current_bg":"#DBDBEA","completion_menu_meta_bg":"#E2E2EC","input_rule":"#913990","prompt":"#23232A","response_border":"#913990","session_border":"#D0D0DA","session_label":"#055F5F","shell_dollar":"#055F5F","status_bar_bg":"#ECECF5","status_bar_critical":"#AE083D","status_bar_good":"#027139","status_bar_text":"#23232A","status_bar_warn":"#8F5D00","ui_accent":"#913990","ui_border":"#D0D0DA","ui_error":"#AE083D","ui_ok":"#027139","ui_text":"#23232A","ui_tool":"#055F5F","ui_warn":"#8F5D00"},"lightName":null,"modeSupport":"dynamic","name":"neon-ghost","pack":"cyberpunk","source":"user","typography":{"fontMono":"\"Fira Code\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Space Grotesk\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"amber","colors":{"background":"#F4F7FB","banner_accent":"#845A03","banner_border":"#CBD1DA","banner_dim":"#5E646A","banner_text":"#20252A","banner_title":"#20252A","completion_menu_bg":"#DDE3EC","completion_menu_current_bg":"#D4DDEA","completion_menu_meta_bg":"#DDE3EC","input_rule":"#845A03","prompt":"#20252A","response_border":"#845A03","session_border":"#CBD1DA","session_label":"#0D614D","shell_dollar":"#0D614D","status_bar_bg":"#E8EDF5","status_bar_critical":"#AF0D24","status_bar_good":"#066E57","status_bar_text":"#20252A","status_bar_warn":"#8A5F0F","ui_accent":"#845A03","ui_border":"#CBD1DA","ui_error":"#AF0D24","ui_ok":"#066E57","ui_text":"#20252A","ui_tool":"#0D614D","ui_warn":"#8A5F0F"},"darkColors":{"background":"#0a1628","banner_accent":"#ffb000","banner_border":"#ffb000","banner_dim":"#6182a3","banner_text":"#d0e0f0","banner_title":"#00d4aa","completion_menu_bg":"#0a1628","input_rule":"#ffb000","prompt":"#d0e0f0","response_border":"#00d4aa","session_border":"#4a6a8a","shell_dollar":"#00d4aa","status_bar_bg":"#050e1a","status_bar_text":"#a8b8c8","ui_accent":"#ffb000","ui_border":"#ffb000","ui_error":"#ff3344","ui_ok":"#00d4aa","ui_text":"#d0e0f0","ui_tool":"#00d4aa","ui_warn":"#ffb000"},"darkName":"netrunner","derivedLight":true,"description":"Jacked into the mainframe — phosphor amber, digital teal, and alert red on deep navy","energy":"vivid","gatewayDarkName":"theme-picker-netrunner-dark","gatewayLightName":"theme-picker-netrunner-light","label":"Netrunner","lightColors":{"background":"#F4F7FB","banner_accent":"#845A03","banner_border":"#CBD1DA","banner_dim":"#5E646A","banner_text":"#20252A","banner_title":"#20252A","completion_menu_bg":"#DDE3EC","completion_menu_current_bg":"#D4DDEA","completion_menu_meta_bg":"#DDE3EC","input_rule":"#845A03","prompt":"#20252A","response_border":"#845A03","session_border":"#CBD1DA","session_label":"#0D614D","shell_dollar":"#0D614D","status_bar_bg":"#E8EDF5","status_bar_critical":"#AF0D24","status_bar_good":"#066E57","status_bar_text":"#20252A","status_bar_warn":"#8A5F0F","ui_accent":"#845A03","ui_border":"#CBD1DA","ui_error":"#AF0D24","ui_ok":"#066E57","ui_text":"#20252A","ui_tool":"#0D614D","ui_warn":"#8A5F0F"},"lightName":null,"modeSupport":"dynamic","name":"netrunner","pack":"cyberpunk","source":"user","typography":{"fontMono":"\"Fira Code\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Space Grotesk\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"neutral","colors":{"background":"#f7f4ec","banner_accent":"#8e623a","banner_border":"#ded7c9","banner_dim":"#6f675c","banner_text":"#2b2620","banner_title":"#2b2620","completion_menu_bg":"#ebe8e0","input_rule":"#8e623a","prompt":"#2b2620","response_border":"#9a6b3f","session_border":"#ded7c9","status_bar_bg":"#f8f5ee","status_bar_text":"#2b2620","ui_accent":"#8e623a","ui_border":"#ded7c9","ui_error":"#c65a5a","ui_ok":"#2f8e52","ui_text":"#2b2620","ui_tool":"#9a6b3f","ui_warn":"#a17a17"},"darkColors":{"background":"#101012","banner_accent":"#787890","banner_border":"#505870","banner_dim":"#808090","banner_text":"#d8d8e0","banner_title":"#d0d0d8","completion_menu_bg":"#101012","input_rule":"#787890","prompt":"#d8d8e0","response_border":"#d0d0d8","session_border":"#383848","status_bar_bg":"#08080a","status_bar_text":"#888898","ui_accent":"#84849c","ui_border":"#505870","ui_error":"#b05850","ui_ok":"#60a070","ui_text":"#d8d8e0","ui_tool":"#6090a0","ui_warn":"#c0a860"},"darkName":"newsprint-noir","description":"1940s detective film — stark off-white text on ink-black, with muted navy and rust accents","energy":"quiet","gatewayDarkName":"theme-picker-newsprint-noir-dark","gatewayLightName":"theme-picker-newsprint-noir-light","label":"Newsprint Noir","lightColors":{"background":"#f7f4ec","banner_accent":"#8e623a","banner_border":"#ded7c9","banner_dim":"#6f675c","banner_text":"#2b2620","banner_title":"#2b2620","completion_menu_bg":"#ebe8e0","input_rule":"#8e623a","prompt":"#2b2620","response_border":"#9a6b3f","session_border":"#ded7c9","status_bar_bg":"#f8f5ee","status_bar_text":"#2b2620","ui_accent":"#8e623a","ui_border":"#ded7c9","ui_error":"#c65a5a","ui_ok":"#2f8e52","ui_text":"#2b2620","ui_tool":"#9a6b3f","ui_warn":"#a17a17"},"lightName":"light-paper","modeSupport":"dynamic","name":"newsprint-noir","pack":"noir","source":"user","typography":{"fontMono":"\"Courier Prime\", \"Courier New\", Courier, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Source Sans 3\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"neutral","colors":{"background":"#F8F7F2","banner_accent":"#71623A","banner_border":"#D4D1C7","banner_dim":"#66635C","banner_text":"#26241D","banner_title":"#26241D","completion_menu_bg":"#E6E3D9","completion_menu_current_bg":"#E1DCCE","completion_menu_meta_bg":"#E6E3D9","input_rule":"#71623A","prompt":"#26241D","response_border":"#71623A","session_border":"#D4D1C7","session_label":"#2D5387","shell_dollar":"#2D5387","status_bar_bg":"#F0EDE4","status_bar_critical":"#9F3235","status_bar_good":"#2F6E2A","status_bar_text":"#26241D","status_bar_warn":"#86620D","ui_accent":"#71623A","ui_border":"#D4D1C7","ui_error":"#9F3235","ui_ok":"#2F6E2A","ui_text":"#26241D","ui_tool":"#2D5387","ui_warn":"#86620D"},"darkColors":{"background":"#0f0f0f","banner_accent":"#787878","banner_border":"#555555","banner_dim":"#7b7b7b","banner_text":"#d0d0d0","banner_title":"#a0a0a0","completion_menu_bg":"#0f0f0f","input_rule":"#555555","prompt":"#d0d0d0","response_border":"#787878","session_border":"#444444","shell_dollar":"#6088c0","status_bar_bg":"#080808","status_bar_text":"#a0a0a0","ui_accent":"#787878","ui_border":"#555555","ui_error":"#c05050","ui_ok":"#6aaa64","ui_text":"#d0d0d0","ui_tool":"#6088c0","ui_warn":"#c8a050"},"darkName":"obsidian","derivedLight":true,"description":"Polished black glass — cool silver text, slate borders, and crimson alerts on pure darkness","energy":"quiet","gatewayDarkName":"theme-picker-obsidian-dark","gatewayLightName":"theme-picker-obsidian-light","label":"Obsidian","lightColors":{"background":"#F8F7F2","banner_accent":"#71623A","banner_border":"#D4D1C7","banner_dim":"#66635C","banner_text":"#26241D","banner_title":"#26241D","completion_menu_bg":"#E6E3D9","completion_menu_current_bg":"#E1DCCE","completion_menu_meta_bg":"#E6E3D9","input_rule":"#71623A","prompt":"#26241D","response_border":"#71623A","session_border":"#D4D1C7","session_label":"#2D5387","shell_dollar":"#2D5387","status_bar_bg":"#F0EDE4","status_bar_critical":"#9F3235","status_bar_good":"#2F6E2A","status_bar_text":"#26241D","status_bar_warn":"#86620D","ui_accent":"#71623A","ui_border":"#D4D1C7","ui_error":"#9F3235","ui_ok":"#2F6E2A","ui_text":"#26241D","ui_tool":"#2D5387","ui_warn":"#86620D"},"lightName":null,"modeSupport":"dynamic","name":"obsidian","pack":"noir","source":"user","typography":{"fontMono":"\"Source Code Pro\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"apricot","colors":{"background":"#fdf1ea","banner_accent":"#b84c24","banner_border":"#e8cdbd","banner_dim":"#8a5f4e","banner_text":"#4a2418","banner_title":"#4a2418","completion_menu_bg":"#ffffff","input_rule":"#b84c24","prompt":"#4a2418","response_border":"#d97a4a","session_border":"#e8cdbd","status_bar_bg":"#f7e5d8","status_bar_text":"#4a2418","ui_accent":"#b84c24","ui_border":"#e8cdbd","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#4a2418","ui_tool":"#a84a2a","ui_warn":"#a87a1f"},"darkColors":{"background":"#201c18","banner_accent":"#e0a080","banner_border":"#d89070","banner_dim":"#948474","banner_text":"#e8d8c8","banner_title":"#f0c8a8","completion_menu_bg":"#201c18","input_rule":"#e0a080","prompt":"#e8d8c8","response_border":"#f0c8a8","session_border":"#584838","status_bar_bg":"#141210","status_bar_text":"#a89080","ui_accent":"#e0a080","ui_border":"#d89070","ui_error":"#d07068","ui_ok":"#90c090","ui_text":"#e8d8c8","ui_tool":"#90b8c0","ui_warn":"#e0b870"},"darkName":"peach-fuzz","description":"Pantone Color of the Year 2024 — soft peach, warm coral, and gentle cream on dark taupe","energy":"balanced","gatewayDarkName":"theme-picker-peach-fuzz-dark","gatewayLightName":"theme-picker-peach-fuzz-light","label":"Peach Fuzz","lightColors":{"background":"#fdf1ea","banner_accent":"#b84c24","banner_border":"#e8cdbd","banner_dim":"#8a5f4e","banner_text":"#4a2418","banner_title":"#4a2418","completion_menu_bg":"#ffffff","input_rule":"#b84c24","prompt":"#4a2418","response_border":"#d97a4a","session_border":"#e8cdbd","status_bar_bg":"#f7e5d8","status_bar_text":"#4a2418","ui_accent":"#b84c24","ui_border":"#e8cdbd","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#4a2418","ui_tool":"#a84a2a","ui_warn":"#a87a1f"},"lightName":"light-peach","modeSupport":"dynamic","name":"peach-fuzz","pack":"retro","source":"user","typography":{"fontMono":"\"Courier Prime\", \"Courier New\", Courier, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"persimmon","colors":{"background":"#F8F7F2","banner_accent":"#AB3514","banner_border":"#D4D1C7","banner_dim":"#6A6161","banner_text":"#2A2222","banner_title":"#2A2222","completion_menu_bg":"#E6E3D9","completion_menu_current_bg":"#E1DCCE","completion_menu_meta_bg":"#E6E3D9","input_rule":"#AB3514","prompt":"#2A2222","response_border":"#AB3514","session_border":"#D4D1C7","session_label":"#932509","shell_dollar":"#932509","status_bar_bg":"#F0EDE4","status_bar_critical":"#AF1112","status_bar_good":"#02720B","status_bar_text":"#2A2222","status_bar_warn":"#9D5206","ui_accent":"#AB3514","ui_border":"#D4D1C7","ui_error":"#AF1112","ui_ok":"#02720B","ui_text":"#2A2222","ui_tool":"#932509","ui_warn":"#9D5206"},"darkColors":{"background":"#0a0a0a","banner_accent":"#ff4400","banner_border":"#cc2222","banner_dim":"#af6360","banner_text":"#e8e0e0","banner_title":"#ffffff","completion_menu_bg":"#0a0a0a","input_rule":"#ff4400","prompt":"#e8e0e0","response_border":"#cc2222","session_border":"#662222","shell_dollar":"#ff6644","status_bar_bg":"#050505","status_bar_text":"#a88888","ui_accent":"#ff4400","ui_border":"#cc2222","ui_error":"#ff2222","ui_ok":"#44cc44","ui_text":"#e8e0e0","ui_tool":"#ff6644","ui_warn":"#ff8800"},"darkName":"red-alert","derivedLight":true,"description":"Klaxon warning — deep crimson, hazard orange, and cold white on near-black, urgent but clean","energy":"vivid","gatewayDarkName":"theme-picker-red-alert-dark","gatewayLightName":"theme-picker-red-alert-light","label":"Red Alert","lightColors":{"background":"#F8F7F2","banner_accent":"#AB3514","banner_border":"#D4D1C7","banner_dim":"#6A6161","banner_text":"#2A2222","banner_title":"#2A2222","completion_menu_bg":"#E6E3D9","completion_menu_current_bg":"#E1DCCE","completion_menu_meta_bg":"#E6E3D9","input_rule":"#AB3514","prompt":"#2A2222","response_border":"#AB3514","session_border":"#D4D1C7","session_label":"#932509","shell_dollar":"#932509","status_bar_bg":"#F0EDE4","status_bar_critical":"#AF1112","status_bar_good":"#02720B","status_bar_text":"#2A2222","status_bar_warn":"#9D5206","ui_accent":"#AB3514","ui_border":"#D4D1C7","ui_error":"#AF1112","ui_ok":"#02720B","ui_text":"#2A2222","ui_tool":"#932509","ui_warn":"#9D5206"},"lightName":null,"modeSupport":"dynamic","name":"red-alert","pack":"cyberpunk","source":"user","typography":{"fontMono":"\"Fira Code\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Space Grotesk\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"amber","colors":{"background":"#faf6ef","banner_accent":"#b15435","banner_border":"#e5dccb","banner_dim":"#7d6f5e","banner_text":"#33291f","banner_title":"#33291f","completion_menu_bg":"#eeeae3","input_rule":"#b15435","prompt":"#33291f","response_border":"#c05b3a","session_border":"#e5dccb","status_bar_bg":"#faf7f0","status_bar_text":"#33291f","ui_accent":"#b15435","ui_border":"#e5dccb","ui_error":"#d05f5f","ui_ok":"#2f8e52","ui_text":"#33291f","ui_tool":"#c05b3a","ui_warn":"#a17a17"},"darkColors":{"background":"#1e1814","banner_accent":"#8a7050","banner_border":"#6b8a5a","banner_dim":"#928070","banner_text":"#d8d0c0","banner_title":"#a0c080","completion_menu_bg":"#1e1814","input_rule":"#6b8a5a","prompt":"#d8d0c0","response_border":"#a0c080","session_border":"#4a3828","status_bar_bg":"#14100c","status_bar_text":"#a09880","ui_accent":"#a28868","ui_border":"#6b8a5a","ui_error":"#b87050","ui_ok":"#90b870","ui_text":"#d8d0c0","ui_tool":"#80a868","ui_warn":"#c8a050"},"darkName":"redwood","description":"Ancient forest floor — deep bark brown, moss green, and dappled amber light","energy":"quiet","gatewayDarkName":"theme-picker-redwood-dark","gatewayLightName":"theme-picker-redwood-light","label":"Redwood","lightColors":{"background":"#faf6ef","banner_accent":"#b15435","banner_border":"#e5dccb","banner_dim":"#7d6f5e","banner_text":"#33291f","banner_title":"#33291f","completion_menu_bg":"#eeeae3","input_rule":"#b15435","prompt":"#33291f","response_border":"#c05b3a","session_border":"#e5dccb","status_bar_bg":"#faf7f0","status_bar_text":"#33291f","ui_accent":"#b15435","ui_border":"#e5dccb","ui_error":"#d05f5f","ui_ok":"#2f8e52","ui_text":"#33291f","ui_tool":"#c05b3a","ui_warn":"#a17a17"},"lightName":"light-cream","modeSupport":"dynamic","name":"redwood","pack":"earth","source":"user","typography":{"fontMono":"\"Cascadia Mono\", Consolas, \"SF Mono\", monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Source Sans 3\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"amber","colors":{"background":"#faf5e8","banner_accent":"#8a5f0c","banner_border":"#ddd0b4","banner_dim":"#7a6a4a","banner_text":"#4a3a1e","banner_title":"#4a3a1e","completion_menu_bg":"#ffffff","input_rule":"#8a5f0c","prompt":"#4a3a1e","response_border":"#b98d2e","session_border":"#ddd0b4","status_bar_bg":"#f0e8d2","status_bar_text":"#4a3a1e","ui_accent":"#8a5f0c","ui_border":"#ddd0b4","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#4a3a1e","ui_tool":"#7a5a10","ui_warn":"#a87a1f"},"darkColors":{"background":"#150d04","banner_accent":"#ffc37d","banner_border":"#3a2810","banner_dim":"#a07c45","banner_text":"#ffe8c8","banner_title":"#ffe8c8","completion_menu_bg":"#231a10","input_rule":"#ffc37d","prompt":"#ffe8c8","response_border":"#ff9d2e","session_border":"#3a2810","status_bar_bg":"#130c04","status_bar_text":"#ffe8c8","ui_accent":"#ffc37d","ui_border":"#3a2810","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#ffe8c8","ui_tool":"#ff9d2e","ui_warn":"#fbbf24"},"darkName":"retro-amber","description":"Amber CRT glow on near-black","energy":"balanced","gatewayDarkName":"theme-picker-retro-amber-dark","gatewayLightName":"theme-picker-retro-amber-light","label":"Retro Amber","lightColors":{"background":"#faf5e8","banner_accent":"#8a5f0c","banner_border":"#ddd0b4","banner_dim":"#7a6a4a","banner_text":"#4a3a1e","banner_title":"#4a3a1e","completion_menu_bg":"#ffffff","input_rule":"#8a5f0c","prompt":"#4a3a1e","response_border":"#b98d2e","session_border":"#ddd0b4","status_bar_bg":"#f0e8d2","status_bar_text":"#4a3a1e","ui_accent":"#8a5f0c","ui_border":"#ddd0b4","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#4a3a1e","ui_tool":"#7a5a10","ui_warn":"#a87a1f"},"lightName":"light-honey","modeSupport":"dynamic","name":"retro-amber","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"cobalt","colors":{"background":"#e7edf5","banner_accent":"#3a5f8a","banner_border":"#c2d0de","banner_dim":"#52637a","banner_text":"#1e2f47","banner_title":"#1e2f47","completion_menu_bg":"#ffffff","input_rule":"#3a5f8a","prompt":"#1e2f47","response_border":"#6a88a8","session_border":"#c2d0de","status_bar_bg":"#d6e0ec","status_bar_text":"#1e2f47","ui_accent":"#3a5f8a","ui_border":"#c2d0de","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#1e2f47","ui_tool":"#2f5078","ui_warn":"#a87a1f"},"darkColors":{"background":"#04081a","banner_accent":"#8ccaff","banner_border":"#122452","banner_dim":"#6a86b0","banner_text":"#d6e6ff","banner_title":"#d6e6ff","completion_menu_bg":"#111528","input_rule":"#8ccaff","prompt":"#d6e6ff","response_border":"#44aaff","session_border":"#122452","status_bar_bg":"#040717","status_bar_text":"#d6e6ff","ui_accent":"#8ccaff","ui_border":"#122452","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#d6e6ff","ui_tool":"#44aaff","ui_warn":"#fbbf24"},"darkName":"retro-blue","description":"Commodore-style bright blue","energy":"balanced","gatewayDarkName":"theme-picker-retro-blue-dark","gatewayLightName":"theme-picker-retro-blue-light","label":"Retro Blue","lightColors":{"background":"#e7edf5","banner_accent":"#3a5f8a","banner_border":"#c2d0de","banner_dim":"#52637a","banner_text":"#1e2f47","banner_title":"#1e2f47","completion_menu_bg":"#ffffff","input_rule":"#3a5f8a","prompt":"#1e2f47","response_border":"#6a88a8","session_border":"#c2d0de","status_bar_bg":"#d6e0ec","status_bar_text":"#1e2f47","ui_accent":"#3a5f8a","ui_border":"#c2d0de","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#1e2f47","ui_tool":"#2f5078","ui_warn":"#a87a1f"},"lightName":"light-denim","modeSupport":"dynamic","name":"retro-blue","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"fern","colors":{"background":"#f2faf5","banner_accent":"#267e58","banner_border":"#d3e8dd","banner_dim":"#5b7569","banner_text":"#1e2b25","banner_title":"#1e2b25","completion_menu_bg":"#e5eee9","input_rule":"#267e58","prompt":"#1e2b25","response_border":"#2f9e6e","session_border":"#d3e8dd","status_bar_bg":"#f3faf6","status_bar_text":"#1e2b25","ui_accent":"#267e58","ui_border":"#d3e8dd","ui_error":"#d05f5f","ui_ok":"#2f8e52","ui_text":"#1e2b25","ui_tool":"#2f9e6e","ui_warn":"#a17a17"},"darkColors":{"background":"#0a1208","banner_accent":"#7dffa8","banner_border":"#17331c","banner_dim":"#5f8f6a","banner_text":"#c8ffd5","banner_title":"#c8ffd5","completion_menu_bg":"#152014","input_rule":"#7dffa8","prompt":"#c8ffd5","response_border":"#33ff66","session_border":"#17331c","status_bar_bg":"#091007","status_bar_text":"#c8ffd5","ui_accent":"#7dffa8","ui_border":"#17331c","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#c8ffd5","ui_tool":"#33ff66","ui_warn":"#fbbf24"},"darkName":"retro-terminal","description":"Classic green phosphor terminal","energy":"vivid","gatewayDarkName":"theme-picker-retro-terminal-dark","gatewayLightName":"theme-picker-retro-terminal-light","label":"Retro Terminal","lightColors":{"background":"#f2faf5","banner_accent":"#267e58","banner_border":"#d3e8dd","banner_dim":"#5b7569","banner_text":"#1e2b25","banner_title":"#1e2b25","completion_menu_bg":"#e5eee9","input_rule":"#267e58","prompt":"#1e2b25","response_border":"#2f9e6e","session_border":"#d3e8dd","status_bar_bg":"#f3faf6","status_bar_text":"#1e2b25","ui_accent":"#267e58","ui_border":"#d3e8dd","ui_error":"#d05f5f","ui_ok":"#2f8e52","ui_text":"#1e2b25","ui_tool":"#2f9e6e","ui_warn":"#a17a17"},"lightName":"light-mint","modeSupport":"dynamic","name":"retro-terminal","pack":"retro","source":"user","typography":{"fontMono":"\"Courier Prime\", \"Courier New\", Courier, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"persimmon","colors":{"background":"#fafaf5","banner_accent":"#cc3333","banner_border":"#888888","banner_dim":"#737373","banner_text":"#1a1a1a","banner_title":"#1a1a1a","completion_menu_bg":"#fafaf5","input_rule":"#cc3333","prompt":"#1a1a1a","response_border":"#888888","session_border":"#aaaaaa","shell_dollar":"#336688","status_bar_bg":"#efefe8","status_bar_text":"#555555","ui_accent":"#cc3333","ui_border":"#888888","ui_error":"#cc3333","ui_ok":"#408040","ui_text":"#1a1a1a","ui_tool":"#336688","ui_warn":"#aa6622"},"darkColors":{"background":"#101009","banner_accent":"#F9776E","banner_border":"#36362E","banner_dim":"#A19E96","banner_text":"#EEEBE2","banner_title":"#EEEBE2","completion_menu_bg":"#242417","completion_menu_current_bg":"#2C2B1B","completion_menu_meta_bg":"#242417","input_rule":"#F9776E","prompt":"#EEEBE2","response_border":"#F9776E","session_border":"#36362E","session_label":"#83B8DE","shell_dollar":"#83B8DE","status_bar_bg":"#1D1C11","status_bar_critical":"#FF645D","status_bar_good":"#76B875","status_bar_text":"#EEEBE2","status_bar_warn":"#E79F5F","ui_accent":"#F9776E","ui_border":"#36362E","ui_error":"#FF645D","ui_ok":"#76B875","ui_text":"#EEEBE2","ui_tool":"#83B8DE","ui_warn":"#E79F5F"},"darkName":null,"derivedDark":true,"description":"Japanese washi — off-white paper, sumi ink black, and a single vermilion accent","energy":"vivid","gatewayDarkName":"theme-picker-rice-paper-dark","gatewayLightName":"theme-picker-rice-paper-light","label":"Rice Paper","lightColors":{"background":"#fafaf5","banner_accent":"#cc3333","banner_border":"#888888","banner_dim":"#737373","banner_text":"#1a1a1a","banner_title":"#1a1a1a","completion_menu_bg":"#fafaf5","input_rule":"#cc3333","prompt":"#1a1a1a","response_border":"#888888","session_border":"#aaaaaa","shell_dollar":"#336688","status_bar_bg":"#efefe8","status_bar_text":"#555555","ui_accent":"#cc3333","ui_border":"#888888","ui_error":"#cc3333","ui_ok":"#408040","ui_text":"#1a1a1a","ui_tool":"#336688","ui_warn":"#aa6622"},"lightName":"rice-paper","modeSupport":"dynamic","name":"rice-paper","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Source Sans 3\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"apricot","colors":{"background":"#F9F6F2","banner_accent":"#974C07","banner_border":"#D6D0C7","banner_dim":"#67635C","banner_text":"#27231E","banner_title":"#27231E","completion_menu_bg":"#E8E2D9","completion_menu_current_bg":"#E4DBCE","completion_menu_meta_bg":"#E8E2D9","input_rule":"#974C07","prompt":"#27231E","response_border":"#974C07","session_border":"#D6D0C7","session_label":"#385572","shell_dollar":"#385572","status_bar_bg":"#F1ECE4","status_bar_critical":"#95401F","status_bar_good":"#456A23","status_bar_text":"#27231E","status_bar_warn":"#8B6005","ui_accent":"#974C07","ui_border":"#D6D0C7","ui_error":"#95401F","ui_ok":"#456A23","ui_text":"#27231E","ui_tool":"#385572","ui_warn":"#8B6005"},"darkColors":{"background":"#1e1a14","banner_accent":"#c87840","banner_border":"#b89060","banner_dim":"#9a7c6b","banner_text":"#e8dcc8","banner_title":"#d8b880","completion_menu_bg":"#1e1a14","input_rule":"#c87840","prompt":"#e8dcc8","response_border":"#d8b880","session_border":"#5a4030","shell_dollar":"#80a0c0","status_bar_bg":"#14100c","status_bar_text":"#b0a080","ui_accent":"#c87840","ui_border":"#b89060","ui_error":"#b05838","ui_ok":"#80a860","ui_text":"#e8dcc8","ui_tool":"#80a0c0","ui_warn":"#d8a040"},"darkName":"sandstone","derivedLight":true,"description":"Desert canyon at golden hour — warm terracotta, pale sand, and deep shadowed rust","energy":"balanced","gatewayDarkName":"theme-picker-sandstone-dark","gatewayLightName":"theme-picker-sandstone-light","label":"Sandstone","lightColors":{"background":"#F9F6F2","banner_accent":"#974C07","banner_border":"#D6D0C7","banner_dim":"#67635C","banner_text":"#27231E","banner_title":"#27231E","completion_menu_bg":"#E8E2D9","completion_menu_current_bg":"#E4DBCE","completion_menu_meta_bg":"#E8E2D9","input_rule":"#974C07","prompt":"#27231E","response_border":"#974C07","session_border":"#D6D0C7","session_label":"#385572","shell_dollar":"#385572","status_bar_bg":"#F1ECE4","status_bar_critical":"#95401F","status_bar_good":"#456A23","status_bar_text":"#27231E","status_bar_warn":"#8B6005","ui_accent":"#974C07","ui_border":"#D6D0C7","ui_error":"#95401F","ui_ok":"#456A23","ui_text":"#27231E","ui_tool":"#385572","ui_warn":"#8B6005"},"lightName":null,"modeSupport":"dynamic","name":"sandstone","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"teal","colors":{"background":"#F3F8F6","banner_accent":"#327255","banner_border":"#C8D4D0","banner_dim":"#5D6663","banner_text":"#1E2623","banner_title":"#1E2623","completion_menu_bg":"#DAE6E2","completion_menu_current_bg":"#D0E1DB","completion_menu_meta_bg":"#DAE6E2","input_rule":"#327255","prompt":"#1E2623","response_border":"#327255","session_border":"#C8D4D0","session_label":"#235B69","shell_dollar":"#235B69","status_bar_bg":"#E5F0EC","status_bar_critical":"#894842","status_bar_good":"#2E6C42","status_bar_text":"#1E2623","status_bar_warn":"#7C662F","ui_accent":"#327255","ui_border":"#C8D4D0","ui_error":"#894842","ui_ok":"#2E6C42","ui_text":"#1E2623","ui_tool":"#235B69","ui_warn":"#7C662F"},"darkColors":{"background":"#1a201e","banner_accent":"#78b898","banner_border":"#68a890","banner_dim":"#6b8d7b","banner_text":"#c8e0d8","banner_title":"#90d0b8","completion_menu_bg":"#1a201e","input_rule":"#78b898","prompt":"#c8e0d8","response_border":"#90d0b8","session_border":"#385848","shell_dollar":"#80b8c8","status_bar_bg":"#101614","status_bar_text":"#88a098","ui_accent":"#78b898","ui_border":"#68a890","ui_error":"#d08880","ui_ok":"#90d0a0","ui_text":"#c8e0d8","ui_tool":"#80b8c8","ui_warn":"#d0b880"},"darkName":"seafoam-silk","derivedLight":true,"description":"Tide pool at dawn — soft seafoam green, pale sand, and gentle coral on dark teal-gray","energy":"balanced","gatewayDarkName":"theme-picker-seafoam-silk-dark","gatewayLightName":"theme-picker-seafoam-silk-light","label":"Seafoam Silk","lightColors":{"background":"#F3F8F6","banner_accent":"#327255","banner_border":"#C8D4D0","banner_dim":"#5D6663","banner_text":"#1E2623","banner_title":"#1E2623","completion_menu_bg":"#DAE6E2","completion_menu_current_bg":"#D0E1DB","completion_menu_meta_bg":"#DAE6E2","input_rule":"#327255","prompt":"#1E2623","response_border":"#327255","session_border":"#C8D4D0","session_label":"#235B69","shell_dollar":"#235B69","status_bar_bg":"#E5F0EC","status_bar_critical":"#894842","status_bar_good":"#2E6C42","status_bar_text":"#1E2623","status_bar_warn":"#7C662F","ui_accent":"#327255","ui_border":"#C8D4D0","ui_error":"#894842","ui_ok":"#2E6C42","ui_text":"#1E2623","ui_tool":"#235B69","ui_warn":"#7C662F"},"lightName":null,"modeSupport":"dynamic","name":"seafoam-silk","pack":"earth","source":"user","typography":{"fontMono":"\"Cascadia Mono\", Consolas, \"SF Mono\", monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Source Sans 3\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"amber","colors":{"background":"#FAF6F3","banner_accent":"#7C5D2D","banner_border":"#D9CFC8","banner_dim":"#66635C","banner_text":"#27241E","banner_title":"#27241E","completion_menu_bg":"#EBE1DA","completion_menu_current_bg":"#E7D9D0","completion_menu_meta_bg":"#EBE1DA","input_rule":"#7C5D2D","prompt":"#27241E","response_border":"#7C5D2D","session_border":"#D9CFC8","session_label":"#385B4B","shell_dollar":"#385B4B","status_bar_bg":"#F4EBE5","status_bar_critical":"#894B2B","status_bar_good":"#4B682A","status_bar_text":"#27241E","status_bar_warn":"#866128","ui_accent":"#7C5D2D","ui_border":"#D9CFC8","ui_error":"#894B2B","ui_ok":"#4B682A","ui_text":"#27241E","ui_tool":"#385B4B","ui_warn":"#866128"},"darkColors":{"background":"#1a1410","banner_accent":"#907040","banner_border":"#705830","banner_dim":"#907b68","banner_text":"#d0c0a0","banner_title":"#c09860","completion_menu_bg":"#1a1410","input_rule":"#907040","prompt":"#d0c0a0","response_border":"#c09860","session_border":"#3a2818","shell_dollar":"#80a090","status_bar_bg":"#0e0a08","status_bar_text":"#907850","ui_accent":"#907040","ui_border":"#705830","ui_error":"#a06040","ui_ok":"#80a060","ui_text":"#d0c0a0","ui_tool":"#80a090","ui_warn":"#c09860"},"darkName":"single-malt","derivedLight":true,"description":"Warm whiskey in a dark room — amber on deep brown-black, one color, perfectly restrained","energy":"balanced","gatewayDarkName":"theme-picker-single-malt-dark","gatewayLightName":"theme-picker-single-malt-light","label":"Single Malt","lightColors":{"background":"#FAF6F3","banner_accent":"#7C5D2D","banner_border":"#D9CFC8","banner_dim":"#66635C","banner_text":"#27241E","banner_title":"#27241E","completion_menu_bg":"#EBE1DA","completion_menu_current_bg":"#E7D9D0","completion_menu_meta_bg":"#EBE1DA","input_rule":"#7C5D2D","prompt":"#27241E","response_border":"#7C5D2D","session_border":"#D9CFC8","session_label":"#385B4B","shell_dollar":"#385B4B","status_bar_bg":"#F4EBE5","status_bar_critical":"#894B2B","status_bar_good":"#4B682A","status_bar_text":"#27241E","status_bar_warn":"#866128","ui_accent":"#7C5D2D","ui_border":"#D9CFC8","ui_error":"#894B2B","ui_ok":"#4B682A","ui_text":"#27241E","ui_tool":"#385B4B","ui_warn":"#866128"},"lightName":null,"modeSupport":"dynamic","name":"single-malt","pack":"earth","source":"user","typography":{"fontMono":"\"Cascadia Mono\", Consolas, \"SF Mono\", monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Source Sans 3\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"neutral","colors":{"background":"#eef2f6","banner_accent":"#4a6a85","banner_border":"#ccd6de","banner_dim":"#5a6a7a","banner_text":"#24313d","banner_title":"#24313d","completion_menu_bg":"#ffffff","input_rule":"#4a6a85","prompt":"#24313d","response_border":"#7890a5","session_border":"#ccd6de","status_bar_bg":"#dbe2e8","status_bar_text":"#24313d","ui_accent":"#4a6a85","ui_border":"#ccd6de","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#24313d","ui_tool":"#3e5a72","ui_warn":"#a87a1f"},"darkColors":{"background":"#1c1e22","banner_accent":"#687488","banner_border":"#444a54","banner_dim":"#888e98","banner_text":"#c0c4cc","banner_title":"#a0a8b4","completion_menu_bg":"#1c1e22","input_rule":"#687488","prompt":"#c0c4cc","response_border":"#a0a8b4","session_border":"#343a44","status_bar_bg":"#121418","status_bar_text":"#808488","ui_accent":"#808ca0","ui_border":"#444a54","ui_error":"#907a7a","ui_ok":"#7a907a","ui_text":"#c0c4cc","ui_tool":"#687488","ui_warn":"#908a70"},"darkName":"slate-mist","description":"Fogged window — soft blue-gray monochrome with barely-there contrast, calm and quiet","energy":"quiet","gatewayDarkName":"theme-picker-slate-mist-dark","gatewayLightName":"theme-picker-slate-mist-light","label":"Slate Mist","lightColors":{"background":"#eef2f6","banner_accent":"#4a6a85","banner_border":"#ccd6de","banner_dim":"#5a6a7a","banner_text":"#24313d","banner_title":"#24313d","completion_menu_bg":"#ffffff","input_rule":"#4a6a85","prompt":"#24313d","response_border":"#7890a5","session_border":"#ccd6de","status_bar_bg":"#dbe2e8","status_bar_text":"#24313d","ui_accent":"#4a6a85","ui_border":"#ccd6de","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#24313d","ui_tool":"#3e5a72","ui_warn":"#a87a1f"},"lightName":"light-mist","modeSupport":"dynamic","name":"slate-mist","pack":"zen","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Inter\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"persimmon","colors":{"background":"#F3F8FA","banner_accent":"#A63B0E","banner_border":"#C8D3D7","banner_dim":"#66635C","banner_text":"#26241E","banner_title":"#26241E","completion_menu_bg":"#D9E5E9","completion_menu_current_bg":"#CFE0E6","completion_menu_meta_bg":"#D9E5E9","input_rule":"#A63B0E","prompt":"#26241E","response_border":"#A63B0E","session_border":"#C8D3D7","session_label":"#04578A","shell_dollar":"#04578A","status_bar_bg":"#E5EFF2","status_bar_critical":"#AF1016","status_bar_good":"#586504","status_bar_text":"#26241E","status_bar_warn":"#846306","ui_accent":"#A63B0E","ui_border":"#C8D3D7","ui_error":"#AF1016","ui_ok":"#586504","ui_text":"#26241E","ui_tool":"#04578A","ui_warn":"#846306"},"darkColors":{"background":"#002b36","banner_accent":"#cb4b16","banner_border":"#b58900","banner_dim":"#7a9198","banner_text":"#eee8d5","banner_title":"#fdf6e3","completion_menu_bg":"#002b36","input_rule":"#cb4b16","prompt":"#eee8d5","response_border":"#b58900","session_border":"#586e75","shell_dollar":"#268bd2","status_bar_bg":"#001b24","status_bar_text":"#839496","ui_accent":"#cb4b16","ui_border":"#b58900","ui_error":"#dc322f","ui_ok":"#859900","ui_text":"#eee8d5","ui_tool":"#268bd2","ui_warn":"#b58900"},"darkName":"solar-flare","derivedLight":true,"description":"Intense dark solarized — deep navy background with blazing amber, cyan, and magenta signals","energy":"vivid","gatewayDarkName":"theme-picker-solar-flare-dark","gatewayLightName":"theme-picker-solar-flare-light","label":"Solar Flare","lightColors":{"background":"#F3F8FA","banner_accent":"#A63B0E","banner_border":"#C8D3D7","banner_dim":"#66635C","banner_text":"#26241E","banner_title":"#26241E","completion_menu_bg":"#D9E5E9","completion_menu_current_bg":"#CFE0E6","completion_menu_meta_bg":"#D9E5E9","input_rule":"#A63B0E","prompt":"#26241E","response_border":"#A63B0E","session_border":"#C8D3D7","session_label":"#04578A","shell_dollar":"#04578A","status_bar_bg":"#E5EFF2","status_bar_critical":"#AF1016","status_bar_good":"#586504","status_bar_text":"#26241E","status_bar_warn":"#846306","ui_accent":"#A63B0E","ui_border":"#C8D3D7","ui_error":"#AF1016","ui_ok":"#586504","ui_text":"#26241E","ui_tool":"#04578A","ui_warn":"#846306"},"lightName":null,"modeSupport":"dynamic","name":"solar-flare","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"cobalt","colors":{"background":"#f7f3ee","banner_accent":"#2a5da8","banner_border":"#d8d0c4","banner_dim":"#6b6b78","banner_text":"#141414","banner_title":"#141414","completion_menu_bg":"#ede9e4","input_rule":"#2a5da8","prompt":"#141414","response_border":"#2a5da8","session_border":"#d8d0c4","status_bar_bg":"#ede9e4","status_bar_text":"#141414","ui_accent":"#2a5da8","ui_border":"#d8d0c4","ui_error":"#d36060","ui_ok":"#3fbd6d","ui_text":"#141414","ui_tool":"#1f4a86","ui_warn":"#bc8f1b"},"darkColors":{"background":"#141420","banner_accent":"#50a0d0","banner_border":"#c0a050","banner_dim":"#808090","banner_text":"#d8d0c8","banner_title":"#e07050","completion_menu_bg":"#141420","input_rule":"#c0a050","prompt":"#d8d0c8","response_border":"#e07050","session_border":"#383848","status_bar_bg":"#0a0a14","status_bar_text":"#908878","ui_accent":"#50a0d0","ui_border":"#c0a050","ui_error":"#c05050","ui_ok":"#60b870","ui_text":"#d8d0c8","ui_tool":"#50a0d0","ui_warn":"#c0a050"},"darkName":"stained-glass","description":"Cathedral window — jewel tones of sapphire, ruby, emerald, and amber on dark lead","energy":"balanced","gatewayDarkName":"theme-picker-stained-glass-dark","gatewayLightName":"theme-picker-stained-glass-light","label":"Stained Glass","lightColors":{"background":"#f7f3ee","banner_accent":"#2a5da8","banner_border":"#d8d0c4","banner_dim":"#6b6b78","banner_text":"#141414","banner_title":"#141414","completion_menu_bg":"#ede9e4","input_rule":"#2a5da8","prompt":"#141414","response_border":"#2a5da8","session_border":"#d8d0c4","status_bar_bg":"#ede9e4","status_bar_text":"#141414","ui_accent":"#2a5da8","ui_border":"#d8d0c4","ui_error":"#d36060","ui_ok":"#3fbd6d","ui_text":"#141414","ui_tool":"#1f4a86","ui_warn":"#bc8f1b"},"lightName":"light-stained-glass","modeSupport":"dynamic","name":"stained-glass","pack":"noir","source":"user","typography":{"fontMono":"\"Source Code Pro\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"neutral","colors":{"background":"#f2f2f0","banner_accent":"#6e6e68","banner_border":"#d2d2cc","banner_dim":"#5f5f5a","banner_text":"#2c2c2a","banner_title":"#2c2c2a","completion_menu_bg":"#ffffff","input_rule":"#6e6e68","prompt":"#2c2c2a","response_border":"#94948e","session_border":"#d2d2cc","status_bar_bg":"#e2e2dc","status_bar_text":"#2c2c2a","ui_accent":"#6e6e68","ui_border":"#d2d2cc","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#2c2c2a","ui_tool":"#5e5e58","ui_warn":"#a87a1f"},"darkColors":{"background":"#18181a","banner_accent":"#707078","banner_border":"#4a4a50","banner_dim":"#88888c","banner_text":"#c0c0c8","banner_title":"#a0a0a8","completion_menu_bg":"#18181a","input_rule":"#707078","prompt":"#c0c0c8","response_border":"#a0a0a8","session_border":"#343438","status_bar_bg":"#0e0e10","status_bar_text":"#808088","ui_accent":"#888890","ui_border":"#4a4a50","ui_error":"#a07070","ui_ok":"#78a078","ui_text":"#c0c0c8","ui_tool":"#7088a0","ui_warn":"#a09860"},"darkName":"steel-thread","description":"Machined metal — cool, precise silver on dark gunmetal with zero warmth","energy":"quiet","gatewayDarkName":"theme-picker-steel-thread-dark","gatewayLightName":"theme-picker-steel-thread-light","label":"Steel Thread","lightColors":{"background":"#f2f2f0","banner_accent":"#6e6e68","banner_border":"#d2d2cc","banner_dim":"#5f5f5a","banner_text":"#2c2c2a","banner_title":"#2c2c2a","completion_menu_bg":"#ffffff","input_rule":"#6e6e68","prompt":"#2c2c2a","response_border":"#94948e","session_border":"#d2d2cc","status_bar_bg":"#e2e2dc","status_bar_text":"#2c2c2a","ui_accent":"#6e6e68","ui_border":"#d2d2cc","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#2c2c2a","ui_tool":"#5e5e58","ui_warn":"#a87a1f"},"lightName":"light-ash","modeSupport":"dynamic","name":"steel-thread","pack":"retro","source":"user","typography":{"fontMono":"\"Courier Prime\", \"Courier New\", Courier, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"gold","colors":{"background":"#F9F6F2","banner_accent":"#765F38","banner_border":"#D5D0C7","banner_dim":"#66635C","banner_text":"#26241E","banner_title":"#26241E","completion_menu_bg":"#E7E2D9","completion_menu_current_bg":"#E3DCCE","completion_menu_meta_bg":"#E7E2D9","input_rule":"#765F38","prompt":"#26241E","response_border":"#765F38","session_border":"#D5D0C7","session_label":"#385B4B","shell_dollar":"#385B4B","status_bar_bg":"#F1ECE4","status_bar_critical":"#954028","status_bar_good":"#4B682A","status_bar_text":"#26241E","status_bar_warn":"#836401","ui_accent":"#765F38","ui_border":"#D5D0C7","ui_error":"#954028","ui_ok":"#4B682A","ui_text":"#26241E","ui_tool":"#385B4B","ui_warn":"#836401"},"darkColors":{"background":"#2a2418","banner_accent":"#a08860","banner_border":"#8a7850","banner_dim":"#9a896d","banner_text":"#e0d8c0","banner_title":"#c8b890","completion_menu_bg":"#2a2418","input_rule":"#a08860","prompt":"#e0d8c0","response_border":"#c8b890","session_border":"#5a4a30","shell_dollar":"#80a090","status_bar_bg":"#1a1810","status_bar_text":"#a09870","ui_accent":"#a08860","ui_border":"#8a7850","ui_error":"#b05840","ui_ok":"#80a060","ui_text":"#e0d8c0","ui_tool":"#80a090","ui_warn":"#c0a050"},"darkName":"typewriter-cream","derivedLight":true,"description":"Aged manuscript — warm cream paper background with faded ink, sepia accents, and soft rust","energy":"balanced","gatewayDarkName":"theme-picker-typewriter-cream-dark","gatewayLightName":"theme-picker-typewriter-cream-light","label":"Typewriter Cream","lightColors":{"background":"#F9F6F2","banner_accent":"#765F38","banner_border":"#D5D0C7","banner_dim":"#66635C","banner_text":"#26241E","banner_title":"#26241E","completion_menu_bg":"#E7E2D9","completion_menu_current_bg":"#E3DCCE","completion_menu_meta_bg":"#E7E2D9","input_rule":"#765F38","prompt":"#26241E","response_border":"#765F38","session_border":"#D5D0C7","session_label":"#385B4B","shell_dollar":"#385B4B","status_bar_bg":"#F1ECE4","status_bar_critical":"#954028","status_bar_good":"#4B682A","status_bar_text":"#26241E","status_bar_warn":"#836401","ui_accent":"#765F38","ui_border":"#D5D0C7","ui_error":"#954028","ui_ok":"#4B682A","ui_text":"#26241E","ui_tool":"#385B4B","ui_warn":"#836401"},"lightName":null,"modeSupport":"dynamic","name":"typewriter-cream","pack":"retro","source":"user","typography":{"fontMono":"\"Courier Prime\", \"Courier New\", Courier, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Source Sans 3\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"rose","colors":{"background":"#e7f7f4","banner_accent":"#0b7171","banner_border":"#b8ded8","banner_dim":"#3f6b6b","banner_text":"#123c3c","banner_title":"#123c3c","completion_menu_bg":"#ffffff","input_rule":"#0b7171","prompt":"#123c3c","response_border":"#2e9e9e","session_border":"#b8ded8","status_bar_bg":"#d4eeea","status_bar_text":"#123c3c","ui_accent":"#0b7171","ui_border":"#b8ded8","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#123c3c","ui_tool":"#0f5f5f","ui_warn":"#a87a1f"},"darkColors":{"background":"#1a1a28","banner_accent":"#ff6ac1","banner_border":"#ff6ac1","banner_dim":"#9686b6","banner_text":"#d8d8f0","banner_title":"#66d9ef","completion_menu_bg":"#1a1a28","input_rule":"#ff6ac1","prompt":"#d8d8f0","response_border":"#66d9ef","session_border":"#5a4a7a","status_bar_bg":"#101018","status_bar_text":"#9898b0","ui_accent":"#ff6ac1","ui_border":"#ff6ac1","ui_error":"#f92672","ui_ok":"#a6e22e","ui_text":"#d8d8f0","ui_tool":"#66d9ef","ui_warn":"#e6db74"},"darkName":"vaporwave-mall","description":"Abandoned 90s shopping mall — seafoam, mauve, and chrome on checkerboard dark","energy":"vivid","gatewayDarkName":"theme-picker-vaporwave-mall-dark","gatewayLightName":"theme-picker-vaporwave-mall-light","label":"Vaporwave Mall","lightColors":{"background":"#e7f7f4","banner_accent":"#0b7171","banner_border":"#b8ded8","banner_dim":"#3f6b6b","banner_text":"#123c3c","banner_title":"#123c3c","completion_menu_bg":"#ffffff","input_rule":"#0b7171","prompt":"#123c3c","response_border":"#2e9e9e","session_border":"#b8ded8","status_bar_bg":"#d4eeea","status_bar_text":"#123c3c","ui_accent":"#0b7171","ui_border":"#b8ded8","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#123c3c","ui_tool":"#0f5f5f","ui_warn":"#a87a1f"},"lightName":"light-aqua","modeSupport":"dynamic","name":"vaporwave-mall","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"teal","colors":{"background":"#f0faf6","banner_accent":"#0d7a4e","banner_border":"#cfe8dd","banner_dim":"#3f6b5c","banner_text":"#141414","banner_title":"#141414","completion_menu_bg":"#e6f0ec","input_rule":"#0d7a4e","prompt":"#141414","response_border":"#0d7a4e","session_border":"#cfe8dd","status_bar_bg":"#e6f0ec","status_bar_text":"#141414","ui_accent":"#0d7a4e","ui_border":"#cfe8dd","ui_error":"#d36060","ui_ok":"#3fbd6d","ui_text":"#141414","ui_tool":"#0a5c3c","ui_warn":"#bc8f1b"},"darkColors":{"background":"#081420","banner_accent":"#6dffce","banner_border":"#123044","banner_dim":"#7fa3c9","banner_text":"#e0f7ef","banner_title":"#e0f7ef","completion_menu_bg":"#15222c","input_rule":"#6dffce","prompt":"#e0f7ef","response_border":"#00e5a0","session_border":"#123044","status_bar_bg":"#07121d","status_bar_text":"#e0f7ef","ui_accent":"#6dffce","ui_border":"#123044","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#e0f7ef","ui_tool":"#00e5a0","ui_warn":"#fbbf24"},"darkName":"vibrant-neon","description":"Electric green on deep teal-black","energy":"vivid","gatewayDarkName":"theme-picker-vibrant-neon-dark","gatewayLightName":"theme-picker-vibrant-neon-light","label":"Vibrant Neon","lightColors":{"background":"#f0faf6","banner_accent":"#0d7a4e","banner_border":"#cfe8dd","banner_dim":"#3f6b5c","banner_text":"#141414","banner_title":"#141414","completion_menu_bg":"#e6f0ec","input_rule":"#0d7a4e","prompt":"#141414","response_border":"#0d7a4e","session_border":"#cfe8dd","status_bar_bg":"#e6f0ec","status_bar_text":"#141414","ui_accent":"#0d7a4e","ui_border":"#cfe8dd","ui_error":"#d36060","ui_ok":"#3fbd6d","ui_text":"#141414","ui_tool":"#0a5c3c","ui_warn":"#bc8f1b"},"lightName":"light-neon","modeSupport":"dynamic","name":"vibrant-neon","pack":"cyberpunk","source":"user","typography":{"fontMono":"\"Fira Code\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Space Grotesk\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"teal","colors":{"background":"#eef9fd","banner_accent":"#0b6e8f","banner_border":"#c9e4ef","banner_dim":"#40707f","banner_text":"#141414","banner_title":"#141414","completion_menu_bg":"#e4eff3","input_rule":"#0b6e8f","prompt":"#141414","response_border":"#0b6e8f","session_border":"#c9e4ef","status_bar_bg":"#e4eff3","status_bar_text":"#141414","ui_accent":"#0b6e8f","ui_border":"#c9e4ef","ui_error":"#d36060","ui_ok":"#3fbd6d","ui_text":"#141414","ui_tool":"#0a5873","ui_warn":"#bc8f1b"},"darkColors":{"background":"#06202b","banner_accent":"#66e0ff","banner_border":"#0f3a4a","banner_dim":"#7fb4c4","banner_text":"#d9f4ff","banner_title":"#d9f4ff","completion_menu_bg":"#132d38","input_rule":"#66e0ff","prompt":"#d9f4ff","response_border":"#00b4d8","session_border":"#0f3a4a","status_bar_bg":"#051d27","status_bar_text":"#d9f4ff","ui_accent":"#66e0ff","ui_border":"#0f3a4a","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#d9f4ff","ui_tool":"#00b4d8","ui_warn":"#fbbf24"},"darkName":"vibrant-pacific","description":"Tropical lagoon cyan on deep sea","energy":"balanced","gatewayDarkName":"theme-picker-vibrant-pacific-dark","gatewayLightName":"theme-picker-vibrant-pacific-light","label":"Vibrant Pacific","lightColors":{"background":"#eef9fd","banner_accent":"#0b6e8f","banner_border":"#c9e4ef","banner_dim":"#40707f","banner_text":"#141414","banner_title":"#141414","completion_menu_bg":"#e4eff3","input_rule":"#0b6e8f","prompt":"#141414","response_border":"#0b6e8f","session_border":"#c9e4ef","status_bar_bg":"#e4eff3","status_bar_text":"#141414","ui_accent":"#0b6e8f","ui_border":"#c9e4ef","ui_error":"#d36060","ui_ok":"#3fbd6d","ui_text":"#141414","ui_tool":"#0a5873","ui_warn":"#bc8f1b"},"lightName":"light-pacific","modeSupport":"dynamic","name":"vibrant-pacific","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"apricot","colors":{"background":"#fdf0f2","banner_accent":"#b04a62","banner_border":"#e6c8cf","banner_dim":"#8a5a68","banner_text":"#46222c","banner_title":"#46222c","completion_menu_bg":"#ffffff","input_rule":"#b04a62","prompt":"#46222c","response_border":"#d07a8e","session_border":"#e6c8cf","status_bar_bg":"#f6e2e7","status_bar_text":"#46222c","ui_accent":"#b04a62","ui_border":"#e6c8cf","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#46222c","ui_tool":"#9a3f55","ui_warn":"#a87a1f"},"darkColors":{"background":"#1e0f1f","banner_accent":"#ffb37d","banner_border":"#43283a","banner_dim":"#c08a8a","banner_text":"#ffe9e0","banner_title":"#ffe9e0","completion_menu_bg":"#2c1c2b","input_rule":"#ffb37d","prompt":"#ffe9e0","response_border":"#ff6b35","session_border":"#43283a","status_bar_bg":"#1b0e1c","status_bar_text":"#ffe9e0","ui_accent":"#ffb37d","ui_border":"#43283a","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#ffe9e0","ui_tool":"#ff6b35","ui_warn":"#fbbf24"},"darkName":"vibrant-sunset","description":"Burnt orange and rose dusk","energy":"balanced","gatewayDarkName":"theme-picker-vibrant-sunset-dark","gatewayLightName":"theme-picker-vibrant-sunset-light","label":"Vibrant Sunset","lightColors":{"background":"#fdf0f2","banner_accent":"#b04a62","banner_border":"#e6c8cf","banner_dim":"#8a5a68","banner_text":"#46222c","banner_title":"#46222c","completion_menu_bg":"#ffffff","input_rule":"#b04a62","prompt":"#46222c","response_border":"#d07a8e","session_border":"#e6c8cf","status_bar_bg":"#f6e2e7","status_bar_text":"#46222c","ui_accent":"#b04a62","ui_border":"#e6c8cf","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#46222c","ui_tool":"#9a3f55","ui_warn":"#a87a1f"},"lightName":"light-blush","modeSupport":"dynamic","name":"vibrant-sunset","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"rose","colors":{"background":"#fdf2f9","banner_accent":"#b23a7d","banner_border":"#e8cadd","banner_dim":"#7d5a72","banner_text":"#141414","banner_title":"#141414","completion_menu_bg":"#f3e8ef","input_rule":"#b23a7d","prompt":"#141414","response_border":"#b23a7d","session_border":"#e8cadd","status_bar_bg":"#f3e8ef","status_bar_text":"#141414","ui_accent":"#b23a7d","ui_border":"#e8cadd","ui_error":"#d36060","ui_ok":"#3fbd6d","ui_text":"#141414","ui_tool":"#8f2c63","ui_warn":"#bc8f1b"},"darkColors":{"background":"#1a0b2e","banner_accent":"#ff8ac0","banner_border":"#3c1f5c","banner_dim":"#b78fd4","banner_text":"#f5e9ff","banner_title":"#f5e9ff","completion_menu_bg":"#27183b","input_rule":"#ff8ac0","prompt":"#f5e9ff","response_border":"#ff2e88","session_border":"#3c1f5c","status_bar_bg":"#170a29","status_bar_text":"#f5e9ff","ui_accent":"#ff8ac0","ui_border":"#3c1f5c","ui_error":"#f87171","ui_ok":"#4ade80","ui_text":"#f5e9ff","ui_tool":"#ff2e88","ui_warn":"#fbbf24"},"darkName":"vibrant-synthwave","description":"Retro synthwave, hot pink on violet","energy":"vivid","gatewayDarkName":"theme-picker-vibrant-synthwave-dark","gatewayLightName":"theme-picker-vibrant-synthwave-light","label":"Vibrant Synthwave","lightColors":{"background":"#fdf2f9","banner_accent":"#b23a7d","banner_border":"#e8cadd","banner_dim":"#7d5a72","banner_text":"#141414","banner_title":"#141414","completion_menu_bg":"#f3e8ef","input_rule":"#b23a7d","prompt":"#141414","response_border":"#b23a7d","session_border":"#e8cadd","status_bar_bg":"#f3e8ef","status_bar_text":"#141414","ui_accent":"#b23a7d","ui_border":"#e8cadd","ui_error":"#d36060","ui_ok":"#3fbd6d","ui_text":"#141414","ui_tool":"#8f2c63","ui_warn":"#bc8f1b"},"lightName":"light-synthwave","modeSupport":"dynamic","name":"vibrant-synthwave","pack":"core","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"rose","colors":{"background":"#fdf4ee","banner_accent":"#b04f2c","banner_border":"#e6d2c8","banner_dim":"#7d5a5c","banner_text":"#141414","banner_title":"#141414","completion_menu_bg":"#f3eae4","input_rule":"#b04f2c","prompt":"#141414","response_border":"#b04f2c","session_border":"#e6d2c8","status_bar_bg":"#f3eae4","status_bar_text":"#141414","ui_accent":"#b04f2c","ui_border":"#e6d2c8","ui_error":"#d36060","ui_ok":"#3fbd6d","ui_text":"#141414","ui_tool":"#8c3d21","ui_warn":"#bc8f1b"},"darkColors":{"background":"#1a1030","banner_accent":"#ff5fd2","banner_border":"#ff5fd2","banner_dim":"#9277b8","banner_text":"#e6d8f0","banner_title":"#ffb870","completion_menu_bg":"#1a1030","input_rule":"#ff5fd2","prompt":"#e6d8f0","response_border":"#ffb870","session_border":"#7a5fa0","status_bar_bg":"#0f0820","status_bar_text":"#c8b8d8","ui_accent":"#ff5fd2","ui_border":"#ffb870","ui_error":"#ff5fd2","ui_ok":"#5af7b0","ui_text":"#e6d8f0","ui_tool":"#5af7b0","ui_warn":"#ffb870"},"darkName":"void-sunset","description":"Neon sunset bleeding into a dead channel — violet, tangerine, and seafoam on bruised plum","energy":"vivid","gatewayDarkName":"theme-picker-void-sunset-dark","gatewayLightName":"theme-picker-void-sunset-light","label":"Void Sunset","lightColors":{"background":"#fdf4ee","banner_accent":"#b04f2c","banner_border":"#e6d2c8","banner_dim":"#7d5a5c","banner_text":"#141414","banner_title":"#141414","completion_menu_bg":"#f3eae4","input_rule":"#b04f2c","prompt":"#141414","response_border":"#b04f2c","session_border":"#e6d2c8","status_bar_bg":"#f3eae4","status_bar_text":"#141414","ui_accent":"#b04f2c","ui_border":"#e6d2c8","ui_error":"#d36060","ui_ok":"#3fbd6d","ui_text":"#141414","ui_tool":"#8c3d21","ui_warn":"#bc8f1b"},"lightName":"light-sunset","modeSupport":"dynamic","name":"void-sunset","pack":"noir","source":"user","typography":{"fontMono":"\"Source Code Pro\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Segoe WPC\", \"Segoe UI\", -apple-system, system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"neutral","colors":{"background":"#f4f1ea","banner_accent":"#6e6250","banner_border":"#d8d2c2","banner_dim":"#6d675c","banner_text":"#332f28","banner_title":"#332f28","completion_menu_bg":"#ffffff","input_rule":"#6e6250","prompt":"#332f28","response_border":"#988e76","session_border":"#d8d2c2","status_bar_bg":"#e6e0d2","status_bar_text":"#332f28","ui_accent":"#6e6250","ui_border":"#d8d2c2","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#332f28","ui_tool":"#5e5544","ui_warn":"#a87a1f"},"darkColors":{"background":"#1e1c18","banner_accent":"#786858","banner_border":"#504840","banner_dim":"#8e8884","banner_text":"#c8c0b8","banner_title":"#b0a898","completion_menu_bg":"#1e1c18","input_rule":"#786858","prompt":"#c8c0b8","response_border":"#b0a898","session_border":"#3a3430","status_bar_bg":"#141210","status_bar_text":"#888070","ui_accent":"#9c8c7c","ui_border":"#504840","ui_error":"#987060","ui_ok":"#809868","ui_text":"#c8c0b8","ui_tool":"#7098a0","ui_warn":"#988850"},"darkName":"warm-ash","description":"Fireplace embers gone cold — a warm gray monochrome with the faintest amber memory","energy":"quiet","gatewayDarkName":"theme-picker-warm-ash-dark","gatewayLightName":"theme-picker-warm-ash-light","label":"Warm Ash","lightColors":{"background":"#f4f1ea","banner_accent":"#6e6250","banner_border":"#d8d2c2","banner_dim":"#6d675c","banner_text":"#332f28","banner_title":"#332f28","completion_menu_bg":"#ffffff","input_rule":"#6e6250","prompt":"#332f28","response_border":"#988e76","session_border":"#d8d2c2","status_bar_bg":"#e6e0d2","status_bar_text":"#332f28","ui_accent":"#6e6250","ui_border":"#d8d2c2","ui_error":"#b23a3a","ui_ok":"#3f7d4e","ui_text":"#332f28","ui_tool":"#5e5544","ui_warn":"#a87a1f"},"lightName":"light-oat","modeSupport":"dynamic","name":"warm-ash","pack":"zen","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Inter\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"persimmon","colors":{"background":"#f8f0e0","banner_accent":"#5a4040","banner_border":"#8a7058","banner_dim":"#7b6b55","banner_text":"#3a2818","banner_title":"#3a2818","completion_menu_bg":"#f8f0e0","input_rule":"#5a4040","prompt":"#3a2818","response_border":"#8a7058","session_border":"#a89880","shell_dollar":"#486880","status_bar_bg":"#efe4d0","status_bar_text":"#5a4838","ui_accent":"#5a4040","ui_border":"#8a7058","ui_error":"#883838","ui_ok":"#406840","ui_text":"#3a2818","ui_tool":"#486880","ui_warn":"#886838"},"darkColors":{"background":"#120F08","banner_accent":"#C89696","banner_border":"#39352D","banner_dim":"#A49D97","banner_text":"#F1EAE3","banner_title":"#F1EAE3","completion_menu_bg":"#282217","completion_menu_current_bg":"#31291A","completion_menu_meta_bg":"#282217","input_rule":"#C89696","prompt":"#F1EAE3","response_border":"#C89696","session_border":"#39352D","session_label":"#94B6D1","shell_dollar":"#94B6D1","status_bar_bg":"#201B11","status_bar_critical":"#DB827F","status_bar_good":"#87B286","status_bar_text":"#F1EAE3","status_bar_warn":"#CDAB79","ui_accent":"#C89696","ui_border":"#39352D","ui_error":"#DB827F","ui_ok":"#87B286","ui_text":"#F1EAE3","ui_tool":"#94B6D1","ui_warn":"#CDAB79"},"darkName":null,"derivedDark":true,"description":"Old book page — warm cream background with dark sepia text and faded indigo accents","energy":"balanced","gatewayDarkName":"theme-picker-warm-parchment-dark","gatewayLightName":"theme-picker-warm-parchment-light","label":"Warm Parchment","lightColors":{"background":"#f8f0e0","banner_accent":"#5a4040","banner_border":"#8a7058","banner_dim":"#7b6b55","banner_text":"#3a2818","banner_title":"#3a2818","completion_menu_bg":"#f8f0e0","input_rule":"#5a4040","prompt":"#3a2818","response_border":"#8a7058","session_border":"#a89880","shell_dollar":"#486880","status_bar_bg":"#efe4d0","status_bar_text":"#5a4838","ui_accent":"#5a4040","ui_border":"#8a7058","ui_error":"#883838","ui_ok":"#406840","ui_text":"#3a2818","ui_tool":"#486880","ui_warn":"#886838"},"lightName":"warm-parchment","modeSupport":"dynamic","name":"warm-parchment","pack":"zen","source":"user","typography":{"fontMono":"\"IBM Plex Mono\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Inter\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}},{"category":"lemon","colors":{"background":"#FAF5F6","banner_accent":"#67680E","banner_border":"#D9CDD0","banner_dim":"#66635C","banner_text":"#26241D","banner_title":"#26241D","completion_menu_bg":"#EBDFE2","completion_menu_current_bg":"#E9D7DC","completion_menu_meta_bg":"#EBDFE2","input_rule":"#67680E","prompt":"#26241D","response_border":"#67680E","session_border":"#D9CDD0","session_label":"#055F5F","shell_dollar":"#055F5F","status_bar_bg":"#F4EAEC","status_bar_critical":"#AF120B","status_bar_good":"#097207","status_bar_text":"#26241D","status_bar_warn":"#6D6E0B","ui_accent":"#67680E","ui_border":"#D9CDD0","ui_error":"#AF120B","ui_ok":"#097207","ui_text":"#26241D","ui_tool":"#055F5F","ui_warn":"#6D6E0B"},"darkColors":{"background":"#000000","banner_accent":"#ffff00","banner_border":"#ffffff","banner_dim":"#888888","banner_text":"#ffffff","banner_title":"#ffffff","completion_menu_bg":"#080808","input_rule":"#ffff00","prompt":"#ffffff","response_border":"#ffffff","session_border":"#888888","shell_dollar":"#00ffff","status_bar_bg":"#000000","status_bar_text":"#cccccc","ui_accent":"#ffff00","ui_border":"#ffffff","ui_error":"#ff0000","ui_ok":"#00ff00","ui_text":"#ffffff","ui_tool":"#00ffff","ui_warn":"#ffff00"},"darkName":"white-flash","derivedLight":true,"description":"Maximum readability — pure white text on pure black, with electric yellow and cyan signals","energy":"vivid","gatewayDarkName":"theme-picker-white-flash-dark","gatewayLightName":"theme-picker-white-flash-light","label":"White Flash","lightColors":{"background":"#FAF5F6","banner_accent":"#67680E","banner_border":"#D9CDD0","banner_dim":"#66635C","banner_text":"#26241D","banner_title":"#26241D","completion_menu_bg":"#EBDFE2","completion_menu_current_bg":"#E9D7DC","completion_menu_meta_bg":"#EBDFE2","input_rule":"#67680E","prompt":"#26241D","response_border":"#67680E","session_border":"#D9CDD0","session_label":"#055F5F","shell_dollar":"#055F5F","status_bar_bg":"#F4EAEC","status_bar_critical":"#AF120B","status_bar_good":"#097207","status_bar_text":"#26241D","status_bar_warn":"#6D6E0B","ui_accent":"#67680E","ui_border":"#D9CDD0","ui_error":"#AF120B","ui_ok":"#097207","ui_text":"#26241D","ui_tool":"#055F5F","ui_warn":"#6D6E0B"},"lightName":null,"modeSupport":"dynamic","name":"white-flash","pack":"cyberpunk","source":"user","typography":{"fontMono":"\"Fira Code\", \"Cascadia Mono\", Consolas, monospace, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji","fontSans":"\"Space Grotesk\", \"Segoe UI\", system-ui, sans-serif, \"Apple Color Emoji\", \"Segoe UI Emoji\", emoji"}}]
const CATALOG = SKINS

// ---------------------------------------------------------------------------
// Color math — faithful port of apps/desktop/src/themes/color.ts
// ---------------------------------------------------------------------------

function hexToRgb(hex) {
  const clean = String(hex || '').trim().replace(/^#/, '')
  if (!/^[0-9a-f]{6}$/i.test(clean)) return null
  return [parseInt(clean.slice(0, 2), 16), parseInt(clean.slice(2, 4), 16), parseInt(clean.slice(4, 6), 16)]
}

function rgbToHex(rgb) {
  return `#${rgb
    .map(n => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, '0'))
    .join('')}`
}

function mix(a, b, amount) {
  // Normalise first: hexToRgb wants six digits, and a three-digit input used to
  // fall through to `return a` — a silent no-op instead of a blend.
  const ar = hexToRgb(normaliseHex(a) || '')
  const br = hexToRgb(normaliseHex(b) || '')
  return ar && br
    ? rgbToHex([ar[0] + (br[0] - ar[0]) * amount, ar[1] + (br[1] - ar[1]) * amount, ar[2] + (br[2] - ar[2]) * amount])
    : a
}

function luminance(hex) {
  const rgb = hexToRgb(hex)
  if (!rgb) return 0
  const [r, g, b] = rgb.map(v => v / 255)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function relativeLuminance(hex) {
  const rgb = hexToRgb(hex)
  if (!rgb) return 0
  const linear = v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
  const [r, g, b] = rgb.map(v => linear(v / 255))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrastRatio(a, b) {
  const la = relativeLuminance(a)
  const lb = relativeLuminance(b)
  return la >= lb ? (la + 0.05) / (lb + 0.05) : (lb + 0.05) / (la + 0.05)
}

function readableOn(hex) {
  return relativeLuminance(hex) > 0.58 ? '#161616' : '#ffffff'
}

function ensureContrast(color, bg, min) {
  if (contrastRatio(color, bg) >= min) return color
  const towards = relativeLuminance(bg) < 0.5 ? '#ffffff' : '#000000'
  let best = color
  for (let amount = 0.2; amount <= 1.0001; amount += 0.2) {
    best = mix(color, towards, Math.min(amount, 1))
    if (contrastRatio(best, bg) >= min) return best
  }
  return best
}

// ---------------------------------------------------------------------------
// OKLCH toolkit — faithful port of the desktop's themes/color.ts, so a derived
// colour here is numerically the colour the host's own palette machinery would
// derive. Every constant is bit-identical to upstream (verified against the
// host source at the pinned tree, 2026-10-29) and is asserted in
// tests/port-superset-tokens.test.mjs against goldens produced BY the host.
// ---------------------------------------------------------------------------

const clampChannel = (channel) => Math.min(255, Math.max(0, Math.round(channel)))

// Not the shared `mix`: OKLab is perceptually uniform, so blending toward a
// surface there keeps the hue instead of drifting it the way an sRGB lerp does.
function oklchToHex(color) {
  if (inSrgbGamut(oklchToRgbRaw(color))) {
    return toHex(oklchToRgbRaw(color).map(c => delinearize01(c) * 255))
  }

  let lo = 0
  let hi = color.c

  for (let i = 0; i < 24; i += 1) {
    const mid = (lo + hi) / 2

    if (inSrgbGamut(oklchToRgbRaw({ ...color, c: mid }))) {
      lo = mid
    } else {
      hi = mid
    }
  }

  return toHex(oklchToRgbRaw({ ...color, c: lo }).map(c => delinearize01(c) * 255))
}

function toHex(rgb) {
  return '#' + rgb.map(c => clampChannel(c).toString(16).padStart(2, '0')).join('')
}

const linearize01 = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const delinearize01 = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055)


function oklchToRgbRaw({ l: okL, c, h }) {
  const rad = (h * Math.PI) / 180
  const okA = c * Math.cos(rad)
  const okB = c * Math.sin(rad)

  const l = (okL + 0.3963377774 * okA + 0.2158037573 * okB) ** 3
  const m = (okL - 0.1055613458 * okA - 0.0638541728 * okB) ** 3
  const s = (okL - 0.0894841775 * okA - 1.291485548 * okB) ** 3

  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
  ]
}

const inSrgbGamut = (rgb) => rgb.every(c => c >= -0.001 && c <= 1.001)




// The two constants the host's own applyTheme writes these tokens with
// (themes/context.tsx:279,371-382). They must stay bit-identical to upstream.

// The two mix ramps a skin-derived palette is built from, as data. Nine
// `dark ? a : b` ternaries used to be scattered through the mapper below; as a
// table the two ramps sit side by side, and the palette builder branches not at
// all. Values are verbatim from those ternaries - this is a move, not a change.
const SKIN_RAMP = {
  dark: {
    background: '#141414',
    foreground: '#e6e6e6',
    mix: { sidebar: 0.02, card: 0.04, muted: 0.06, popover: 0.08, input: 0.1, border: 0.16, bubble: 0.18, secondary: 0.72, accent: 0.82 }
  },
  light: {
    background: '#f7f7f8',
    foreground: '#161616',
    mix: { sidebar: 0.012, card: 0.025, muted: 0.04, popover: 0.05, input: 0.06, border: 0.14, bubble: 0.12, secondary: 0.86, accent: 0.88 }
  }
}

// The first present, valid hex among `keys`, else the fallback. The fallback is
// an argument, so no caller needs a `||`.
function pickColor(colors, keys, fallback) {
  for (const key of keys) {
    const value = colors[key]
    if (typeof value === 'string' && hexToRgb(value)) return value
  }
  return fallback
}

// What a skin's own records say about its surface: the seeds it carries, the tone
// they imply, and the ramp that follows from it.
function skinSeeds(skin) {
  const colors = skin.colors || {}
  const surface = pickColor(colors, ['background', 'status_bar_bg'], null)
  const text = pickColor(colors, ['ui_text', 'banner_text', 'status_bar_text'], null)
  // Text light enough to read on dark chrome means the skin wanted a dark surface.
  const lightText = Boolean(text && luminance(text) > 0.5)
  // A black surface seed has always read as absent here, so fall back to the tone.
  const absent = !surface || surface === '#000000'
  const background = absent ? SKIN_RAMP[lightText ? 'dark' : 'light'].background : surface
  const dark = luminance(background) < 0.4
  const ramp = SKIN_RAMP[dark ? 'dark' : 'light']
  return { colors, ramp, background, foreground: text || ramp.foreground }
}

// The Desktop palette for a skin. No branching at all: every ratio comes from the
// ramp, and every seed falls back through pickColor.
// The raised-surface seed: an authored bar colour that is meaningfully apart from
// the shell, else the ramp's own card step.
function surfaceSurface(colors, background, foreground, ratio) {
  const seed = pickColor(colors, ['status_bar_bg'], null)
  if (!seed) return mix(background, foreground, ratio)
  if (contrastRatio(seed, background) < 1.02) return mix(background, foreground, ratio)
  return seed
}

function skinPalette({ colors, ramp, background, foreground }) {
  const ratios = ramp.mix
  const accentSeed = pickColor(colors, ['ui_accent', 'banner_accent', 'banner_title'], mix(foreground, background, 0.55))
  const sidebar = mix(background, foreground, ratios.sidebar)
  const accent = ensureContrast(accentSeed, sidebar, 4.5)
  const border = pickColor(colors, ['ui_border', 'banner_border'], mix(background, foreground, ratios.border))
  const mutedForeground = pickColor(colors, ['banner_dim', 'session_border'], mix(foreground, background, 0.45))
  const destructive = pickColor(colors, ['ui_error'], '#e25563')
  return {
    background,
    foreground,
    // The raised surface a skin AUTHORED, when it carries one, instead of a mix
    // that approximates it. Across the catalogue the two sit within 12% of each
    // other in luminance, so this honours the data without designing anything.
    // A bar indistinguishable from the shell falls back to the mix, or the card
    // would vanish into the page it sits on.
    card: surfaceSurface(colors, background, foreground, ratios.card),
    cardForeground: foreground,
    muted: mix(background, foreground, ratios.muted),
    mutedForeground,
    popover: mix(background, foreground, ratios.popover),
    popoverForeground: foreground,
    primary: accent,
    primaryForeground: readableOn(accent),
    secondary: mix(accent, background, ratios.secondary),
    secondaryForeground: foreground,
    accent: mix(accent, background, ratios.accent),
    accentForeground: foreground,
    border,
    input: pickColor(colors, ['completion_menu_bg'], mix(background, foreground, ratios.input)),
    ring: accent,
    midground: accent,
    midgroundForeground: readableOn(accent),
    composerRing: accent,
    destructive,
    destructiveForeground: readableOn(destructive),
    sidebarBackground: sidebar,
    sidebarBorder: border,
    userBubble: mix(background, accent, ratios.bubble),
    userBubbleBorder: border
  }
}

function skinToDesktopTheme(skin) {
  const palette = skinPalette(skinSeeds(skin))
  return {
    name: skin.name,
    label: skin.name.charAt(0).toUpperCase() + skin.name.slice(1),
    description: skin.description || 'Hermes skin',
    colors: palette,
    darkColors: palette
  }
}

// A shallow merge that a hostile key cannot steer. `Object.assign` copies an own
// `__proto__` through [[Set]], which rewrites the prototype of the fresh target;
// the override store and a pasted TweakCN palette are both external input here.
// Own enumerable string keys only, and the three prototype keys are refused.
const UNSAFE_MERGE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function safeMerge(...sources) {
  const out = {}
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue
    for (const key of Object.keys(source)) {
      if (UNSAFE_MERGE_KEYS.has(key)) continue
      out[key] = source[key]
    }
  }
  return out
}

function sceneToDesktopTheme(scene) {
  const lightColors = scene.lightColors || scene.darkColors || scene.colors || {}
  const darkColors = scene.darkColors || scene.lightColors || scene.colors || {}
  const light = skinToDesktopTheme({ ...scene, colors: lightColors })
  const dark = skinToDesktopTheme({ ...scene, colors: darkColors })
  return {
    ...light,
    label: scene.label || light.label,
    description: scene.description || 'Chroma skin',
    colors: light.colors,
    darkColors: dark.colors,
    typography: safeMerge(SCENE_TYPOGRAPHY[scene.name], scene.typography || {}),
    themePickerManaged: true
  }
}

/** Publish (or refresh) one scene's Desktop theme now, not at the next boot.
 *
 *  register() only runs once, from the static catalogue, so a skin forked or
 *  edited mid-session was missing from the host's live `availableThemes`. The
 *  hand-off in handThemeToProvider then refused its own name and the provider's
 *  persisted theme repainted over the pick (the fork reverted to light). The
 *  host registry replaces a contribution with the same id, so a re-register is
 *  both safe and idempotent. Returns false when there is nothing to publish. */
function reRegisterSceneTheme(scene) {
  if (!_pluginRegister || !scene || !scene.name) return false
  // Core names stay native; register() filters the same set at boot.
  if (CORE_DESKTOP_THEMES.has(scene.name)) return false
  const theme = sceneToDesktopTheme(scene)
  if (!theme) return false
  _pluginRegister({ id: `theme:${scene.name}`, area: THEMES_AREA, data: theme })
  _publishedThemeNames.add(scene.name)
  return true
}

/**
 * Publish a scene that changed AFTER boot (save, reset, rename, backend row).
 * register() only contributes the static catalogue, so a new name or a new
 * palette is invisible to the host's provider until it is registered again.
 * The live surface only needs repainting when this is the active scene; the
 * registration is unconditional. Best-effort: the write that got us here has
 * already succeeded, so a broken register hook cannot fail the user's action.
 */
function rehandoffScene(scene, name, profile, mode, api) {
  if (!scene || !name) return false
  try {
    reRegisterSceneTheme(scene)
    if (isSceneActive(profile, name)) {
      const activeMode = activeModeForScene(profile, name) || mode
      handThemeToProvider(name, activeMode, api)
    }
    return true
  } catch (e) {
    return false
  }
}

/** The pane's scene for a name, preferring the live (owned/imported) copy. */
function knownSceneByName(name) {
  if (!name) return null
  return IMPORTED_SKINS.find(scene => scene && scene.name === name) ||
    SKINS.find(scene => scene && scene.name === name) || null
}

/** Is `name` the ACTIVE skin of `profile`? Latest selection first, then the
 *  persisted appearance (which may carry a gateway alias for a built-in). */
function isSceneActive(profile, name) {
  const latest = latestAppearanceByProfile.get(profile)
  if (latest && latest.scene && latest.scene.name === name) return true
  const persisted = readAppearance(profile)
  return persisted.theme === name || sceneNameFor(persisted.theme) === name
}

/** The mode to repaint with when `name` is the active scene of `profile`. */
function activeModeForScene(profile, name) {
  const latest = latestAppearanceByProfile.get(profile)
  if (latest && latest.scene && latest.scene.name === name) return latest.mode
  return readAppearance(profile).mode
}

// -------------------------------------------------------------------
// TweakCN importer — grafted from v2. Additive to v1's shell.
// -------------------------------------------------------------------

const TWEAKCN_BASE = 'https://tweakcn.com/r/themes/'

const slug = value =>
  String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')

// Expand a short hex literal to 6-digit form. Split out of cssColorToHex so the
// parser keeps one branch per INPUT FORM instead of one per length.
function expandHex(hex) {
  const value = hex.toLowerCase()
  if (value.length === 4) return '#' + [...value.slice(1)].map(c => c + c).join('')
  if (value.length === 5) return '#' + [...value.slice(1, 4)].map(c => c + c).join('') + value.slice(4)
  if (value.length === 9) return value.slice(0, 7)
  return value
}

function cssColorToHex(value) {
  if (typeof value !== 'string') return undefined
  const input = value.trim()
  const m = input.match(/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i)
  if (m) return expandHex(m[0])
  const rgb = input.match(/^rgba?\(\s*([0-9.]+)%?\s*,\s*([0-9.]+)%?\s*,\s*([0-9.]+)%?/i)
  if (rgb) {
    let r = Number(rgb[1]), g = Number(rgb[2]), b = Number(rgb[3])
    if (input.includes('%')) { r = Math.round(r * 2.55); g = Math.round(g * 2.55); b = Math.round(b * 2.55) }
    const h = n => Math.round(n).toString(16).padStart(2, '0')
    return ('#' + h(r) + h(g) + h(b)).toLowerCase()
  }
  const oklch = input.match(/^oklch\(\s*([0-9.]+)[^)]*\)/i)
  if (oklch) {
    const num = Number(oklch[1])
    let hue = 0
    const hueMatch = input.match(/([0-9.]+)deg/)
    if (hueMatch) hue = Number(hueMatch[1])
    const cMatch = input.match(/^oklch\(\s*[0-9.]+\s+([0-9.]+)/i)
    const c = cMatch ? Number(cMatch[1]) : 0
    try { return oklchToHex({ l: num, c: c, h: hue }) } catch (e) { return undefined }
  }
  return undefined
}

function tweakcnTokens(group) {
  if (!group || typeof group !== 'object') return {}
  const out = {}
  for (const key in group) out[key.replace(/^--/, '')] = group[key]
  return out
}

function tweakcnThemeName(item) {
  const name = (item && (item.name || item.slug)) || 'tweakcn'
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'tweakcn'
}

// Every palette key, its CSS-var aliases in priority order, and the colour to use
// when none of them is present. This was 22 `at(key) || fallback` lines; as a spec
// the whole mapping is readable at once and the builder has one `||` in it.
function tweakcnColors(group) {
  const g = group || {}
  const at = keys => {
    for (const key of keys) {
      const hex = cssColorToHex(g[key])
      if (hex) return hex
    }
    return null
  }

  const background = at(['background']) || '#111111'
  const foreground = at(['foreground']) || readableOn(background)
  const primary = at(['primary']) || foreground
  const border = at(['border']) || at(['input']) || mix(background, foreground, 0.2)
  const soft = mix(background, foreground, 0.12)

  const spec = [
    ['card', ['card'], background],
    ['cardForeground', ['card-foreground'], foreground],
    ['muted', ['muted'], soft],
    ['mutedForeground', ['muted-foreground'], mix(background, foreground, 0.45)],
    ['popover', ['popover'], background],
    ['popoverForeground', ['popover-foreground'], foreground],
    ['primary', [], primary],
    ['primaryForeground', ['primary-foreground'], readableOn(primary)],
    ['secondary', ['secondary'], soft],
    ['secondaryForeground', ['secondary-foreground'], foreground],
    ['accent', ['accent'], mix(background, primary, 0.3)],
    ['accentForeground', ['accent-foreground'], foreground],
    ['border', [], border],
    ['input', ['input'], border],
    ['ring', ['ring'], primary],
    ['destructive', ['destructive'], '#b94a3a'],
    ['destructiveForeground', ['destructive-foreground'], '#ffffff'],
    ['sidebarBackground', ['sidebar', 'sidebar-background'], mix(background, foreground, 0.03)],
    ['sidebarBorder', ['sidebar-border'], border],
    ['userBubble', ['sidebar-accent'], mix(background, primary, 0.18)],
    ['userBubbleBorder', ['sidebar-border'], border]
  ]

  const colors = { background, foreground }
  for (const [key, aliases, fallback] of spec) colors[key] = at(aliases) || fallback
  return colors
}

// TweakCN ships CSS variables in up to three groups: light, dark, and a theme
// group that carries the fonts.
function tweakcnVars(item) {
  const cssVars = (item && item.cssVars) || {}
  const theme = safeMerge(cssVars.light || {}, cssVars.theme || {})
  const font = key => (typeof theme[key] === 'string' ? theme[key] : null)
  const dark = cssVars.dark && Object.keys(cssVars.dark).length > 0
  return { cssVars, fontSans: font('font-sans'), fontMono: font('font-mono'), hasDark: Boolean(dark) }
}

function tweakcnToDesktopTheme(item) {
  if (!item || typeof item !== 'object') return null
  const name = slug(item.name)
  if (!name || CORE_DESKTOP_THEMES.has(name)) return null

  const vars = tweakcnVars(item)
  const fontSans = vars.fontSans || DEFAULT_FONT_SANS
  const fontMono = vars.fontMono || DEFAULT_FONT_MONO
  const fontLabel = vars.fontSans ? ` \u00b7 ${vars.fontSans.split(',')[0].trim()}` : ''

  return {
    name,
    label: name.replace(/-/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase()),
    description: 'TweakCN' + fontLabel,
    colors: tweakcnColors(vars.cssVars.light),
    ...(vars.hasDark ? { darkColors: tweakcnColors(vars.cssVars.dark) } : {}),
    typography: {
      fontSans,
      fontMono
    },
    themePickerManaged: true,
    themePickerSource: 'tweakcn'
  }
}

// ---------------------------------------------------------------------------
// F4 - import from the other theme formats in the wild.
//
// Grounding: read from the specs and the reference implementations rather than
// from recollection; what was copied is credited in THIRD_PARTY_NOTICES.md.
// Two hard constraints shape all of it:
//   1. The plugin is plain ESM with only @hermes/plugin-sdk, react and
//      react/jsx-runtime resolving - there is no package.json, so no parser
//      library can be added. Every parser here is dependency-free.
//   2. The backend's _hex accepts only #rrggbb / #rgb, so every colour is
//      normalised to 6-digit hex before it can be posted.
// ---------------------------------------------------------------------------

/** Copy a flat colour map without Object.assign, which this repo's security
 *  scan already flags as a prototype-pollution merge. */
function copyColors(map) {
  const out = {}
  Object.keys(map).forEach(k => { out[k] = map[k] })
  return out
}

/** Normalise a colour to the #rrggbb the backend accepts. Alpha is dropped on
 *  purpose: _hex discards it silently, and a colour that survives here only to
 *  vanish at the backend is worse than one that is visibly flattened.
 *  Returns null when the value is unusable. */
function normHex(value) {
  if (typeof value !== 'string') return null
  let v = value.trim().toLowerCase()
  if (v[0] === '#') v = v.slice(1)
  if (!/^[0-9a-f]+$/.test(v)) return null
  if (v.length === 3 || v.length === 4) return '#' + v[0] + v[0] + v[1] + v[1] + v[2] + v[2]
  if (v.length === 6) return '#' + v
  if (v.length === 8) return '#' + v.slice(0, 6)
  return null
}

// `luminance()` is already defined above and is reused for variant detection -
// this file must not shadow it: the naive form scores #808080 at 0.502 (light)
// where the WCAG form scores 0.216 (dark), and renderedModeFor() keys its 0.5
// threshold off the original.

/** Theme JSON written for humans may carry comments and trailing commas -
 *  colorThemeSchema.ts sets allowComments and allowTrailingCommas, so a plain
 *  JSON.parse would reject a file VS Code itself accepts. */
function stripJsonNoise(text) {
  let out = ''
  let i = 0
  const n = text.length
  while (i < n) {
    const c = text[i]
    if (c === '"') {
      out += c
      i += 1
      while (i < n) {
        if (text[i] === '\\') { out += text[i] + (text[i + 1] || ''); i += 2; continue }
        out += text[i]
        const closed = text[i] === '"'
        i += 1
        if (closed) break
      }
      continue
    }
    if (c === '/' && text[i + 1] === '/') { while (i < n && text[i] !== '\n') i += 1; continue }
    if (c === '/' && text[i + 1] === '*') {
      i += 2
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    out += c
    i += 1
  }
  return out.replace(/,\s*([}\]])/g, '$1')
}

function parseTolerantJson(text) {
  try {
    return JSON.parse(stripJsonNoise(text))
  } catch (e) {
    throw new Error('could not read the JSON: ' + (e && e.message ? e.message : e))
  }
}

/** Windows Terminal colour scheme. Keys per the MS Learn colour-schemes page:
 *  name, background, foreground, the 16 ANSI colours, optional cursorColor and
 *  selectionBackground; everything but name is #rgb or #rrggbb.
 *  The format carries NO UI semantics, so everything past background and
 *  foreground is an ANSI role chosen as a guess - recorded as such. */
function windowsTerminalTheme(scheme, variant) {
  const pick = (...keys) => {
    for (let i = 0; i < keys.length; i += 1) {
      const h = normHex(scheme[keys[i]])
      if (h) return h
    }
    return null
  }
  const background = pick('background')
  const foreground = pick('foreground')
  if (!background || !foreground) {
    throw new Error('this Windows Terminal scheme has no background or foreground')
  }
  const detected = variant || (luminance(background) < 0.5 ? 'dark' : 'light')
  const colors = {
    background,
    foreground,
    cardForeground: foreground,
    primary: pick('blue', 'brightBlue') || foreground,
    accent: pick('brightBlue', 'cyan') || foreground,
    border: pick('brightBlack', 'white') || foreground,
    muted: pick('brightBlack', 'white') || foreground,
    destructive: pick('red', 'brightRed') || foreground
  }
  const label = scheme.name || 'Windows Terminal'
  return {
    name: slug(label),
    label,
    description: 'Windows Terminal scheme',
    source: 'windows-terminal',
    variant: detected,
    colors,
    darkColors: copyColors(colors)
  }
}

/** Base16 / Base24 scheme. Handles both generations of the spec without a YAML
 *  library: the legacy flat file (chriskempson base16, values bare or #-less)
 *  and the Tinted 0.11 nested palette (values MAY carry a #). A baseNN line is
 *  matched anywhere, so indentation under `palette:` does not matter. */
function base16Theme(text) {
  const found = {}
  const re = /^[ \t]*(base[0-9a-fA-F]{2})[ \t]*:[ \t]*['"]?#?([0-9a-fA-F]{3,8})['"]?[ \t]*(?:#.*)?$/gm
  let m
  while ((m = re.exec(text))) found[m[1].toLowerCase()] = normHex(m[2])

  if (!found.base00 || !found.base05) {
    throw new Error('no base00 and base05 found - this is not a Base16 or Base24 scheme')
  }
  // The spec has no UI semantics: baseNN are syntax roles. Mapped by colour
  // convention, not by definition - say so where it matters.
  const firstOf = (...keys) => {
    for (let i = 0; i < keys.length; i += 1) if (found[keys[i]]) return found[keys[i]]
    return null
  }
  const background = found.base00
  const foreground = found.base05
  const variantMatch = /^[ \t]*variant[ \t]*:[ \t]*(light|dark)\b/im.exec(text)
  const nameMatch = /^[ \t]*(?:scheme|name)[ \t]*:[ \t]*(.+)$/m.exec(text)
  const label = nameMatch ? nameMatch[1].trim().replace(/\s*#.*$/, '').replace(/['"]/g, '') : 'Base16'
  const detected = variantMatch
    ? variantMatch[1].toLowerCase()
    : (luminance(background) < luminance(foreground) ? 'dark' : 'light')
  const colors = {
    background,
    foreground,
    cardForeground: firstOf('base06', 'base07') || foreground,
    border: firstOf('base02', 'base01') || foreground,
    muted: found.base03 || foreground,
    primary: firstOf('base0d', 'base04') || foreground,
    accent: firstOf('base0e', 'base0a') || foreground,
    destructive: firstOf('base08', 'base09') || foreground
  }
  return {
    name: slug(label),
    label,
    description: 'Base16 scheme',
    source: 'base16',
    variant: detected,
    colors,
    darkColors: copyColors(colors)
  }
}

// The workbench colour keys that stand in for each palette role, in priority
// order. A theme carrying none of a role's aliases falls back to the foreground
// colour, which is what the reader saw before this table existed.
const VSCODE_ROLE_KEYS = [
  ['border', ['panel.border', 'editorGroup.border', 'focusBorder']],
  ['muted', ['descriptionForeground', 'statusBar.foreground']],
  ['primary', ['button.background', 'activityBarBadge.background']],
  ['accent', ['textLink.foreground', 'list.activeSelectionBackground']],
  ['cardForeground', ['surface.foreground', 'titleBar.activeForeground']],
  ['destructive', ['errorForeground', 'inputValidation.errorBackground']]
]

// VS Code names its mode as a word that CONTAINS the mode: the legacy `uiTheme`
// values are 'vs-dark' and 'vs-light', and high contrast has names of its own.
// Tested in this order, so a value carrying two words still resolves the way the
// original alternation did ('dark' before 'light', 'hc-black' before 'hc-light').
const VSCODE_MODE_WORDS = [
  ['dark', 'dark'],
  ['hc-black', 'dark'],
  ['light', 'light'],
  ['hc-light', 'light']
]

// First key that carries a real hex colour wins; a theme is free to omit any of them.
function vsCodePick(src, keys) {
  for (const key of keys) {
    const hex = normHex(src[key])
    if (hex) return hex
  }
  return null
}

// The palette to read: the workbench colours, else the colour customisations
// block, else nothing to import.
function vsCodeSource(theme) {
  const colors = theme && theme.colors
  if (colors && typeof colors === 'object') return colors
  const custom = theme && theme.workbench && theme.workbench.colorCustomizations
  if (custom && typeof custom === 'object') return custom
  return null
}

// A theme names its mode as a word; when it names nothing, the background decides.
function vsCodeVariant(theme, background) {
  const ui = String(theme.uiTheme || theme.type || '').toLowerCase()
  for (const [word, variant] of VSCODE_MODE_WORDS) {
    if (ui.indexOf(word) !== -1) return variant
  }
  return luminance(background) < 0.5 ? 'dark' : 'light'
}

function vsCodeColors(src, background, foreground) {
  const colors = { background, foreground }
  for (const [key, aliases] of VSCODE_ROLE_KEYS) {
    colors[key] = vsCodePick(src, aliases) || foreground
  }
  return colors
}

// An `include` is only actionable when it names a local file: a URL cannot be
// read from a paste, and an empty value names nothing at all.
function includeRefusal(theme) {
  const target = String(theme.include || '').trim()
  if (!target) {
    return 'this VS Code theme inherits its palette from an included theme that is not named here - the included theme cannot be read from a single paste'
  }
  if (/^https?:\/\//i.test(target)) {
    return 'this VS Code theme inherits its palette from ' + target + ' - a URL cannot be fetched from a single paste, so paste the colour values themselves instead'
  }
  return 'this VS Code theme inherits its palette from ' + target + ' - the included theme cannot be read from a single paste, so import that file instead'
}

/** VS Code colour theme. The only one of these formats with genuine UI
 *  semantics, including real error colours for `destructive`. Requires the
 *  workbench `colors` block: many marketplace themes ship syntax-only
 *  tokenColors, and those have no palette to import. */
function vsCodeTheme(theme) {
  const src = vsCodeSource(theme)
  if (!src) {
    // VS Code resolves `include` recursively, so a theme can be complete while
    // carrying no palette of its own. That is inherited, not syntax-only.
    if (typeof theme.include === 'string') {
      throw new Error(includeRefusal(theme))
    }
    throw new Error('no workbench colors found - a syntax-only VS Code theme carries no palette to import')
  }
  const background = vsCodePick(src, ['editor.background', 'sideBar.background', 'panel.background', 'background'])
  const foreground = vsCodePick(src, ['editor.foreground', 'foreground'])
  if (!background || !foreground) {
    if (typeof theme.include === 'string') {
      const missing = !background && !foreground
        ? 'no palette of its own'
        : (!background ? 'no editor.background of its own' : 'no editor.foreground of its own')
      throw new Error(includeRefusal(theme) + '; it has ' + missing)
    }
    throw new Error('this VS Code theme has no editor.background and editor.foreground')
  }
  const label = theme.name || 'VS Code theme'
  const colors = vsCodeColors(src, background, foreground)
  return {
    name: slug(label),
    label,
    description: 'VS Code color theme',
    source: 'vscode',
    variant: vsCodeVariant(theme, background),
    colors,
    darkColors: copyColors(colors)
  }
}

/** What a scene can actually do. A source that ships ONE palette still has to
 *  say which one it is: reporting 'dynamic' for two identical palettes would
 *  offer a light/dark toggle that changes nothing. */
function sceneModeSupport(theme) {
  const light = theme.colors || {}
  const dark = theme.darkColors || {}
  const keys = Object.keys(light)
  const identical = keys.length > 0 && keys.every(k => light[k] === dark[k])
  if (theme.darkColors && !identical) return 'dynamic'
  return theme.variant === 'dark' ? 'dark' : 'light'
}

function looksLikeWindowsTerminal(json) {
  if (Array.isArray(json.schemes)) return true
  return !!(json.brightBlack && json.background && json.name && json.colors === undefined)
}

function looksLikeVsCode(json) {
  const hasColors = !!(json.colors && typeof json.colors === 'object')
  const schema = typeof json.$schema === 'string' && /color-?theme/i.test(json.$schema)
  // `include` is shared with tsconfig and arbitrary JSON, so it only counts
  // alongside a signal that is actually VS Code's: a name/type, the color-theme
  // schema, tokenColors/uiTheme, or a workbench colors block.
  if (typeof json.include === 'string') {
    return !!(hasColors || json.name || json.type || json.tokenColors || json.uiTheme || schema)
  }
  if (json.workbench && json.workbench.colorCustomizations) return true
  if (hasColors) {
    return !!(json.tokenColors || json.uiTheme || json.type || json.colors['editor.background'])
  }
  // A syntax-only theme has no colors block at all. It is still recognisably
  // VS Code's shape, and recognising it is what lets the parser say WHY it
  // cannot be imported instead of "could not recognise this as...".
  return !!(json.tokenColors || json.uiTheme)
}

/** One entry point for pasted text. Sniffs the format, then hands it to the
 *  matching parser; TweakCN CSS keeps its own path so existing pastes still
 *  work. iTerm2 is recognised but deliberately refused rather than half-read. */
// One Windows Terminal settings file can carry many schemes; the file names the
// one it uses, and the scheme it names wins over simply being first.
function windowsTerminalFromJson(json) {
  if (!Array.isArray(json.schemes)) return windowsTerminalTheme(json)
  if (!json.schemes.length) throw new Error('this Windows Terminal settings file has no schemes')
  if (json.schemes.length === 1) return windowsTerminalTheme(json.schemes[0])
  const wanted = json.profiles && json.profiles.defaults && json.profiles.defaults.colorScheme
  const chosen = (wanted && json.schemes.filter(s => s && s.name === wanted)[0]) || json.schemes[0]
  if (!chosen) throw new Error('the scheme this settings file selects is missing from its own schemes list')
  return windowsTerminalTheme(chosen)
}

function parseImportedJson(t) {
  const json = parseTolerantJson(t)
  if (looksLikeWindowsTerminal(json)) return windowsTerminalFromJson(json)
  if (looksLikeVsCode(json)) return vsCodeTheme(json)
  throw new Error('this JSON is neither a Windows Terminal scheme nor a VS Code color theme')
}

function parseImportedTheme(text) {
  const t = (text || '').trim()
  if (!t) throw new Error('nothing to import')
  // Real .itermcolors files open with `<?xml version=...?>`, so matching only the
  // `<plist` prologue would miss every file in the wild.
  if (t[0] === '<' && /plist/i.test(t)) {
    throw new Error('iTerm2 .itermcolors is not supported yet - export it as Windows Terminal, Base16 or VS Code JSON first')
  }
  if (t[0] === '{' || t[0] === '[') return parseImportedJson(t)
  // TweakCN CSS keeps its own parser so existing pastes still work. Checked before
  // the YAML sniff because a stylesheet can contain `name:`-looking text.
  if (/:root\s*{/.test(t)) return parseCssTheme(text, 'pasted.css')
  if (/^[ \t]*(scheme|name|system)[ \t]*:/m.test(t) || /base[0-9a-fA-F]{2}[ \t]*:/.test(t)) {
    return base16Theme(t)
  }
  throw new Error('could not recognise this as TweakCN CSS, Windows Terminal, Base16 or VS Code JSON')
}

/** Percent-decode one path segment, falling back to the raw text. */
function decodeSegment(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** The preset name a TweakCN URL path names, or a refusal. */
function tweakcnPathName(pathname) {
  const segments = pathname.split('/').filter(Boolean)
  if (segments.length === 2 && segments[0] === 'themes') return decodeSegment(segments[1])
  if (segments.length === 3 && segments[0] === 'r' && segments[1] === 'themes') return decodeSegment(segments[2])
  throw new Error('expected a TweakCN theme URL such as https://tweakcn.com/themes/<name>')
}

/**
 * Extract the preset name from a parsed TweakCN URL, or refuse it.
 *
 * A theme PAGE serves HTML and the registry serves JSON; both forms name the
 * preset in the path, and both are rebuilt into the registry URL by the caller.
 * The host check is exact, so a lookalike domain cannot pass as TweakCN.
 */
function tweakcnSlugFromUrl(parsed) {
  if (parsed.protocol !== 'https:') throw new Error('TweakCN URLs must use https')
  if (parsed.username || parsed.password) throw new Error('TweakCN URLs must not carry a username or password')

  const host = parsed.hostname.toLowerCase()
  if (host !== 'tweakcn.com' && host !== 'www.tweakcn.com') {
    throw new Error(`TweakCN is the only supported theme source, so ${host} is not accepted`)
  }

  const clean = slug(tweakcnPathName(parsed.pathname).replace(/\.json$/i, ''))
  if (!clean) throw new Error('that TweakCN URL names no preset')
  return clean
}

/**
 * Resolve an import reference to the TweakCN registry URL.
 *
 * Accepts a bare preset name, or a TweakCN URL on https and the tweakcn.com host
 * (or www). Everything else is refused by name: another host, plain http, a
 * userinfo part, or a path that is not a theme page. The registry URL is always
 * REBUILT from the slug, so the caller can never be steered at another endpoint.
 */
function tweakcnUrl(ref) {
  // A non-string is not a preset name: without this, 123 or {} throws a raw
  // TypeError out of .trim() and reaches the user as a crash.
  const raw = typeof ref === 'string' ? ref.trim() : ''
  if (!raw) return null
  // A scheme prefix makes this a URL attempt. Without the two slashes
  // ('https:/tweakcn.com/x') it must be REFUSED, not slugged into a fetch.
  const schemePrefix = /^[a-z][a-z0-9+.-]*:/i.test(raw)
  if (schemePrefix && !/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    throw new Error(`that is not a valid URL: ${raw}`)
  }
  if (!schemePrefix) {
    const name = slug(raw)
    if (!name) throw new Error('a TweakCN preset name needs at least one letter or digit')
    return `${TWEAKCN_BASE}${name}.json`
  }

  let parsed
  try {
    parsed = new URL(raw)
  } catch (e) {
    // A missing URL global is a broken runtime, not a bad paste: only a URL
    // parse failure may become a message about the input. `instanceof` is
    // realm-sensitive (a TypeError thrown across a sandbox boundary is not this
    // realm's TypeError), so the message decides.
    if (!/invalid url|failed to parse/i.test(String(e && e.message))) throw e
    throw new Error(`that is not a valid URL: ${raw}`)
  }
  return `${TWEAKCN_BASE}${tweakcnSlugFromUrl(parsed)}.json`
}

/** TweakCN answers a theme PAGE url with an HTML document (HTTP 200) and an
 *  unknown preset with an HTML error body, so a bare r.json() surfaces
 *  "Unexpected token '<'" / a doctype. Translate that into a real message. */
function tweakcnNotJsonError(url, status) {
  return new Error(
    `TweakCN did not return a preset for ${url} (HTTP ${status}). ` +
    'Use the preset name (e.g. catppuccin) or the /r/themes/<name>.json URL.'
  )
}

/** Fetch and size-check one TweakCN document. Nothing in it is trusted yet. */
async function fetchTweakcnDocument(url) {
  const MAX_TWEAKCN_BYTES = 1024 * 1024
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)
  let response
  try {
    response = await fetch(url, { signal: controller.signal })
    if (!response.ok) throw new Error(`TweakCN request failed: ${response.status}`)
    const text = await response.text()
    if (text.length > MAX_TWEAKCN_BYTES) {
      throw new Error(`TweakCN response too large: ${text.length} bytes (cap ${MAX_TWEAKCN_BYTES})`)
    }
    try {
      return JSON.parse(text)
    } catch (e) {
      throw tweakcnNotJsonError(url, response.status)
    }
  } catch (e) {
    // The 15 s covers the body too: headers can arrive before the bytes do.
    if (e && e.name === 'AbortError') throw new Error('TweakCN request timed out after 15s')
    throw e
  } finally {
    clearTimeout(timer)
  }
}

/** A theme object that can be registered: named, coloured, and not a core skin. */
function assertImportableTheme(theme) {
  if (!theme || !theme.name || !theme.colors || !theme.colors.background) {
    throw new Error('TweakCN response is not a usable theme')
  }
  if (CORE_DESKTOP_THEMES && CORE_DESKTOP_THEMES.has(theme.name)) {
    throw new Error('refusing to shadow a built-in theme')
  }
  return theme
}

async function fetchTweakcnTheme(ref) {
  const url = tweakcnUrl(ref)
  if (!url) throw new Error('provide a TweakCN preset name or URL')
  return assertImportableTheme(tweakcnToDesktopTheme(await fetchTweakcnDocument(url)))
}
 function parseCssTheme(css, name) {
   if (css == null) return null
   const text = String(css)
   const rootMatch = text.match(/:root\s*\{([^}]*)\}/m)
   if (!rootMatch) return null
   const rootTokens = tweakcnTokens(splitCssVars(rootMatch[1]))
   const darkMatch = text.match(/\.dark\s*\{([^}]*)\}/m)
   const darkTokens = darkMatch ? tweakcnTokens(splitCssVars(darkMatch[1])) : {}
   const item = {
     name: name || 'pasted',
     cssVars: { light: rootTokens, dark: darkTokens, theme: {} }
   }
   const theme = tweakcnToDesktopTheme(item)
   if (!theme || !theme.colors || !theme.colors.background) return null
   return theme
 }

function splitCssVars(block) {
  const out = {}
  const re = /--([a-zA-Z0-9-]+)\s*:\s*([^;]+);/g
  let m
  while ((m = re.exec(block))) out['--' + m[1]] = m[2].trim()
  return out
}

/**
 * Chroma's own key/value store.
 *
 * The host hands every plugin a namespaced store (`ctx.storage`, backed by
 * localStorage keys under `hermes.plugin.<id>.`) -- the VS Code globalState
 * analog (contrib/plugin.ts:49-55). That is the sanctioned place for plugin
 * state, and the app owns the prefix, so no plugin can read or clobber ours.
 *
 * `register()` may not run before the UI asks for a value, and the tests load the
 * module without a host, so the shim falls back to Chroma's own localStorage keys.
 * Both paths are namespaced to us; neither touches an app key.
 */
let _pluginStorage = null

/**
 * Accept a host store only if it answers synchronously.
 *
 * The host contract is synchronous (contrib/plugin.ts: `get<T>(key, fallback): T`).
 * One probe read decides it once, so the read and the write paths can never
 * disagree about which store is in use -- a Promise-returning store would
 * otherwise accept our writes and give back a Promise on read.
 */
function synchronousStore(candidate) {
  if (!candidate || typeof candidate.get !== 'function' || typeof candidate.set !== 'function') return null
  try {
    const probe = candidate.get('chroma-probe', null)
    return probe && typeof probe.then === 'function' ? null : candidate
  } catch {
    return null
  }
}

/** One decode step, so a double-encoded value cannot empty a whole map. */
function parseStoredValue(value, fallbackValue) {
  if (typeof value !== 'string') return value
  try {
    const parsed = JSON.parse(value)
    return parsed === null || parsed === undefined ? fallbackValue : parsed
  } catch {
    return fallbackValue
  }
}

/** Chroma's own localStorage key, used when the host offers no store. */
function readOwnKey(key, fallbackValue) {
  try {
    const raw = window.localStorage.getItem(key)
    return raw ? parseStoredValue(raw, fallbackValue) : fallbackValue
  } catch {
    return fallbackValue
  }
}

function storeRead(key, fallbackValue) {
  try {
    if (_pluginStorage && typeof _pluginStorage.get === 'function') {
      const stored = _pluginStorage.get(key, null)
      // The host's store is synchronous (contrib/plugin.ts: get<T> returns T). A
      // thenable means some other contract, so ignore it and read our own key
      // rather than hand a Promise to the caller as if it were data.
      if (!stored || typeof stored.then !== 'function') {
        // A null answer means "nothing under this key HERE". Before falling back
        // to the default, look for a value our own key holds from a build that
        // had no ctx.storage -- otherwise gaining a store would silently hide
        // everything written without one.
        if (stored !== null && stored !== undefined) return parseStoredValue(stored, fallbackValue)
      }
    }
    return readOwnKey(key, fallbackValue)
  } catch {
    return fallbackValue
  }
}

function storeWrite(key, value) {
  try {
    if (_pluginStorage && typeof _pluginStorage.set === 'function') {
      _pluginStorage.set(key, value)
      return true
    }
    window.localStorage.setItem(key, JSON.stringify(value))
    return true
  } catch {
    return false
  }
}

function readThemesFrom(key) {
  const parsed = storeRead(key, {})
  return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {}
}

function writeThemesTo(key, themes) {
  return storeWrite(key, themes)
}

/**
 * Imported themes, from Chroma's own store.
 *
 * Earlier builds wrote these into Desktop's user-theme store
 * (hermes-desktop-user-themes-v1). That store belongs to the ThemeProvider, so a
 * read of ours must not depend on it and a write of ours must never land in it.
 * The one-time seed below copies any themes an earlier build left there into our
 * own key -- read, copy, never write back.
 */
/** The app's store, read directly: it is not ours to reach through ctx.storage. */
function readLegacyAppThemes() {
  try {
    const l = (typeof window !== 'undefined' && window.localStorage) ? window.localStorage : null
    const parsed = l ? JSON.parse(l.getItem(LEGACY_APP_THEMES_KEY) || '{}') : {}
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function readStoredThemes() {
  const own = readThemesFrom(CHROMA_THEMES_KEY)
  // Data wins, always: a store with entries is the answer, and the marker is
  // recorded so a later empty store is not re-seeded.
  if (Object.keys(own).length) {
    if (!storeRead(CHROMA_SEEDED_KEY, false)) storeWrite(CHROMA_SEEDED_KEY, true)
    return own
  }
  // Empty is only meaningful once the seed has RUN. Gate on a MARKER, not on
  // emptiness: "empty" is also the state after the user deletes every import,
  // and seeding while empty resurrects them from the app key we never modify.
  if (storeRead(CHROMA_SEEDED_KEY, false)) return own

  const legacy = readLegacyAppThemes()
  const seeded = {}
  for (const [name, theme] of Object.entries(legacy)) {
    if (!theme || typeof theme !== 'object') continue
    if (IMPORT_SOURCES.indexOf(theme.themePickerSource || theme.source) < 0) continue
    seeded[name] = theme
  }
  if (Object.keys(seeded).length) writeThemesTo(CHROMA_THEMES_KEY, seeded)
  storeWrite(CHROMA_SEEDED_KEY, true)
  return seeded
}

/** Forget every local trace of a deleted skin.
 *
 *  The backend owns the file; the pane also keeps the scene in IMPORTED_SKINS and
 *  the theme in the boot store (USER_THEMES_KEY). Removing only the backend record
 *  left the card on screen — the skin was deleted and still listed, so the delete
 *  looked like it did nothing at all.
 */
function forgetScene(name) {
  const idx = IMPORTED_SKINS.findIndex(scene => scene && scene.name === name)
  if (idx >= 0) IMPORTED_SKINS.splice(idx, 1)
  try {
    const stored = readStoredThemes()
    if (Object.prototype.hasOwnProperty.call(stored, name)) {
      delete stored[name]
      writeThemesTo(CHROMA_THEMES_KEY, stored)
    }
  } catch (e) { }
}

/**
 * Move a skin's pane-local mirrors to its new name after the backend renamed
 * it. Without this the OLD card survives in IMPORTED_SKINS and the NEW name is
 * never published to the host, so applying it is refused by the provider.
 * Returns the new scene (if there was one) for re-registration and hand-off.
 */
function renameStoredScene(oldName, newName) {
  if (!oldName || !newName) return null
  const oldScene = knownSceneByName(oldName)
  const stored = readStoredThemes()[oldName]
  // forgetScene removes BOTH the in-memory card and the boot-store record.
  forgetScene(oldName)
  if (stored) {
    persistTheme({
      ...stored,
      name: newName,
      label: stored.label || newName,
      themePickerSource: stored.themePickerSource || stored.source || 'owned'
    })
  }
  if (oldScene) {
    const next = { ...oldScene, name: newName, label: oldScene.label || newName }
    if (!IMPORTED_SKINS.some(scene => scene && scene.name === newName)) IMPORTED_SKINS.push(next)
    return next
  }
  return knownSceneByName(newName)
}

function persistTheme(theme) {
  // Provenance is stamped at the WRITER, not guessed at the reader. Only the
  // TweakCN parser sets `themePickerSource`; forks and the VS Code, Base16 and
  // Windows Terminal importers set `source` (or nothing), so a reader-side filter
  // dropped their cards on the next boot and a session-only fix looked permanent.
  const record = { ...theme, themePickerSource: theme.themePickerSource || theme.source || 'owned' }
  const stored = readStoredThemes()
  stored[record.name] = record
  writeThemesTo(CHROMA_THEMES_KEY, stored)
  return true
}

async function importThemeIntoSkins(name, theme) {
  if (!_rest) throw new Error(BACKEND_MISSING_MESSAGE)
  const r = await _rest('import', { method: 'POST', body: { name, theme } })
  return r
}

/**
 * Skins Chroma owns, keyed by name.
 *
 * Only these can be deleted or renamed: the catalog scenes are bundled with the
 * plugin and the backend refuses anything without a provenance record. A skin
 * imported before the index existed has no record either, so it reports as
 * unmanaged — which is honest, and why the picker says so instead of pretending.
 */
const OWNED_GATEWAY = new Map()

async function listOwnedSkins(alive) {
  if (!_rest) return {}
  const result = await _rest('skins')
  const rows = (result && result.skins) || []
  // A late answer from a closed pane must not rewrite this shared map: another
  // surface may be reading it on the apply path right now.
  if (alive && !alive.current) return {}
  OWNED_GATEWAY.clear()
  const owned = {}
  for (const row of rows) {
    owned[row.name] = row
    if (row && row.gateway && typeof row.gateway === 'object') OWNED_GATEWAY.set(row.name, row.gateway)
  }
  return owned
}

// Delivery: the host prefixes skins.changed; host.onEvent matches the full type (events.ts:31-47).
const DELIVERY_EVENT = 'plugin.chroma.skins.changed'

/** GET /pending is a single record for the resolved profile. */
function pendingRecordsFor(reply, profile) {
  if (!reply || reply.ok !== true) return []
  if (reply.profile && reply.profile !== profile) return []
  const record = reply.pending
  if (!record || typeof record !== 'object' || !record.name) return []
  if (record.profile && record.profile !== profile) return []
  return [record]
}

/** POST /pending/ack carries the route's own body: {profile,name}. */
function pendingAckBody(record, profile) {
  return { profile, name: record.name }
}

/** Apply through applyScene, THEN ack; a throw leaves the record for the next mount. */
async function applyThenAck(record, scene, ctx) {
  // One ctx bundle, not six positional arguments: fewer parameters is also the
  // gate's rule (AST_MAX_PARAMS), and every caller already holds this shape.
  // The ACK names the profile the GET returned, not the pane's guess: /pending
  // resolves it server-side and an ack for another profile answers 404.
  const ackProfile = ctx.profile || host.state.profile.get() || 'default'
  const nextMode = scene.modeSupport === 'dynamic' ? ctx.mode : scene.modeSupport
  const applied = await applyScene(scene, nextMode, ctx.setActive, ctx.api)
  if (applied === false) return false
  await _rest('pending/ack', { method: 'POST', body: pendingAckBody(record, ackProfile) })
  return true
}

/** Resolve a delivered name: the catalogue first, /skins once when it is new. */
async function deliveryScene(name, alive) {
  const known = knownSceneByName(name) || sceneForThemeName(name)
  if (known) return known
  if (!_rest) return null
  try {
    const rows = await listOwnedSkins(alive)
    const row = rows && rows[name]
    return row ? backendSceneFromRow(row) : null
  } catch (e) {
    return null
  }
}

/** POST /skins/{name}/revert; a missing snapshot surfaces as 404. */
async function revertOwnedSkin(name) {
  if (!_rest) throw new Error(BACKEND_MISSING_MESSAGE)
  return await _rest('skins/' + encodeURIComponent(name) + '/revert', { method: 'POST' })
}

function revertFailureNotice(error) {
  const detail = String((error && (error.message || error.detail)) || error || '')
  if (Number(error && error.status) === 404 && /no snapshot/i.test(detail)) {
    return { disabled: true, message: 'No snapshot: this skin has no first state to restore.' }
  }
  return { disabled: false, message: 'Revert failed: ' + detail }
}

/** Only source: 'agent' rows have a first-state snapshot (chroma_tools.py:131,162). */
function agentAuthoredRow(owned, name) {
  const row = owned && owned[name]
  return !!(row && row.source === 'agent')
}

// Delivery glue lives in named helpers so the gallery's operator footprint is unchanged.
function useUnseen() { return useState([]) }
function unseenHas(unseen, name) { return unseen.indexOf(name) >= 0 }
function headerUnseenName(unseen, visibleSkins) {
  return unseen.find(name => !visibleSkins.some(scene => scene.name === name)) || ''
}

/** Both ways of saying "I have seen it" clear the mark first, then ack. */
async function markSeenIn(unseen, setUnseen, name, profile) {
  if (!name || !unseenHas(unseen, name)) return
  setUnseen(prev => prev.filter(item => item !== name))
  if (!_rest) return
  try {
    await _rest('pending/ack', { method: 'POST', body: pendingAckBody({ name }, profile) })
  } catch (e) {
  }
}
/** One pending record: resolve, apply through the one applier, then ack. */
async function receivePendingRecord(record, ctx) {
  const scene = await deliveryScene(record.name, ctx.alive)
  if (!ctx.alive.current || !scene) return false
  return applyThenAck(record, scene, ctx)
}

/** A live frame is a nudge: paint it, leave the unseen mark for the user. */
async function deliverLive(payload, ctx) {
  if (!payload || !payload.name) return
  if (payload.profile && payload.profile !== ctx.profile) return
  const scene = await deliveryScene(payload.name, ctx.alive)
  if (!ctx.alive.current || !scene) return
  // A refused paint is a refused paint: it must not become an unhandled
  // rejection inside a host event handler, and the mark rightly stays.
  try {
    await applyScene(scene, scene.modeSupport === 'dynamic' ? ctx.mode : scene.modeSupport,
      ctx.setActive, ctx.api)
  } catch (e) {
  }
  // Dedupe INSIDE the updater: this closure was captured on an earlier render,
  // so its ctx.unseen can be stale and would add a second mark for one name.
  ctx.setUnseen(prev => (prev.indexOf(payload.name) >= 0 ? prev : prev.concat([payload.name])))
}
/** A custom hook owns the drain so its arrows stay out of ThemePicker. */
function useDeliveryDrain(ctx) {
  useEffect(() => {
    let alive = true
    const drain = async () => {
      if (!_rest) return
      try {
        const reply = await _rest('pending')
        if (!alive) return
        for (const record of pendingRecordsFor(reply, ctx.profile)) {
          if (!alive || record.acked) continue
          await receivePendingRecord(record, {
            alive: ctx.alive, mode: ctx.mode, setActive: ctx.setActive, api: ctx.api,
            profile: reply.profile || ctx.profile
          })
        }
      } catch (e) {
      }
    }
    drain()
    return () => { alive = false }
  }, [ctx.profile, ctx.importedTick])
}

/** The editor callback factory keeps the revert arrow out of ThemePicker too. */
function editorRevertCallback(ctx) {
  return (name, result) => restoreEditorFromResult(result, { name, ...ctx })
}
/** Refresh and remount the editor from the restored result envelope. */
async function restoreEditorFromResult(result, ctx) {
  if (!result || result.ok !== true) return
  ctx.setEditorBusy('revert')
  try {
    await ctx.refreshOwned()
    if (!ctx.alive.current) return
    ctx.setImportedTick(n => n + 1)
    ctx.setEditing(null)
    ctx.setEditorEpoch(n => n + 1)
    ctx.setAnnouncement('Reverted ' + ctx.name + ' to its first state.')
  } finally {
    if (ctx.alive.current) ctx.setEditorBusy(null)
  }
}

/** Whether the Python half is mounted. Chroma's Desktop half works without it,
 *  but only the Python half can mint a real gateway skin or groom one, so the
 *  picker must be able to tell the user which of the two is actually running. */
/** Is a gateway socket live? `host.state.gateway` is a readonly SDK atom.
 *  Unknown (harness, older host) answers true: a genuine failure must stay loud,
 *  and only a POSITIVELY absent gateway earns silence. */
function gatewayIsLive() {
  try {
    const atom = host && host.state && host.state.gateway
    const value = atom && typeof atom.get === 'function' ? atom.get() : undefined
    return value === undefined ? true : value === 'open'
  } catch (e) {
    return true
  }
}

function hasGatewayBackend() {
  return !!_rest
}

/** Pure: the honest notice for a finished import.
 *
 *  A gateway skin that was not minted is NEVER reported as a plain success. The
 *  desktop theme still applied locally, so the notice says exactly that much and
 *  no more: a local-only import names the cause - the missing backend, or the
 *  backend's own error - instead of telling the user a gateway skin exists. */
function importOutcomeNotice(label, minted, error) {
  if (minted) return { kind: 'info', message: 'Imported ' + label }
  if (error && error.message === BACKEND_MISSING_MESSAGE) {
    return {
      kind: 'warning',
      message: 'Imported ' + label + ' for this Desktop only - the gateway-skin backend is not installed, so it will not sync to other devices.'
    }
  }
  const why = error && error.message ? error.message : String(error)
  return {
    kind: 'warning',
    message: 'Imported ' + label + ' for this Desktop only - the gateway skin was not created (' + why + ').'
  }
}

/**
 * Delete one skin.
 *
 * `force` is for a card the backend listed as UNINDEXED (a skin file whose
 * provenance record did not survive a reinstall). The backend refuses a plain
 * delete of such a file, because without a record it cannot tell Chroma's skin
 * from one the user wrote by hand. The pane passes force only for a row the
 * backend itself called unindexed, and the card says so before the click.
 */
async function deleteOwnedSkin(name, activeName, force) {
  if (!_rest) throw new Error(BACKEND_MISSING_MESSAGE)
  // The active-skin guard is enforced by the caller first; this query is the
  // second line of defence, so a stale caller cannot delete the live theme.
  const query = []
  if (activeName) query.push('active=' + encodeURIComponent(activeName))
  if (force) query.push('force=true')
  const suffix = query.length ? '?' + query.join('&') : ''
  return await _rest('skins/' + encodeURIComponent(name) + suffix, { method: 'DELETE' })
}

async function renameOwnedSkin(source, target, activeName) {
  if (!_rest) throw new Error(BACKEND_MISSING_MESSAGE)
  return await _rest('skins/rename', {
    method: 'POST',
    body: { source, target, active: activeName || '' }
  })
}

async function exportOwnedSkins(name) {
  if (!_rest) throw new Error(BACKEND_MISSING_MESSAGE)
  const path = name ? 'export?name=' + encodeURIComponent(name) : 'export'
  return await _rest(path)
}

// ---------------------------------------------------------------------------
// Built-in overrides (plan §17.2) — the editor's only write path in E1.
//
// The authored catalogue is NEVER rewritten: an edit of a shipped scene is
// stored beside it as an override record, and the effective palette is
// override ?? authored. The routes live on the same rest transport as the skin
// index, so a pane with no backend behaves exactly as it did before.
// ---------------------------------------------------------------------------

/** Every override the backend holds, keyed by scene name. Tolerant about the
 *  envelope — a bare map and {overrides: {...}} are both accepted — but strict
 *  about the type: a backend that answers with something else means "no
 *  overrides", never a crash in the gallery. */
async function listOverrides() {
  if (!_rest) return {}
  const result = await _rest('overrides')
  const rows = result && result.overrides ? result.overrides : result
  return rows && typeof rows === 'object' ? rows : {}
}

/** Write ONE override: PUT /overrides/{scene} with the role palettes the editor
 *  built. It is not the skin: the skin files are untouched. */
async function putOverride(scene, palettes) {
  if (!_rest) throw new Error(BACKEND_MISSING_MESSAGE)
  const body = { light: palettes.light || {}, dark: palettes.dark || {} }
  // A font-only override carries no colours; the key rides the same payload only
  // when the user actually set a font, so an old colour-only save is unchanged.
  if (palettes.typography && Object.keys(palettes.typography).length) {
    body.typography = palettes.typography
  }
  return await _rest('overrides/' + encodeURIComponent(scene), {
    method: 'PUT',
    body
  })
}

/** Drop an override: DELETE /overrides/{scene} puts the shipped palette back. */
async function dropOverride(scene) {
  if (!_rest) throw new Error(BACKEND_MISSING_MESSAGE)
  return await _rest('overrides/' + encodeURIComponent(scene), { method: 'DELETE' })
}

/** Write ONE owned (user) skin IN PLACE: PUT /skins/{name} with the same
 *  skin-keyed palette the override body carries (§3 — a user skin is rewritten,
 *  not overridden). Same button as the override door; the picker chooses by
 *  OWNERSHIP, never by the name: a built-in would be refused here with a 409
 *  that names the override route, and refusing it is the point (regeneration
 *  would silently undo an in-place edit). */
async function putSkin(name, palettes) {
  if (!_rest) throw new Error(BACKEND_MISSING_MESSAGE)
  const body = { light: palettes.light || {}, dark: palettes.dark || {} }
  // E5 — the fonts ride the SAME skin-keyed payload. Only keys the user set are
  // included, so a colour-only save keeps its old body exactly.
  if (palettes.typography && Object.keys(palettes.typography).length) {
    body.typography = palettes.typography
  }
  return await _rest('skins/' + encodeURIComponent(name), {
    method: 'PUT',
    body
  })
}

// ---------------------------------------------------------------------------
// E4 — user categories (plan §9, §22.1).
//
// The twelve shelves in THEME_CATEGORIES are MEASURED and stay so: a skin's
// built-in shelf is computed from its accent by sceneCategory() and is never
// stored. A USER category is a named container a person creates; a skin joins
// one by an explicit assignment kept on its index record (`category`), and
// deleting the container does NOT touch the skin — the assignment stops
// resolving and the skin falls back to its measured shelf. That fallback is
// exactly why the measured classifier stays the floor and must never learn
// about user categories.
//
// The routes ride the same rest transport as the override store, so a pane with
// no backend degrades to "no user categories" rather than crashing the gallery.
// ---------------------------------------------------------------------------

/** The closed set of built-in shelf ids. The pane's THEME_CATEGORIES is the
 *  source of truth; this is a derived set so a user category cannot shadow a
 *  built-in one. Kept as a function so the tests read it the same way. */
function builtinCategoryIds() {
  return THEME_CATEGORIES.map(category => category.id)
}

/** Every USER category the backend holds, in the backend's own order. Tolerant
 *  about the envelope ({categories:[...]} or a bare array) but strict about the
 *  type: anything else means "no user categories", never a crash in the gallery. */
async function listCategories() {
  if (!_rest) return []
  let result
  try {
    result = await _rest('categories')
  } catch (e) {
    return []
  }
  const rows = result && Array.isArray(result.categories)
    ? result.categories
    : (Array.isArray(result) ? result : [])
  const out = []
  for (const row of rows) {
    if (row && typeof row === 'object' && typeof row.id === 'string' && row.id) {
      out.push({
        id: row.id,
        title: typeof row.title === 'string' ? row.title : row.id,
        order: typeof row.order === 'number' ? row.order : 0,
        names: Array.isArray(row.names) ? row.names : null
      })
    }
  }
  return out
}

/** Create ONE user category: POST /categories with a TITLE only. The backend
 *  slugifies the id, so the form offers one field and previews the id it will
 *  mint; a duplicate slug is a 409 the caller renders as a complaint on that
 *  field. Nothing is committed to local state until the backend has answered. */
async function createCategory(title) {
  if (!_rest) throw new Error(BACKEND_MISSING_MESSAGE)
  return await _rest('categories', {
    method: 'POST',
    body: { title: String(title || '').trim() }
  })
}

/** Drop ONE user category: DELETE /categories/{id}. No skin file and no index
 *  record is touched — a skin assigned to it falls back to its measured shelf. */
async function deleteCategory(id) {
  if (!_rest) throw new Error(BACKEND_MISSING_MESSAGE)
  return await _rest('categories/' + encodeURIComponent(id), { method: 'DELETE' })
}

/** Rename ONE user category: PATCH /categories/{id} with the TITLE only. The id
 *  is the key every skin's assignment holds, so it is immutable — a rename that
 *  changed it would orphan those skins. */
async function renameCategory(id, title) {
  if (!_rest) throw new Error(BACKEND_MISSING_MESSAGE)
  return await _rest('categories/' + encodeURIComponent(id), {
    method: 'PATCH',
    body: { title: String(title || '').trim() }
  })
}

/** Rewrite the WHOLE user-category order: PUT /categories/order with the FULL
 *  id list. A partial list is a 400 on the backend; this never sends one. */
async function reorderCategories(ids) {
  if (!_rest) throw new Error(BACKEND_MISSING_MESSAGE)
  return await _rest('categories/order', {
    method: 'PUT',
    body: { ids: Array.isArray(ids) ? ids.slice() : [] }
  })
}

/** The backend caps a MINTED id at its skin-name limit (64), in `_slugify_id`.
 *  Mirrored here so the preview cannot promise an id the backend would shorten. */
const CATEGORY_ID_MAX = 64

/** PURE: the id createCategory will mint. Mirrors `_slugify_id`: lower-case,
 *  runs of non-[a-z0-9] collapsed to one dash, trimmed at both ends, then cut at
 *  the cap with any hyphen the cut left removed. Unicode letters are NOT
 *  alphanumeric to that regex either, and `_slugify` itself stays unbounded
 *  because it normalises ids that already exist. */
function categorySlug(value) {
  const slug = String(value == null ? '' : value).trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return slug.slice(0, CATEGORY_ID_MAX).replace(/-+$/, '')
}

/** PURE: a new FULL id list with the item at `index` moved one slot up/down.
 *  Returns null at the ends, so no partial or no-op write can be sent. */
function movedCategoryIds(ids, index, direction) {
  const list = Array.isArray(ids) ? ids.slice() : []
  const i = Number(index)
  const j = direction === 'up' ? i - 1 : direction === 'down' ? i + 1 : -1
  if (!Number.isInteger(i) || i < 0 || i >= list.length || j < 0 || j >= list.length) return null
  const item = list.splice(i, 1)[0]
  list.splice(j, 0, item)
  return list
}

/** PURE: the optimistic category list after a move, with `order` reassigned
 *  densely from the built-ins' length. Returns null when the move is off the
 *  ends, which is what disables the buttons. */
function categoryOrderAfterMove(categories, id, direction) {
  const list = Array.isArray(categories) ? categories : []
  const index = list.findIndex(row => row && row.id === id)
  const ids = movedCategoryIds(list.map(row => row && row.id ? row.id : ''), index, direction)
  if (!ids) return null
  const base = builtinCategoryIds().length
  return ids.map((cid, i) => {
    const row = list.find(entry => entry && entry.id === cid)
    return row ? { ...row, order: base + i } : row
  })
}

/** PURE: the locals for one reorder. Reorders optimistically and sends the FULL
 *  list; on a failure it restores the PREVIOUS list and reports the error, so a
 *  failed write never looks like it landed. `setCategories` is the pane's setter
 *  and `refresh` re-reads the backend after a success. */
async function commitCategoryMove(categories, id, direction, setCategories, refresh) {
  const before = categories
  const next = categoryOrderAfterMove(before, id, direction)
  if (!next) return { moved: false, error: null, restored: before }
  setCategories(next)
  try {
    await reorderCategories(next.map(row => row.id))
    if (refresh) await refresh()
    return { moved: true, error: null, next: next }
  } catch (e) {
    setCategories(before)
    return { moved: false, error: e, restored: before }
  }
}

/** PURE: how many skins the pane already holds under a shelf. This is the cost
 *  a delete names — those skins fall back to their measured shelf and no skin
 *  file changes. Uses effectiveCategory so a names-claimed skin is counted too. */
function categorySkinCount(skins, categories, id) {
  const list = Array.isArray(skins) ? skins : []
  const cats = Array.isArray(categories) ? categories : []
  return list.filter(skin => !!skin && effectiveCategory(skin, cats) === id).length
}

/** PURE: the delete confirm for a user category. It names the count and the
 *  fallback before the click — a record-only delete is still not free. */
function categoryDeleteNotice(cat, count) {
  const title = (cat && (cat.title || cat.id)) || 'this category'
  const n = Number(count) || 0
  return {
    title: 'Delete ' + title + '?',
    message: n + (n === 1 ? ' skin holds this category.' : ' skins hold this category.'),
    detail: 'Those skins fall back to their measured shelf. Their files do not change.',
    confirm: 'Delete category'
  }
}

/** PURE: ONE warning for every category title a pack import left alone. The
 *  route reports {id, kept, offered}; one notice must name BOTH wordings. */
function categoryConflictNotice(conflicts) {
  const rows = Array.isArray(conflicts) ? conflicts.filter(row => row && typeof row === 'object') : []
  if (!rows.length) return null
  const kept = rows.map(row => row.kept).filter(v => typeof v === 'string' && v.trim())
  const offered = rows.map(row => row.offered).filter(v => typeof v === 'string' && v.trim())
  return {
    kind: 'warning',
    title: 'Category titles kept',
    message: rows.length + ' category title(s) were kept: ' + kept.join(', ') + '.',
    detail: 'The pack offered: ' + offered.join(', ') + '. Your own titles were left alone.'
  }
}

/** Assign ONE skin to a category, or clear the assignment with '' — the "reset
 *  to measured" choice. Rides the skin's own in-place route, so it obeys the same
 *  ownership rule putSkin does. */
async function putSkinCategory(name, category) {
  if (!_rest) throw new Error(BACKEND_MISSING_MESSAGE)
  return await _rest('skins/' + encodeURIComponent(name), {
    method: 'PUT',
    body: { category: category || '' }
  })
}

/** PURE: the category a skin lands in — the per-skin assignment first, then a
 *  user category whose `names` list claims it by name, then the MEASURED shelf.
 *
 *  1. A non-empty `scene.category` is the explicit assignment. It counts only
 *     while it names a built-in or a live user category, so an assignment left
 *     behind by a DELETED category falls through rather than orphaning the card
 *     in a shelf that is no longer rendered.
 *  2. A user category whose `names` list names this skin (exact name,
 *     case-insensitive; first match in declaration order).
 *  3. `sceneCategory(scene)` — the measured floor. This is why the measured
 *     classifier stays the floor and never learns about user categories. */
function effectiveCategory(scene, userCategories) {
  if (!scene || !scene.name) return 'neutral'
  const list = Array.isArray(userCategories) ? userCategories : []
  const live = new Set(builtinCategoryIds())
  for (const cat of list) {
    if (cat && typeof cat === 'object' && typeof cat.id === 'string' && cat.id) live.add(cat.id)
  }
  const assigned = typeof scene.category === 'string' ? scene.category.trim() : ''
  if (assigned && live.has(assigned)) return assigned
  const name = scene.name.toLowerCase()
  for (const cat of list) {
    const names = cat && Array.isArray(cat.names) ? cat.names : null
    if (!names) continue
    for (const claimed of names) {
      if (typeof claimed === 'string' && claimed.trim().toLowerCase() === name) {
        return cat && typeof cat.id === 'string' && cat.id ? cat.id : 'neutral'
      }
    }
  }
  return sceneCategory(scene)
}

/** PURE: map a failed create to a field-level complaint. A 409 (duplicate or a
 *  built-in id) is a NAME problem the user fixes in place; a 400 is a malformed
 *  entry. Mirrors duplicateFailure's contract so the modal treats them alike. */
function categoryCreateFailure(error) {
  const status = error && error.status ? error.status : null
  const message = error && error.message ? error.message : String(error)
  if (status === 409) {
    return {
      kind: 'collision', field: 'id', status: 409, message: message,
      notice: {
        kind: 'warning', title: 'Category already exists', message: message,
        detail: 'Pick a different id. The category was not created and nothing was changed.'
      }
    }
  }
  if (status === 400) {
    return {
      kind: 'invalid', field: 'id', status: 400, message: message,
      notice: {
        kind: 'warning', title: 'Category not created', message: message,
        detail: 'The id or title was rejected. Nothing was changed.'
      }
    }
  }
  return {
    kind: 'error', field: null, status: status, message: message,
    notice: {
      kind: 'warning', title: 'Category not created', message: message,
      detail: 'The backend refused the create. Nothing was changed.'
    }
  }
}

/** PURE: the schema-drift check for the category vocabulary. A category id the
 *  pane renders but the backend does not list (or vice versa) is exactly the
 *  drift this catches — the same failure mode the role drift already guards. */
function schemaCategoryDrift(backendIds, paneCategories) {
  const back = new Set(Array.isArray(backendIds) ? backendIds : [])
  const pane = (paneCategories || THEME_CATEGORIES).map(category => category.id)
  const drift = []
  for (const id of pane) if (!back.has(id)) drift.push({ id: id, side: 'pane' })
  for (const id of back) if (pane.indexOf(id) === -1) drift.push({ id: id, side: 'backend' })
  return drift
}

/** The one notice the category drift raises, or null when nothing drifted. */
function schemaCategoryDriftNotice(drift) {
  if (!drift || !drift.length) return null
  const first = drift[0]
  const more = drift.length > 1 ? ' (' + drift.length + ' categories disagree)' : ''
  return {
    kind: 'warning',
    title: 'Chroma category schema drift',
    message: 'Category ' + first.id + ' is known to the ' + first.side + ' only' + more,
    detail: 'The pane and the backend disagree about a category id. A category a skin is filed under may not render.'
  }
}

// ---------------------------------------------------------------------------
// The editor's SCHEMA (plan §19.2 item 1) — a drift alarm, not a rewrite.
//
// The six rows are the card's ANATOMY and stay the presentation contract; this
// does not rebuild them from the route. What /schema supplies instead is the
// mode pair and the size caps the writer enforces, and a WATCH for drift: if a
// role's primary skin key is not in the backend's own palette keys, the two
// vocabularies have silently disagreed, and that is a bug worth shouting about.
// Read once and cached for the session; an absent route (404 — not mounted, or
// an older backend) degrades to the pane's own defaults and never blocks the
// editor.
// ---------------------------------------------------------------------------

let _editorSchemaCache = null

/** GET /schema once per session. Null means "no schema here" — never a throw:
 *  an absent route (404) or any transport error degrades the editor to its own
 *  defaults rather than blocking it. */
async function fetchEditorSchema() {
  if (_editorSchemaCache) return _editorSchemaCache
  if (!_rest) return null
  try {
    const schema = await _rest('schema')
    if (schema && typeof schema === 'object') {
      _editorSchemaCache = schema
      return schema
    }
  } catch (e) {
    // A desktop-only install has no Python half. The host still hands us a
    // transport, so the first backend call comes back "not found" — and every
    // later one would too. One 404 is enough: retire the transport for the
    // session so no other surface reports a backend that was never installed.
    if (isMissingRoute(e)) _rest = null
    return null
  }
  return null
}

/** The mode pair the editor offers: the backend's when /schema answered, the
 *  long-standing pair when it did not. The two agree today; reading it is what
 *  keeps them from drifting apart silently. */
function editorModes(schema) {
  const modes = schema && Array.isArray(schema.modes)
    ? schema.modes.filter(mode => mode === 'light' || mode === 'dark')
    : []
  return modes.length ? modes : ['light', 'dark']
}

/** The writer's size caps from /schema, or null when the route did not say.
 *  The pane DISPLAYS these rather than re-declaring the numbers. */
function schemaCaps(schema) {
  const caps = schema && schema.caps && typeof schema.caps === 'object' ? schema.caps : null
  if (!caps) return null
  const maxColors = typeof caps.maxColors === 'number' ? caps.maxColors : null
  const maxBytes = typeof caps.maxBytes === 'number' ? caps.maxBytes : null
  if (maxColors === null && maxBytes === null) return null
  return { maxColors: maxColors, maxBytes: maxBytes }
}

/** Pure drift check: roles whose PRIMARY skin key the backend's palette does
 *  not list. Empty means the two vocabularies agree. */
function schemaDrift(roles, paletteKeys) {
  const known = new Set(Array.isArray(paletteKeys) ? paletteKeys : [])
  const drift = []
  for (const role of roles || []) {
    const key = role && role.keys ? role.keys[0] : null
    if (key && !known.has(key)) drift.push({ role: role.id, key: key })
  }
  return drift
}

/** The one notice the drift alarm raises, or null when nothing drifted. Names
 *  the first offending role and key, so the message is actionable. */
const TYPOGRAPHY_KEYS = ['fontSans', 'fontMono']
const FORBIDDEN_TYPO_CHARS = /[;{}<>\n]/

/** A user-typed font stack is valid when it carries no CSS-breaking character.
 *  The backend refuses these by name; the pane refuses them locally so the
 *  user sees the error before a round trip. */
function validTypoStack(value) {
  if (typeof value !== 'string' || !value.trim()) return false
  return !FORBIDDEN_TYPO_CHARS.test(value)
}

/** The emoji fallback is mandatory: a chosen font silently loses colour-emoji
 *  glyphs without it, and the bug reads as "the emoji broke". */
function withEmojiFallback(stack) {
  if (!stack) return stack
  return stack.includes(EMOJI_FALLBACK) ? stack : stack + ', ' + EMOJI_FALLBACK
}

/** PURE: the typography drift check. A font key the pane renders but the
 *  backend refuses is the drift this catches. */
function schemaTypoDrift(schemaTypography) {
  const known = new Set(Array.isArray(schemaTypography)
    ? schemaTypography.map(item => item && item.id)
    : [])
  const drift = []
  for (const key of TYPOGRAPHY_KEYS) {
    if (!known.has(key)) drift.push({ key: key, side: 'pane' })
  }
  return drift
}

/** The one notice the typography drift raises, or null when nothing drifted. */
function schemaTypoDriftNotice(drift) {
  if (!drift || !drift.length) return null
  const first = drift[0]
  const more = drift.length > 1 ? ' (' + drift.length + ' font keys disagree)' : ''
  return {
    kind: 'warning',
    title: 'Chroma typography schema drift',
    message: 'Font key ' + first.key + ' is rendered by the pane, absent from GET /schema' + more,
    detail: 'The pane and the backend disagree about a font key. A font save may be refused.'
  }
}

function schemaDriftNotice(drift) {
  if (!drift || !drift.length) return null
  const first = drift[0]
  const more = drift.length > 1 ? ' (' + drift.length + ' roles disagree)' : ''
  return {
    kind: 'warning',
    title: 'Chroma editor schema drift',
    message: 'Role ' + first.role + ' writes ' + first.key + ', absent from GET /schema' + more,
    detail: 'The pane and the backend disagree about an editable key. The writer may refuse a save.'
  }
}

/** The quiet, once-per-session note when /schema is not mounted. The editor
 *  keeps working on its own defaults; this says so rather than looking broken. */
function schemaMissingNotice() {
  return {
    kind: 'info',
    title: 'Chroma editor: no schema',
    message: 'Running without GET /schema — using the editor own defaults',
    detail: 'The schema route mounts when the Chroma backend is imported. The editor still works.'
  }
}

/**
 * Mirror a saved/forked scene into Chroma's boot store.
 *
 * register() reads this store synchronously, before the Python backend is
 * mounted. A fork that lives only in IMPORTED_SKINS vanishes on restart: the
 * persisted skin preference then names a theme nobody contributed and Desktop
 * coerces it back to the default. Imports already persist through persistTheme;
 * owned saves and forks must take the same door. Best-effort, like every boot
 * write -- a refused cache must not fail a write that already landed.
 */
function persistOwnedScene(scene) {
  if (!scene || !scene.name) return false
  try {
    return persistTheme({
      name: scene.name,
      label: scene.label || scene.name,
      description: scene.description || 'Chroma skin',
      colors: scene.lightColors || scene.colors || {},
      darkColors: scene.darkColors || undefined,
      typography: scene.typography || undefined,
      themePickerSource: 'owned'
    })
  } catch (e) {
    return false
  }
}

/** After an in-place save the pane's own copy of the scene is stale — the file
 *  changed under it. Fold the written palettes back into the scene the gallery
 *  reads, so the card and a re-seeded editor show what was actually saved
 *  rather than the colours the skin had when the editor opened. The payload is
 *  the backend's own read-back (it may normalise), never the local draft.
 *  The merged scene is ALSO cached for boot: a save without this write is a
 *  session-only edit, and the core escape hatch (fork, then edit) breaks on
 *  the next Desktop start. */
function foldSavedSkin(name, saved) {
  const pick = value => (value && typeof value === 'object' && Object.keys(value).length ? value : null)
  const light = saved ? pick(saved.light) : null
  const dark = saved ? pick(saved.dark) : null
  const typography = saved ? pick(saved.typography) : null
  const gateway = saved && saved.gateway && typeof saved.gateway === 'object' ? saved.gateway : null
  if (!light && !dark && !typography && !gateway) return
  const merged = scene => {
    const next = safeMerge(scene)
    if (light) {
      next.lightColors = safeMerge(scene.lightColors || scene.colors || {}, light)
      next.colors = next.lightColors
    }
    if (dark) next.darkColors = safeMerge(scene.darkColors || scene.colors || {}, dark)
    if (typography) next.typography = safeMerge(scene.typography || {}, typography)
    if (gateway) {
      if (gateway.light) next.gatewayLightName = gateway.light
      if (gateway.dark) next.gatewayDarkName = gateway.dark
    }
    return next
  }
  const index = IMPORTED_SKINS.findIndex(scene => scene && scene.name === name)
  if (index >= 0) {
    IMPORTED_SKINS[index] = merged(IMPORTED_SKINS[index])
    persistOwnedScene(IMPORTED_SKINS[index])
    return
  }
  const scene = merged({
    name: name,
    label: name,
    description: 'Chroma skin',
    modeSupport: light && dark ? 'dynamic' : (light ? 'light' : 'dark'),
    colors: light || dark || {},
    lightColors: light || {},
    darkColors: dark || undefined,
    typography: typography || undefined
  })
  if (gateway) {
    if (gateway.light) scene.gatewayLightName = gateway.light
    if (gateway.dark) scene.gatewayDarkName = gateway.dark
  }
  IMPORTED_SKINS.push(scene)
  persistOwnedScene(scene)
}

// ---------------------------------------------------------------------------
// E2 — the duplicate action and the fork (plan §5, §18.3).
//
// POST /skins/duplicate forks the EFFECTIVE palette into a brand-new OWNED
// skin. It is the escape hatch §3 requires: a built-in's authored file is
// NEVER rewritten (§17.1), so the way to edit a shipped theme's copy is to
// fork it. The pane resolves nothing — it sends both palettes in the SAME
// skin-keyed vocabulary overridePayload already builds, so the backend invents
// no colour and the fork cannot disagree with the editor's own preview.
//
// Every builder here is PURE and named, so the suite drives them without a DOM
// (the discipline exportArtifact already keeps).
// ---------------------------------------------------------------------------

/** A slug the backend accepts: lowercase [a-z0-9-], no leading/trailing dash.
 *  The pane validates the name BEFORE it posts, so a bad name is a field-level
 *  complaint rather than a surprise (the backend still refuses it). */
function isSlug(value) {
  const s = typeof value === 'string' ? value.trim() : ''
  return s.length > 0 && slug(s) === s
}

/** The pre-filled name for a fork: `<name>-copy`, always a valid slug. */
function duplicateSlug(sourceName) {
  return (slug(sourceName) || 'skin') + '-copy'
}

/** The name a duplicate actually got. The backend grants a free name when the
 *  requested one is taken, so the RESPONSE wins; the request is the fallback for
 *  a backend that answers without one. One helper so the card, the toast and the
 *  stored record can never disagree about which skin was written. */
function duplicateResultName(result, requested) {
  return (result && result.name) ? result.name : requested
}

/** The default label for a fork: the source's label plus ' copy'. */
function duplicateLabel(sourceLabel, sourceName) {
  const base = (typeof sourceLabel === 'string' && sourceLabel.trim())
    ? sourceLabel.trim()
    : ((typeof sourceName === 'string' && sourceName.trim()) ? sourceName.trim() : 'Skin')
  return base + ' copy'
}

/** PURE: the POST /skins/duplicate body (§5). Both palettes are the CONCRETE
 *  skin keys the editor's draft maps to (overridePayload); `label` defaults to
 *  the source's label + ' copy', never left empty. */
function duplicateBody(draftRoles, to, label, modes, source) {
  const palettes = overridePayload(draftRoles, modes)
  const given = typeof label === 'string' ? label.trim() : ''
  const body = {
    to: to,
    label: given || duplicateLabel(source && source.label, source && source.name),
    light: palettes.light,
    dark: palettes.dark
  }
  // A fork of a font-edited scene carries the fonts too; an all-colour fork
  // keeps the exact body it always had.
  if (palettes.typography && Object.keys(palettes.typography).length) {
    body.typography = palettes.typography
  }
  return body
}

/** PURE: how a duplicate failure is SHOWN. A 409 is a field-level COLLISION on
 *  the name — the modal stays open and the colours stay put — not a thrown
 *  crash. A 400 is a bad name/role/colour the backend named; anything else is
 *  an honest error. */
function duplicateFailure(error) {
  const status = (error && (error.status || error.statusCode)) || 0
  const raw = error && error.message ? error.message : String(error || 'unknown error')
  if (status === 409) {
    return {
      kind: 'collision',
      field: 'to',
      status: 409,
      message: raw,
      notice: {
        kind: 'warning',
        title: 'That name is taken',
        message: 'A skin or built-in already holds that name',
        detail: raw + ' — pick another name. Your colours are untouched.'
      }
    }
  }
  if (status === 400) {
    return {
      kind: 'invalid',
      field: 'to',
      status: 400,
      message: raw,
      notice: {
        kind: 'error',
        title: 'Duplicate refused',
        message: 'The backend refused the fork: ' + raw,
        detail: 'Fix the name or colour it names and try again — nothing was written.'
      }
    }
  }
  return {
    kind: 'error',
    field: null,
    status: status,
    message: raw,
    notice: {
      kind: 'error',
      title: 'Duplicate failed',
      message: 'Duplicate failed: ' + raw,
      detail: 'Nothing was changed. Your palettes are still here.'
    }
  }
}

/** POST /skins/duplicate — the one writer E2 adds. */
async function duplicateSkin(to, label, light, dark, typography) {
  if (!_rest) throw new Error(BACKEND_MISSING_MESSAGE)
  const body = { to: to, label: label, light: light || {}, dark: dark || {} }
  if (typography && Object.keys(typography).length) body.typography = typography
  return await _rest('skins/duplicate', {
    method: 'POST',
    body
  })
}

// ---------------------------------------------------------------------------
// E3 — packs (plan §7, §16.1). Four behaviours, all in this pane: LIST (with
// member counts and a visible missing-member warning), EXPORT through the SAME
// saveTextFile channel exportArtifact already uses, IMPORT (always preview
// before write), and DELETE (record-only vs record + skins).
// ---------------------------------------------------------------------------

/** GET /packs. Tolerant about the envelope; a backend that answers with
 *  something else means "no packs", never a crash in the pane. */
async function listPacks() {
  if (!_rest) return []
  const result = await _rest('packs')
  const rows = result && Array.isArray(result.packs) ? result.packs : (Array.isArray(result) ? result : [])
  return rows.filter(row => row && typeof row === 'object')
}

/** POST /packs/export. Returns the bundle document the backend built. */
async function requestPackExport(name, members, author) {
  if (!_rest) throw new Error(BACKEND_MISSING_MESSAGE)
  return await _rest('packs/export', {
    method: 'POST',
    body: { name: name, members: members, author: author || '' }
  })
}

/** POST /packs/import. dryRun:true previews; dryRun:false writes. The batch is
 *  one transaction on the backend, which rolls a failed import back. */
async function requestPackImport(bundle, dryRun) {
  if (!_rest) throw new Error(BACKEND_MISSING_MESSAGE)
  const body = safeMerge(bundle, { dryRun: dryRun ? true : false })
  return await _rest('packs/import', { method: 'POST', body })
}

/** DELETE /packs/{slug}?withSkins=… — record only by default. */
async function dropPack(packSlug, withSkins) {
  if (!_rest) throw new Error(BACKEND_MISSING_MESSAGE)
  return await _rest('packs/' + encodeURIComponent(packSlug) + '?withSkins=' + (withSkins ? 'true' : 'false'), { method: 'DELETE' })
}

/** PURE: the POST /packs/export body. */
function packExportBody(name, members, author) {
  return {
    name: typeof name === 'string' ? name.trim() : '',
    members: (Array.isArray(members) ? members : []).filter(m => typeof m === 'string' && m),
    author: typeof author === 'string' ? author.trim() : ''
  }
}

/** PURE: the export filename — the pack's SLUG + '.json' (brief, §7). */
function packFilename(nameOrSlug) {
  return (slug(nameOrSlug) || 'chroma-pack') + '.json'
}

/** PURE: map a returned bundle to the file the user receives, exactly as
 *  exportArtifact maps a REST payload. */
function packArtifact(bundle) {
  if (!bundle || typeof bundle !== 'object' || !bundle.name) {
    throw new Error('pack export returned no bundle')
  }
  return { filename: packFilename(bundle.name), text: JSON.stringify(bundle, null, 2) }
}

/** PURE: assemble a bundle document (§7). The backend BUILDS the bundle for
 *  POST /packs/export; this mirrors the same shape so a document can be
 *  round-tripped through parsePackBundle and the format can be pinned in a test
 *  without a live backend. */
function packBundle(name, skins, options) {
  const opts = options || {}
  return {
    chroma_pack: 1,
    name: name,
    author: opts.author || '',
    created: opts.created || '',
    categories: Array.isArray(opts.categories) ? opts.categories : [],
    skins: Array.isArray(skins) ? skins : []
  }
}

/** PURE: the count badge beside the section heading. */
function packCountLabel(packs) {
  const n = Array.isArray(packs) ? packs.length : 0
  return n === 1 ? '1 pack' : n + ' packs'
}

/** PURE: the members of this pack whose files are GONE. Never render a pack
 *  that quietly lost members as if it were whole. */
function packMissing(pack) {
  return pack && Array.isArray(pack.missing) ? pack.missing.filter(m => typeof m === 'string' && m) : []
}

/** PURE: one line describing a pack's membership, honest about absence. */
function packMemberSummary(pack) {
  const count = pack && typeof pack.memberCount === 'number'
    ? pack.memberCount
    : (pack && Array.isArray(pack.members) ? pack.members.length : 0)
  const missing = packMissing(pack)
  if (!missing.length) return count + (count === 1 ? ' skin' : ' skins')
  const present = Math.max(0, count - missing.length)
  return present + ' of ' + count + ' skins present — ' + missing.length + ' missing'
}

/** PURE: the warning a pack with missing members carries, or null when whole. */
function packMissingNotice(pack) {
  const missing = packMissing(pack)
  if (!missing.length) return null
  return {
    kind: 'warning',
    title: 'Pack ' + ((pack && (pack.name || pack.slug)) || '') + ' is incomplete',
    message: missing.length + ' member(s) are missing: ' + missing.join(', '),
    detail: 'The pack record names skins whose files are gone. Re-import it, or export it as it stands.'
  }
}

/** PURE: parse an imported bundle defensively (§7, "hostile by default").
 *  Returns {ok:true, bundle} or {ok:false, error:<readable>} — never a stack
 *  trace, never a silently-dropped role or a bare-string error. */
function parsePackBundle(text) {
  let data
  try {
    data = parseTolerantJson(text)
  } catch (e) {
    return { ok: false, error: 'This is not valid JSON: ' + (e && e.message ? e.message : e) }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'A pack bundle is a JSON object, not ' + (Array.isArray(data) ? 'an array' : (data === null ? 'null' : typeof data)) }
  }
  if (data.chroma_pack !== 1) {
    return { ok: false, error: 'Not a Chroma pack bundle — chroma_pack must be 1, saw ' + JSON.stringify(data.chroma_pack) }
  }
  if (typeof data.name !== 'string' || !data.name.trim()) {
    return { ok: false, error: 'The bundle has no pack name' }
  }
  if (!isSlug(data.name)) {
    return { ok: false, error: 'The pack name "' + data.name + '" is not a slug (lowercase, dashes and digits only)' }
  }
  if (!Array.isArray(data.skins)) {
    return { ok: false, error: 'The bundle carries no skins array' }
  }
  for (const skin of data.skins) {
    if (!skin || typeof skin !== 'object' || typeof skin.name !== 'string' || !skin.name.trim()) {
      return { ok: false, error: 'A skin in the bundle has no name' }
    }
    if (!isSlug(skin.name)) {
      return { ok: false, error: 'Skin "' + skin.name + '" is not a slug' }
    }
    for (const modeKey of ['light', 'dark']) {
      const palette = skin[modeKey]
      if (palette === undefined || palette === null) continue
      if (typeof palette !== 'object' || Array.isArray(palette)) {
        return { ok: false, error: 'Skin "' + skin.name + '" has a bad ' + modeKey + ' palette' }
      }
      for (const key of Object.keys(palette)) {
        if (!normaliseHex(palette[key])) {
          return { ok: false, error: 'Skin "' + skin.name + '" has a ' + modeKey + ' value "' + String(palette[key]) + '" that is not #rrggbb' }
        }
      }
    }
  }
  const categories = Array.isArray(data.categories) ? data.categories : []
  return { ok: true, bundle: safeMerge(data, { categories: categories }) }
}

/** PURE: group the backend's dry-run skins by status (§7): a skin that is new,
 *  identical (skipped), or collides with an existing different skin. The seed
 *  matters: applyPackChoices renames only when a choice already exists, so an
 *  untouched collision must carry the backend's resolved name. */
function groupImportPlan(preview) {
  const skins = preview && Array.isArray(preview.skins) ? preview.skins : []
  const groups = { new: [], identical: [], collides: [], choices: {} }
  for (const row of skins) {
    if (!row || typeof row !== 'object' || typeof row.name !== 'string') continue
    const status = (row.status === 'identical' || row.status === 'collides') ? row.status : 'new'
    const to = typeof row.resolved === 'string' ? row.resolved : ''
    groups[status].push({ name: row.name, status: status, to: to })
    if (status === 'collides' && to) groups.choices[row.name] = { action: 'rename', to: to }
  }
  return groups
}

/** PURE: the counts the preview header reads before the user confirms. */
function packImportSummary(groups) {
  const g = groups || { new: [], identical: [], collides: [] }
  return { total: g.new.length + g.identical.length + g.collides.length, isNew: g.new.length, identical: g.identical.length, collides: g.collides.length }
}

/** PURE: apply the user's collision choices to the bundle, so the CONFIRMED
 *  payload is `{...bundle, dryRun:false}` exactly — the pinned contract adds no
 *  side channel for choices. A rename rewrites that skin's name; a skip drops
 *  it and is reported. A skin with no choice is left as it stands. */
function applyPackChoices(bundle, choices) {
  const decisions = choices && typeof choices === 'object' ? choices : {}
  const skins = []
  const skipped = []
  for (const skin of (bundle && Array.isArray(bundle.skins) ? bundle.skins : [])) {
    const name = skin && skin.name
    const choice = decisions[name]
    if (choice && choice.action === 'skip') { skipped.push(name); continue }
    if (choice && choice.action === 'rename' && typeof choice.to === 'string' && choice.to.trim()) {
      skins.push(safeMerge(skin, { name: choice.to.trim() }))
      continue
    }
    skins.push(skin)
  }
  return { bundle: safeMerge(bundle, { skins: skins }), skipped: skipped }
}

/** PURE: the notice an applied import reports. */
function packImportNotice(applied) {
  const written = applied && Array.isArray(applied.imported) ? applied.imported : []
  const skipped = applied && Array.isArray(applied.skipped) ? applied.skipped : []
  return {
    kind: written.length ? 'success' : 'info',
    title: 'Pack imported',
    message: written.length + ' skin(s) written' + (skipped.length ? ', ' + skipped.length + ' skipped' : ''),
    detail: skipped.length ? 'Skipped: ' + skipped.join(', ') : 'Every skin in the bundle is now owned by you.'
  }
}

/** PURE: the words a destructive delete and a record-only delete each carry.
 *  The destructive choice gets a confirm step in the pane. */
function packDeleteNotice(pack, withSkins) {
  const name = (pack && (pack.name || pack.slug)) || 'this pack'
  return {
    withSkins: !!withSkins,
    title: withSkins ? 'Delete the ' + name + ' record AND its skins?' : 'Delete the ' + name + ' record?',
    message: withSkins
      ? 'The pack record and every skin it names that Chroma owns and that still exists go to skins/.chroma/_trash/. Chroma has no in-app restore.'
      : 'The pack record is dropped; the skins themselves stay.',
    confirm: withSkins ? 'Delete pack + skins' : 'Delete record'
  }
}

/** Did the backend answer "no such route"? A new route does not exist until
 *  Hermes restarts, because a mounted plugin_api.py is never re-imported, so the
 *  editor has to say that instead of looking broken (plan §14.1, §17.4). */
function isMissingRoute(error) {
  if (!error) return false
  const status = error.status || error.statusCode || (error.response && error.response.status)
  if (status === 404) return true
  return /\b404\b|not found/i.test(String(error.message || error))
}

/** The notice a failed save or reset produces. Pure, so both writes say the same
 *  thing and the test asserts the words without a DOM.
 *
 *  Never a success and never a cleared draft: the caller keeps the user's edit
 *  because this notice is the only thing that changed. A 404 means the routes
 *  are not mounted yet — the one instruction that actually helps is "restart". */
function overrideFailureNotice(error, action, door) {
  const what = action === 'reset' ? 'Reset' : 'Save'
  const where = door === 'skin' ? 'skin' : 'override'
  if (isMissingRoute(error)) {
    const rawDetail = error && error.message ? String(error.message) : ''
    // Two different 404s, two different facts. A missing skin FILE means nothing
    // Chroma wrote exists to edit; no override means the authored palette is fine
    // and there is simply nothing saved on top of it. Saying the first when the
    // second is true sends the user to import a skin they already have.
    if (/has no override to reset/i.test(rawDetail)) {
      return {
        kind: 'info',
        title: 'Nothing to reset',
        message: 'This scene has no saved override',
        detail: 'The authored palette is untouched. Edit the scene and save to make an override.'
      }
    }
    if (/has no skin file|not a skin Chroma manages/i.test(rawDetail)) {
      return {
        kind: 'error',
        title: what + ' did not run',
        message: 'No authored palette on disk for this scene',
        detail: 'Chroma has no authored file for this skin. Import or recreate the skin first; restarting Hermes will not create it.'
      }
    }
    return {
      kind: 'error',
      title: what + ' did not run',
      message: 'Restart Hermes to enable the editor',
      detail: 'The ' + where + ' routes mount when the Chroma backend is imported, and a running '
        + 'backend is never re-imported. Restart Hermes, then try again — your edit is still here.'
    }
  }
  const raw = error && error.message ? error.message : String(error || 'unknown error')
  if (raw === BACKEND_MISSING_MESSAGE) {
    return {
      kind: 'error',
      title: what + ' needs the Chroma backend',
      message: 'The gateway half is not installed',
      detail: 'An ' + where + ' is stored by the Python half. Install it, restart Hermes, and try again.'
    }
  }
  return {
    kind: 'error',
    title: door === 'skin' ? 'Skin save failed' : what + ' failed',
    message: what + ' failed: ' + raw,
    detail: 'Nothing was changed, and nothing was thrown away. The ' + where + ' write did not go through.'
  }
}

/** Pure: which file a saved export carries, and its contents. Kept pure so the
 *  test asserts the mapping without needing a DOM or a Blob.
 *  A single skin saves as its own YAML. A bulk export saves the backend's JSON
 *  bundle of {name, yaml} pairs — the envelope the backend already names
 *  chroma-skins.json, so the file matches what the API declared. */
function exportArtifact(payload) {
  if (!payload || !Array.isArray(payload.files) || !payload.files.length) {
    throw new Error('export returned no files')
  }
  if (payload.files.length === 1 && typeof payload.filename === 'string' && /\.ya?ml$/i.test(payload.filename)) {
    return { filename: payload.filename, text: payload.files[0].yaml }
  }
  return { filename: payload.filename || 'chroma-skins.json', text: JSON.stringify(payload, null, 2) }
}

/** Save a text file from the renderer. `host` exposes no save API, so this uses
 *  an anchor + blob — which is not a fallback but the supported path: Electron's
 *  will-download handler routes renderer anchor/blob downloads to the user's
 *  Downloads folder with a save dialog (installDownloadHandling in
 *  apps/desktop/electron/main.ts). */
function saveTextFile(filename, text) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** Every provenance tag an imported theme may carry. Stored themes are only
 *  re-hydrated for a tag in this list, so a stray localStorage entry cannot
 *  become a phantom card. */
const IMPORT_SOURCES = ['tweakcn', 'windows-terminal', 'base16', 'vscode', 'owned', 'local']

let _importedLoaded = false
function ensureImportedSkinsLoaded() {
  if (_importedLoaded) return
  _importedLoaded = true
  for (const t of Object.values(readStoredThemes())) {
    if (t && IMPORT_SOURCES.indexOf(t.themePickerSource || t.source) >= 0) {
      const scene = { name: t.name, label: t.label || t.name, description: t.description || 'Imported theme',
        modeSupport: sceneModeSupport(t), palette: sceneModeSupport(t),
        colors: t.colors, lightColors: t.colors, darkColors: t.darkColors, typography: t.typography }
      if (!IMPORTED_SKINS.some(s => s.name === scene.name)) IMPORTED_SKINS.push(scene)
    }
  }
}

/**
 * Hand a scene switch to Desktop's ThemeProvider. This is the ONLY apply path:
 * the provider paints the root tokens, sets the native chrome, writes the boot
 * keys and persists the per-profile choice (context.tsx: applyTheme, setTheme).
 * Chroma keeps no copy of that job.
 *
 * Outside React (no captured api yet) the SDK's requestTheme is the same door:
 * it resolves the name, enqueues it, and the provider drains the queue when it
 * mounts.
 *
 * Returns { ok, reason } so the caller can TELL the user when a switch did not
 * land, instead of painting a second time behind the provider's back.
 */
function handThemeToProvider(name, mode, api) {
  const target = api || desktopThemeApi

  if (!target || typeof target.setTheme !== 'function') {
    try {
      if (typeof requestTheme === 'function' && requestTheme(name)) return { ok: true, reason: 'queued' }
    } catch {
      return { ok: false, reason: 'threw' }
    }
    return { ok: false, reason: 'no-provider' }
  }

  // The host's setTheme coerces a name it cannot resolve to the DEFAULT skin and
  // PERSISTS it (context.tsx: normalizeSkin), so handing it an unknown name
  // rewrites the user's profile. availableThemes is the same merged set its own
  // resolveTheme searches, so a name it lists is a name it can resolve.
  //
  // Skipped when the host publishes no list, and when the list is empty: an
  // empty list means "nothing to switch to" (use-skin-command.ts), and a scene
  // lands in the list only once THEMES_AREA has published it.
  const list = target.availableThemes
  let resolvedName = name
  if (!_publishedThemeNames.has(name) && Array.isArray(list) && list.length) {
    // Name first, label second: a contribution whose LABEL equals another
    // theme's NAME must not win on list order.
    const match = list.find(t => t && t.name === name) || list.find(t => t && t.label === name)
    if (!match) return { ok: false, reason: 'unresolved' }
    // Hand over the HOST's name, not the caller's string: setTheme resolves by
    // name, so a label would be coerced to the default skin and persisted.
    resolvedName = match.name || name
  }

  try {
    target.setTheme(resolvedName)
    // setMode PERSISTS the polarity it is given. A user on 'system' would be
    // pinned to explicit light/dark by the first theme they apply, so their
    // preference is left alone and the provider keeps following the OS.
    if (typeof target.setMode === 'function' && target.mode !== 'system') target.setMode(mode)
    return { ok: true, reason: '' }
  } catch {
    return { ok: false, reason: 'threw' }
  }
}

/**
 * Why a switch did not land, in the user's words. A silent no-op is the worst
 * outcome: the card looks applied and the surface does not move.
 */
function handOffFailureNotice(scene, reason) {
  const label = scene && (scene.label || scene.name) ? (scene.label || scene.name) : 'That theme'
  if (reason === 'unresolved') {
    return {
      kind: 'warning',
      message: label + ' is not registered with Desktop yet, so it cannot be applied. Reload Desktop and try again.'
    }
  }
  return {
    kind: 'error',
    message: label + ' could not be handed to Desktop, so the surface did not change. Reload Desktop and try again.'
  }
}


/**
 * Capture Desktop's theme API for the module while the host component lives.
 * Desktop's provider memoizes setTheme/setMode, so the deps stay stable.
 *
 * The picker page and the command-bar chip both call this hook and share the
 * one module slot, so a refcount decides when it may be cleared: the FIRST
 * consumer to mount fills it and every consumer keeps the slot alive until the
 * LAST one unmounts. Clearing on any single unmount left the still-mounted chip
 * unable to hand a switch to the provider, and the next Desktop render reverted
 * the surface — "the theme does not stick".
 */
function useDesktopThemeApi() {
  const api = useTheme()
  useEffect(() => {
    if (!api || typeof api.setTheme !== 'function') return undefined
    desktopThemeApi = {
      setTheme: api.setTheme,
      setMode: api.setMode,
      // The host's theme list, so syncDesktopState can tell a name the host
      // can resolve from one it cannot. The provider memoizes the list, so
      // this stays stable for the life of the mount.
      availableThemes: api.availableThemes
    }
    desktopThemeApiConsumers += 1
    return () => {
      desktopThemeApiConsumers = Math.max(0, desktopThemeApiConsumers - 1)
      if (desktopThemeApiConsumers === 0) desktopThemeApi = null
    }
  }, [api && api.setTheme, api && api.setMode, api && api.availableThemes])
  return api
}
// Synchronous boot read of the override store. Returns {} when there is no
// mirror or it is unreadable — the authored palettes are the fallback, exactly
// as when the backend is absent.
function readOverrideMirror() {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(OVERRIDES_MIRROR_KEY) || '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

// Mirror one override change for the next boot. Best-effort by design: a failure
// costs the next boot its override, never the current save, which the backend
// has already accepted.
function writeOverrideMirror(scene, override) {
  try {
    const mirror = readOverrideMirror()
    if (override) {
      mirror[scene] = override
    } else {
      delete mirror[scene]
    }
    window.localStorage.setItem(OVERRIDES_MIRROR_KEY, JSON.stringify(mirror))
    return true
  } catch {
    return false
  }
}

function readRecord(key) {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) || '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 *  Chroma's record of the last applied scene per profile.
 *
 *  This is NOT the app's appearance store and does not replace it: the provider
 *  persists the active skin itself (skinPref) when setTheme runs, and paints from
 *  it at boot. Chroma keeps this only for its own defaults -- which card to mark,
 *  which mode a profile prefers -- so a Desktop update cannot collide with it and
 *  Chroma cannot collide with Desktop.
 *
 *  Upstream review, item 2: a plugin must not write the app's own keys
 *  (hermes-desktop-theme-v2, hermes-desktop-mode-v1, hermes-desktop-profile-*).
 *  The legacy read below is the ONE exception, and it only reads: an installation
 *  that predates this store is seeded from what the app already had.
 */
const CHROMA_APPEARANCE_KEY = 'chroma-appearance-v1'

function readAppearanceMap() {
  const parsed = storeRead(CHROMA_APPEARANCE_KEY, {})
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
}

function persistAppearance(themeName, mode, profile = 'default') {
  const map = readAppearanceMap()
  map[profile] = { theme: themeName, mode }
  return storeWrite(CHROMA_APPEARANCE_KEY, map)
}

function readAppearance(profile = 'default') {
  const saved = readAppearanceMap()[profile]
  if (saved && typeof saved === 'object' && saved.theme) {
    return { theme: saved.theme, mode: saved.mode === 'dark' ? 'dark' : 'light' }
  }
  // Seed only. These keys belong to Desktop; read them, never write them.
  try {
    const legacyTheme = profile === 'default'
      ? window.localStorage.getItem(SKIN_KEY)
      : readRecord(PROFILE_SKINS_KEY)[profile] || window.localStorage.getItem(SKIN_KEY)
    const legacyMode = profile === 'default'
      ? window.localStorage.getItem(MODE_KEY)
      : readRecord(PROFILE_MODES_KEY)[profile] || window.localStorage.getItem(MODE_KEY)
    return { theme: legacyTheme || 'nous', mode: legacyMode === 'dark' ? 'dark' : 'light' }
  } catch {
    return { theme: 'nous', mode: 'light' }
  }
}

// --- apply scope -----------------------------------------------------------
//
// Per-profile Desktop themes are the Desktop's OWN behaviour: ThemeProvider
// persists the active skin per profile (skinPref -> its own store) and Chroma
// inherits it because it applies through setTheme(). What flattens the user's
// per-profile intent is OUR gateway broadcast -- config.set writes the one global
// display.skin and broadcasts skin.changed, and an inbound broadcast is drained
// through setTheme, which persists into whichever profile is active right then.
//
// So the scope decides only whether a pick is BROADCAST. The default is
// 'everywhere', which is today's behaviour: silently changing what every existing
// pick does would repeat the gateway-sync removal.

const APPLY_SCOPE_LOCAL = 'profile'
const APPLY_SCOPE_EVERYWHERE = 'everywhere'

function readApplyScope(profile = 'default') {
  return readRecord(APPLY_SCOPE_KEY)[profile] === APPLY_SCOPE_LOCAL
    ? APPLY_SCOPE_LOCAL
    : APPLY_SCOPE_EVERYWHERE
}

function writeApplyScope(profile, scope) {
  try {
    const next = { ...readRecord(APPLY_SCOPE_KEY) }
    if (scope === APPLY_SCOPE_LOCAL) next[profile] = APPLY_SCOPE_LOCAL
    else delete next[profile]
    window.localStorage.setItem(APPLY_SCOPE_KEY, JSON.stringify(next))
    return true
  } catch {
    return false
  }
}

/** Defaults to squares on anything unrecognised, including a storage failure:
 *  the gallery must always render. */
function readCardShape() {
  let stored = null
  try { stored = window.localStorage.getItem(CARD_SHAPE_KEY) } catch (e) { return 'square' }
  return CARD_SHAPES.indexOf(stored) >= 0 ? stored : 'square'
}

function writeCardShape(shape) {
  if (CARD_SHAPES.indexOf(shape) < 0) return false
  try {
    window.localStorage.setItem(CARD_SHAPE_KEY, shape)
    return true
  } catch {
    return false
  }
}

// Favourites are the user's own shelf: the skin names they starred, in the order
// they starred them, under Chroma's own key. Read is defensive in both
// directions - a corrupt store and a hand-edited list of junk both degrade to
// the list that survives, never to a thrown render.
const FAVORITES_KEY = 'chroma-favorites-v1'

function readFavorites() {
  let raw = null
  try {
    raw = window.localStorage.getItem(FAVORITES_KEY)
  } catch {
    return []
  }
  let parsed = null
  try {
    parsed = JSON.parse(raw || '[]')
  } catch {
    return []
  }
  return cleanFavoriteNames(parsed)
}

function cleanFavoriteNames(list) {
  const out = []
  if (!Array.isArray(list)) return out
  for (const name of list) {
    if (typeof name === 'string' && name && out.indexOf(name) < 0) out.push(name)
  }
  return out
}

function writeFavorites(list) {
  try {
    window.localStorage.setItem(FAVORITES_KEY, JSON.stringify(cleanFavoriteNames(list)))
    return true
  } catch {
    return false
  }
}

/** Star or unstar ONE name, without touching the order of the rest. */
function toggleFavoriteName(list, name) {
  const next = cleanFavoriteNames(list)
  if (!name) return next
  const at = next.indexOf(name)
  if (at >= 0) next.splice(at, 1)
  else next.push(name)
  return next
}

/** Defaults to medium on anything unrecognised, including a storage failure:
 *  the gallery must always render. */
function readCardSize() {
  let stored = null
  try { stored = window.localStorage.getItem(CARD_SIZE_KEY) } catch (e) { return 'md' }
  return CARD_SIZES.indexOf(stored) >= 0 ? stored : 'md'
}

function writeCardSize(size) {
  if (CARD_SIZES.indexOf(size) < 0) return false
  try {
    window.localStorage.setItem(CARD_SIZE_KEY, size)
    return true
  } catch {
    return false
  }
}

/** Defaults to the scene grouping -- what shipped first -- on anything
 *  unrecognised, including a storage failure: the gallery must always render. */
function readGroupMode() {
  let stored = null
  try { stored = window.localStorage.getItem(GROUP_MODE_KEY) } catch (e) { return 'scene' }
  return GROUP_MODES.indexOf(stored) >= 0 ? stored : 'scene'
}

function writeGroupMode(mode) {
  if (GROUP_MODES.indexOf(mode) < 0) return false
  try {
    window.localStorage.setItem(GROUP_MODE_KEY, mode)
    return true
  } catch {
    return false
  }
}

function desktopModeFor(profile, renderedMode) {
  return renderedMode === 'light' || renderedMode === 'dark'
    ? renderedMode
    : readAppearance(profile).mode
}

function sceneForThemeName(themeName) {
  return SKINS.find(item =>
    item.name === themeName || item.lightName === themeName || item.darkName === themeName ||
    item.gatewayLightName === themeName || item.gatewayDarkName === themeName
  )
}

function sceneNameFor(themeName) {
  const scene = sceneForThemeName(themeName)
  return scene ? scene.name : themeName
}

/** Grid target width in CSS px, deliberately FIXED rather than derived from a
 *  column count. The previous layout divided the viewport into a column count
 *  capped at four, so on a wide window the squares grew instead of the gallery
 *  showing more of them - four ~330px squares on a 1400px window, which is what
 *  "the squares are very big" was.
 *
 *  104px was about a third of what that produced, but on a wide pane it read as
 *  "rather small" (Captain, 2.1.1), so the base is 132 now. A card still fits its
 *  swatch, a truncated name and the preview pill, with room to breathe. The size
 *  toggle scales it from here: sm 0.77x, md 1x, lg 1.35x. */
const CARD_MIN = 132

/** A rectangle is wider than it is tall, so it needs a wider slot to keep a
 *  usable height. A circle needs a square slot, exactly like a square card.
 *  Size multiplies the base: sm = 0.77x, md = 1x, lg = 1.35x. */
function cardMinFor(shape, size) {
  const base = shape === 'rectangle' ? Math.round(CARD_MIN * 1.6) : CARD_MIN
  const multiplier = size === 'sm' ? 0.77 : (size === 'lg' ? 1.35 : 1)
  return Math.round(base * multiplier)
}

/** The card's aspect ratio. The shape the user picked carries the look, not the
 *  width the grid happened to hand it. */
function cardAspect(shape) {
  return shape === 'rectangle' ? '16 / 10' : '1'
}

/** Corner and padding treatment per shape. A circle needs looser padding: its
 *  inscribed area is narrower than its bounding box, so text set to the edges of
 *  the box would fall outside the circle. */
function cardShapeClasses(shape) {
  if (shape === 'circle') return 'rounded-full'
  return 'rounded-lg'
}

/** Inner padding for the card's own fill, per shape. A circle needs looser
 *  padding: its inscribed area is narrower than its bounding box. Kept apart from
 *  the frame's radius, because the action row must not inherit it. */
function cardShapePadding(shape) {
  return shape === 'circle' ? 'p-2.5' : 'p-1.5'
}

function buildThemeGroups(scenes) {
  return [
    { id: 'dynamic', title: 'Skins', scenes: scenes.filter(scene => scene.modeSupport === 'dynamic') },
    { id: 'dark', title: 'Dark only', scenes: scenes.filter(scene => scene.modeSupport === 'dark') },
    { id: 'light', title: 'Light only', scenes: scenes.filter(scene => scene.modeSupport === 'light') }
  ]
}

/** Six-digit hex ("#rrggbb") from #RGB / #RRGGBB / #RRGGBBAA, or null.
 *  Not folded into hexToRgb, which requires exactly six digits: 19.8% of the
 *  real palettes in the wild carry an alpha byte, and a category must not
 *  depend on opacity. */
function normaliseHex(hex) {
  const raw = String(hex || '').trim().replace(/^#/, '')
  if (!/^[0-9a-f]+$/i.test(raw)) return null
  if (raw.length === 3 || raw.length === 4) {
    return '#' + raw.slice(0, 3).split('').map(ch => ch + ch).join('')
  }
  return raw.length >= 6 ? '#' + raw.slice(0, 6) : null
}

/** OKLCH of a colour: perceptual lightness L (0-1), chroma C (0 to roughly 0.37
 *  for the sRGB gamut) and hue h (0-360). Null when the input is not a colour.
 *
 *  Oklab, not HSL and not RGB max-minus-min. Both simpler measures fail the one
 *  job this needs to do:
 *   - HSL calls a barely-tinted near-white (s=1.0) "fully saturated", so every
 *     light shell reads as loud.
 *   - RGB max-minus-min is not perceptual: a deep navy and a pale grey-blue can
 *     share a chroma while looking nothing alike, and dark colours saturate it.
 *  Oklab (Ottosson, 2020) separates lightness from colourfulness the way the eye
 *  does, which is exactly the axis "pastel" is defined on: high L, low C. */
function oklch(hex) {
  const rgb = hexToRgb(normaliseHex(hex) || '')
  if (!rgb) return null
  const [r, g, b] = rgb.map(v => {
    const s = v / 255
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  })
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  const L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s
  const A = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
  const c = Math.sqrt(A * A + B * B)
  let h = Math.atan2(B, A) * 180 / Math.PI
  if (h < 0) h += 360
  return { l: L, c, h }
}

/** Scene NAMES that describe a retro machine or terminal rather than a colour.
 *  The name is the one signal a measured classifier cannot derive from the
 *  accent, so this list is explicit and closed: a scene is Terminal only if it
 *  is named here, and these are every name the rule claims. Eleven of the twelve
 *  categories are pure OKLCH rules; this is the single exception. */
const TERMINAL_SCENE_NAMES = new Set([
  'retro-terminal', 'retro-amber', 'retro-blue', 'amber-terminal',
  'green-screen', 'commodore-64', 'dark-lcars'
])

/**
 * The visible catalogue. Core is the default shelf: a fresh install shows the
 * thirty core skins, and enabling a pack adds that pack. When no skin carries a
 * pack the filter stays out of the way and every card shows.
 */
function filterByPacks(skins, enabledPacks) {
  const packsAvailable = skins.some(scene => scene && scene.pack)
  if (!packsAvailable) return skins
  const allowed = new Set(['core', ...(Array.isArray(enabledPacks) ? enabledPacks : [])])
  return skins.filter(scene => allowed.has(scene.pack || 'core'))
}

/** What the gallery says when nothing can be drawn.
 *
 *  Extracted so the branch is testable: the previous guard read a group count
 *  that the group builders never return as zero, so the pack-aware message was
 *  dead code and the plain one had been lost. This takes the two numbers that
 *  actually decide it. */
function emptyStateFor(visibleCount, hiddenByPacks) {
  if (visibleCount > 0) return null
  if (hiddenByPacks > 0) {
    return {
      title: 'No skins found',
      description: 'Nothing in the packs you have on matches. Turn a pack on above, or change the search.'
    }
  }
  return { title: 'No skins found', description: 'Try a different search.' }
}

const PACKS_KEY = 'chroma-packs-v1'
const PACK_TITLES = {
  earth: 'Earth', cyberpunk: 'Cyberpunk', zen: 'Zen',
  retro: 'Retro', noir: 'Noir', studio: 'Studio', core: 'Core'
}

/** The packs the user turned on. Never throws: a corrupt store means none. */
function readEnabledPacks() {
  try {
    const raw = window.localStorage.getItem(PACKS_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    if (Array.isArray(parsed)) return parsed.filter(p => typeof p === 'string')
    if (parsed && Array.isArray(parsed.enabled)) return parsed.enabled.filter(p => typeof p === 'string')
    return []
  } catch { return [] }
}

/** Persist the choice. A full or blocked store must not break the click. */
function writeEnabledPacks(list) {
  try {
    window.localStorage.setItem(PACKS_KEY, JSON.stringify(Array.isArray(list) ? list : []))
  } catch { /* storage is a convenience, never a precondition */ }
}

/** Toggle one pack and persist the result in the same call.
 *
 *  This is the shipped path: the chip handler passes it straight to setEnabledPacks.
 *  Keeping the write here means a test can call the real function and see the
 *  store change - a test that only called writeEnabledPacks could stay green
 *  while the pane never wrote at all. */
function togglePackChoice(prev, pack) {
  const current = Array.isArray(prev) ? prev : []
  const next = current.includes(pack) ? current.filter(p => p !== pack) : current.concat(pack)
  writeEnabledPacks(next)
  return next
}

/** One broad category per scene - the "by theme" lens.
 *
 *  The catalogue stores the measured family, so a shipped skin is filed by its
 *  own `category`. This rule is the floor for a palette that arrives without one
 *  (an import, or an older saved theme):
 *   1. A scene that can serve only one mode goes to Light or Dark.
 *   2. The accent's chroma is read first: below 0.04 there is no hue to file, so
 *      the skin is Neutral.
 *   3. Otherwise the accent's hue picks the family, using the same cut points the
 *      catalogue was measured with (scripts/taxonomy.json).
 *
 *  Deterministic, so the grid is stable between renders. Never throws on a
 *  partial palette: an unreadable accent falls back to Neutral, not `undefined`. */
function sceneCategory(scene) {
  if (scene.modeSupport === 'dark') return 'dark'
  if (scene.modeSupport === 'light') return 'light'
  // Write once, never derive again: the catalogue stores the measured family on
  // the skin, and the runtime reads it. The rule below is only the floor for a
  // scene that arrives without one - an import, or an older saved theme.
  if (scene.category && MEASURED_CATEGORY_IDS.has(scene.category)) return scene.category
  const colors = scene.lightColors || scene.darkColors || scene.colors || {}
  const accent = oklch(colors.ui_accent || colors.banner_accent || colors.banner_title)
  if (!accent) return 'neutral'
  if (accent.c < 0.04) return 'neutral'
  // The same cut points the catalogue was measured with (scripts/taxonomy.json).
  // This path only runs for a palette that arrived without a stored category.
  const h = ((accent.h % 360) + 360) % 360
  const FAMILIES = [
    [2.8, 'persimmon'], [45.2, 'apricot'], [60, 'amber'], [78, 'gold'],
    [92, 'lemon'], [118, 'fern'], [156, 'teal'], [232, 'cobalt'],
    [256, 'indigo'], [278, 'violet'], [322, 'rose'],
  ]
  if (h >= 2.8 && h < 322) {
    for (let i = 0; i < FAMILIES.length - 1; i += 1) {
      if (h >= FAMILIES[i][0] && h < FAMILIES[i + 1][0]) return FAMILIES[i][1]
    }
  }
  return 'rose'
}

/** The same scenes, grouped by category. Empty groups are dropped by the caller,
 *  so a category with nothing in it costs no vertical space.
 *
 *  E4 — the twelve built-ins keep their ids, titles and order; USER categories
 *  render as shelves AFTER them, so the familiar shelf never moves under the
 *  user's feet. Membership follows effectiveCategory(): a skin the user filed
 *  under a user category leaves its measured shelf and lands in that one. The
 *  measured classifier is still the floor — a skin with no assignment lands
 *  where sceneCategory() puts it. `userCategories` is optional so every existing
 *  caller and test keeps its two-argument meaning. */
function buildCategoryGroups(scenes, userCategories) {
  const list = Array.isArray(userCategories) ? userCategories : []
  const builtins = THEME_CATEGORIES.map(category => ({
    id: category.id,
    title: category.title,
    builtin: true,
    scenes: scenes.filter(scene => effectiveCategory(scene, list) === category.id)
  }))
  const users = list
    .filter(category => category && typeof category.id === 'string' && category.id)
    .map(category => ({
      id: category.id,
      title: typeof category.title === 'string' && category.title ? category.title : category.id,
      builtin: false,
      scenes: scenes.filter(scene => effectiveCategory(scene, list) === category.id)
    }))
  return builtins.concat(users)
}

/** One entry point for both lenses, so the caller never branches on the mode. */
/** Sort by theme pack: the six shelves a skin can belong to, core first. Every
 *  skin carries exactly one pack, so the shelves partition the catalogue and
 *  never overlap. An unknown pack still gets a shelf rather than vanishing. */
function buildPackGroups(scenes) {
  const order = ['core'].concat(Object.keys(PACK_TITLES))
  const seen = Array.from(new Set(scenes.map(scene => (scene && scene.pack) || 'core')))
  const ids = seen.sort((a, b) => {
    const ia = order.indexOf(a); const ib = order.indexOf(b)
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b)
  })
  return ids.map(id => ({
    id: id,
    title: id === 'core' ? 'Core' : (PACK_TITLES[id] || (id.charAt(0).toUpperCase() + id.slice(1))),
    scenes: scenes.filter(scene => ((scene && scene.pack) || 'core') === id)
  }))
}

function buildGroups(scenes, groupMode, userCategories) {
  if (groupMode === 'theme') return buildCategoryGroups(scenes, userCategories)
  if (groupMode === 'pack') return buildPackGroups(scenes)
  return buildThemeGroups(scenes)
}

// ---------------------------------------------------------------------------
// Active-skin tracking + live discovery of skins applied elsewhere.
// `skin.changed` events carry the full palette of the newly active skin, so a
// skin installed after this plugin was built shows up as soon as it is applied.
// ---------------------------------------------------------------------------

function useActiveSkin(onDelivery) {
  const profile = useValue(host.state.profile) || 'default'
  // The provider owns the applied name, so read it rather than watching the DOM
  // attribute it paints. A MutationObserver here duplicated state the hook
  // already publishes, and missed changes that did not touch the attribute.
  const themeApi = useTheme()
  const hostThemeName = (themeApi && themeApi.themeName) || ''
  const [active, setActive] = useState(() => sceneNameFor(hostThemeName || readAppearance(profile).theme))
  const [live, setLive] = useState([])

  useEffect(() => {
    setActive(sceneNameFor(hostThemeName || readAppearance(profile).theme))
  }, [profile, hostThemeName])

  useEffect(() => {
    let mounted = true
    const off = host.onEvent('skin.changed', event => {
      if (!mounted) return
      const skin = event && event.payload
      const name = skin && skin.name
      if (!name) return
      // Live-discover skins outside the embedded catalog (freshly installed).
      if (!sceneForThemeName(name)) {
        setLive(prev => {
          if (prev.some(s => s.name === name)) return prev
          return [...prev, normalizeLiveSkin(skin)]
        })
      }
    })

    // Agent delivery has a distinct wire type, so it gets its own listener and off().
    const offDelivery = typeof onDelivery === 'function'
      ? host.onEvent(DELIVERY_EVENT, event => {
        if (!mounted) return
        onDelivery(event && event.payload)
      })
      : () => {}

    return () => {
      mounted = false
      off()
      offDelivery()
    }
  }, [profile])

  return [active, setActive, live]
}

/** Title-case a slug for a card label: `dark-lcars-copy` -> `Dark Lcars Copy`. */
function titleCaseName(name) {
  return String(name || '').replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase())
}

/** The ONE shaper for a skin that arrives from outside the catalogue — a live
 *  `skin.changed` payload or a backend `/skins` row. Both must produce the same
 *  scene shape, or a card drawn from one store cannot be compared with a card
 *  drawn from the other and the two silently drift. */
function shapeScene({ name, label, lightColors, darkColors, description, category, source, typography }) {
  const light = (lightColors && typeof lightColors === 'object') ? lightColors : {}
  const dark = (darkColors && typeof darkColors === 'object') ? darkColors : null
  const lightKeys = Object.keys(light).length
  const darkKeys = dark ? Object.keys(dark).length : 0
  const modeSupport = (lightKeys && darkKeys) ? 'dynamic' : (darkKeys ? 'dark' : 'light')
  const g = (typeof OWNED_GATEWAY !== 'undefined' && OWNED_GATEWAY && OWNED_GATEWAY.get) ? OWNED_GATEWAY.get(name) : null
  const out = {
    name: name,
    label: label || titleCaseName(name),
    description: description || 'Newly installed skin',
    category: category || 'New',
    source: source,
    modeSupport: modeSupport,
    lightColors: light,
    darkColors: dark || undefined,
    lightName: g && g.light ? g.light : (lightKeys ? name : null),
    darkName: g && g.dark ? g.dark : (darkKeys ? name : null),
    colors: light,
    typography: (typography && typeof typography === 'object') ? typography : undefined
  }
  if (g) {
    if (g.light) out.gatewayLightName = g.light
    if (g.dark) out.gatewayDarkName = g.dark
  }
  return out
}

function normalizeLiveSkin(skin) {
  return shapeScene({
    name: skin && skin.name,
    label: skin && skin.label,
    lightColors: (skin && (skin.light_colors || skin.colors)) || {},
    darkColors: (skin && skin.dark_colors) || null,
    description: skin && skin.description,
    category: 'New',
    source: 'live'
  })
}

/** A backend `/skins` row becomes a scene the grid can draw.
 *
 *  The row is the backend's own truth and now carries both palettes, so a skin
 *  whose Desktop record did not survive a reinstall still gets a card — and with
 *  it the delete/rename/export actions the user needs. `source: 'backend'` keeps
 *  it out of Chroma's imported-theme store: it is not an import, and stamping it
 *  `'owned'` would resurrect a skin the user deleted. */
function backendSceneFromRow(row) {
  const scene = shapeScene({
    name: row && row.name,
    label: row && row.label,
    lightColors: (row && row.lightColors) || {},
    darkColors: (row && row.darkColors) || null,
    description: (row && row.description) || 'Skin owned by the gateway backend',
    category: (row && row.category) || 'New',
    source: 'backend',
    typography: row && row.typography
  })
  // Carried so the delete confirm can say WHY it is asking twice: the backend has
  // no record of this file, so it needs an explicit force to trash it.
  if (row && row.unindexed) scene.unindexed = true
  return scene
}

function gatewaySkinNameFor(scene, mode) {
  const g = (typeof globalThis !== 'undefined' && globalThis.OWNED_GATEWAY && globalThis.OWNED_GATEWAY.get)
    ? globalThis.OWNED_GATEWAY.get(scene && scene.name)
    : ((typeof OWNED_GATEWAY !== 'undefined' && OWNED_GATEWAY && OWNED_GATEWAY.get) ? OWNED_GATEWAY.get(scene && scene.name) : null)
  if (g) {
    const v = mode === 'dark' ? g.dark : g.light
    if (v) return v
  }
  if (mode === 'dark') {
    return scene.gatewayDarkName || scene.darkName || scene.name
  }
  return scene.gatewayLightName || scene.lightName || scene.name
}
globalThis.OWNED_GATEWAY = OWNED_GATEWAY
globalThis.gatewaySkinNameFor = gatewaySkinNameFor

function persistLatestAppearance(profile) {
  const latest = latestAppearanceByProfile.get(profile)
  return latest ? persistAppearance(latest.scene.name, latest.mode, profile) : true
}

function snapshotPersistedAppearances() {
  const themes = readAppearanceMap()
  const profiles = new Set(['default', ...Object.keys(themes)])
  const snapshot = new Map()
  for (const profile of profiles) {
    const appearance = readAppearance(profile)
    const scene = sceneForThemeName(appearance.theme)
    if (scene) snapshot.set(profile, { scene, mode: appearance.mode })
  }
  return snapshot
}

/**
 * Put the user's scene back after the gateway repainted a concrete variant.
 *
 * A refused correction used to be silent: the surface kept the transport skin
 * and the user heard nothing. It is reported now -- but only for the profile the
 * user is looking at, so a superseded correction on a background profile stays
 * quiet.
 */
function restoreScene(profile, name, mode, generation) {
  const result = handThemeToProvider(name, mode)
  if (result.ok) return true
  const activeProfile = host.state.profile.get() || 'default'
  const latest = latestAppearanceByProfile.get(profile)
  const stillLatest = !latest || latest.generation <= generation
  if (profile === activeProfile && stillLatest) {
    host.notify(handOffFailureNotice(knownSceneByName(name) || { name }, result.reason))
  }
  return false
}

function syncSceneToGateway(scene, mode, profile, generation) {
  const skinName = gatewaySkinNameFor(scene, mode)
  const perform = async () => {
    if ((host.state.profile.get() || 'default') !== profile) return false
    // Scoped to this profile: do NOT broadcast. setTheme has already persisted
    // the pick into this profile, and config.set would write the one global
    // display.skin, pulling the CLI and every other machine along with it.
    if (readApplyScope(profile) === APPLY_SCOPE_LOCAL) return false
    // Capture every persisted profile before config.set can broadcast and let
    // Desktop overwrite the newly active profile with this request's alias.
    const recoveryAppearances = snapshotPersistedAppearances()
    try {
      await host.request('config.set', { key: 'skin', value: skinName })
      // The broadcast applies the concrete gateway variant in Desktop before
      // this RPC resolves. ThemeProvider may apply that concrete skin through
      // its stale internal mode (the SDK has no setMode), so restore the latest
      // combined scene both visibly and durably. A stale acknowledgement must
      // never overwrite or repaint over a newer rapid selection.
      const latest = latestAppearanceByProfile.get(profile)
      const activeProfile = host.state.profile.get() || 'default'
      if (latest && activeProfile === profile) {
        restoreScene(profile, latest.scene.name, latest.mode, generation)
      } else if (activeProfile !== profile) {
        // config.set broadcasts before resolving, so this old-profile request
        // may have just repainted the profile the user switched into. Restore
        // that profile from ITS OWN record. The 'default' entry is a last resort
        // for the surface only: writing it into the active profile would record a
        // choice that profile's user never made.
        const activeRecovery = latestAppearanceByProfile.get(activeProfile) ||
          recoveryAppearances.get(activeProfile) ||
          recoveryAppearances.get('default')
        if (activeRecovery) {
          restoreScene(activeProfile, activeRecovery.scene.name, activeRecovery.mode, generation)
        }
      }
      const durable = persistLatestAppearance(profile)
      if (!durable && latestAppearanceByProfile.get(profile)?.generation === generation) {
        host.notify({
          kind: 'warning',
          message: `${scene.label || scene.name} synchronized, but its appearance record could not be saved for restart`
        })
      }
      return true
    } catch {
      const latest = latestAppearanceByProfile.get(profile)
      const isLatest = latest?.generation === generation
      const isActiveProfile = (host.state.profile.get() || 'default') === profile
      if (isLatest && isActiveProfile) {
        // An older queued request may already have broadcast and repainted the
        // root before this latest request failed. Reassert the user's latest
        // optimistic selection in the live Desktop as well as in persistence.
        restoreScene(profile, latest.scene.name, latest.mode, generation)
      }
      persistLatestAppearance(profile)
      // Only warn when a gateway exists to have failed. Under the default
      // `everywhere` scope a gateway-less Desktop throws on EVERY apply, and the
      // user was told "the gateway could not apply" about a gateway that was
      // never there. The SDK exposes the socket state: warn on `open`, stay
      // silent when it is closed/idle. An unknown state keeps the old, loud
      // behaviour — a real failure must never be swallowed.
      if (isLatest && isActiveProfile && gatewayIsLive()) {
        host.notify({
          kind: 'warning',
          message: `${scene.label || scene.name} is active here, but the connected gateway could not apply "${skinName}"`
        })
      }
      return false
    }
  }
  const queued = gatewaySyncQueue.then(perform, perform)
  gatewaySyncQueue = queued.then(() => undefined, () => undefined)
  return queued
}

function applyScene(scene, mode, setActive, api) {
  const profile = host.state.profile.get() || 'default'
  // The provider is the only painter. A refused hand-off is reported, never
  // covered by a second paint of our own: a card that looks applied while the
  // surface stays put is the failure mode this replaces.
  const handOff = handThemeToProvider(scene.name, mode, api)
  if (!handOff.ok) {
    host.notify(handOffFailureNotice(scene, handOff.reason))
    return Promise.resolve(false)
  }

  // Recorded only now: a refused switch must not leave a generation behind for
  // an older in-flight recovery to restore.
  const generation = ++applyGeneration
  latestAppearanceByProfile.set(profile, { generation, scene, mode })

  const appearanceSaved = persistAppearance(scene.name, mode, profile)
  haptic('tap')
  setActive(scene.name)
  if (!appearanceSaved) {
    host.notify({
      kind: 'warning',
      message: `${scene.label || scene.name} applied for this session but could not be saved for restart`
    })
  }
  return syncSceneToGateway(scene, mode, profile, generation)
}

// ---------------------------------------------------------------------------
// Picker UI (shared by the pane and the full page)
// ---------------------------------------------------------------------------

/**
 * Does this skin reach the CLI?
 *
 * A scene is gateway-wide when the build also emitted a transport skin for it
 * (gatewayLightName / gatewayDarkName). Those are exactly the scenes the picker
 * pushes through `config.set`, so the TUI and every connected Desktop follow the
 * change. A scene without them repaints this Desktop only.
 *
 * This is the distinction the whole plugin rests on, and until now nothing in
 * the UI said which was which.
 */
function isGatewayCapable(scene) {
  return !!(scene && (scene.gatewayLightName || scene.gatewayDarkName))
}

// ---------------------------------------------------------------------------
// Keyboard focus helpers (C9). DOM-only, and every call is guarded: the render
// harness loads the build with no `document` and no layout, so an absent DOM
// must be a no-op rather than a throw. `focusableIn` is the single list the Tab
// trap, the roving toolbars and the "focus the first control" step all read, so
// they cannot disagree about what is reachable.
// ---------------------------------------------------------------------------
const FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

function focusableIn(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return []
  try {
    return Array.prototype.slice.call(root.querySelectorAll(FOCUSABLE_SELECTOR))
  } catch (e) {
    return []
  }
}

/** Focus the first focusable descendant, or the root itself if there is none. */
function focusFirstIn(root) {
  const list = focusableIn(root)
  const target = list.length ? list[0] : (root && typeof root.focus === 'function' ? root : null)
  if (target && typeof target.focus === 'function') target.focus()
  return target
}

/** Move within a toolbar's own members, wrapping at both ends. */
function focusRelative(root, current, step) {
  const list = focusableIn(root)
  if (!list.length) return
  let index = list.indexOf(current)
  index = index < 0 ? 0 : (index + step + list.length) % list.length
  const target = list[index]
  if (target && typeof target.focus === 'function') target.focus()
}

/** The behaviour `aria-modal` promises, for an in-pane overlay: focus moves in
 *  on open, Tab stays inside, Escape closes from anywhere (document level — the
 *  overlay's own onKeyDown only fires once focus is already inside it), and
 *  focus returns to whatever opened the dialog. The single mount effect makes the
 *  restore idempotent: EditorModal remounts on Reset via `key`, so a stale
 *  restore must not fight the new one. */
function useModalA11y({ overlayRef, sheetRef, onClose }) {
  useEffect(() => {
    const doc = typeof document !== 'undefined' ? document : null
    const sheet = sheetRef && sheetRef.current
    const opener = doc && doc.activeElement && typeof doc.activeElement.focus === 'function'
      ? doc.activeElement
      : null
    // 1. Focus into the sheet. A dialog that opens with focus left behind is the
    //    exact failure aria-modal was lying about.
    focusFirstIn(sheet)
    const onKey = event => {
      // A control that owns Escape (the editor's "Save as new" field) calls
      // preventDefault+stopPropagation at the target. A bubble-phase listener
      // then never runs; if something still forwards it, defaultPrevented is
      // the second gate. A capture-phase listener closed the dialog BEFORE the
      // field could cancel only its own prompt, discarding the whole draft.
      if (!event || event.defaultPrevented) return
      if (event.key === 'Escape') {
        if (event.preventDefault) event.preventDefault()
        if (onClose) onClose()
        return
      }
      if (event.key !== 'Tab') return
      // 2. Trap Tab and Shift+Tab inside the sheet.
      const list = focusableIn(sheet)
      if (!list.length) return
      const first = list[0]
      const last = list[list.length - 1]
      const active = doc ? doc.activeElement : null
      const inside = sheet && typeof sheet.contains === 'function' && sheet.contains(active)
      if (event.shiftKey && (active === first || !inside)) {
        if (event.preventDefault) event.preventDefault()
        if (last.focus) last.focus()
      } else if (!event.shiftKey && (active === last || !inside)) {
        if (event.preventDefault) event.preventDefault()
        if (first.focus) first.focus()
      }
    }
    // BUBBLE phase: the fork input's own Escape handler runs first and marks
    // the event handled. Capture would close the whole dialog on the way down.
    if (doc && doc.addEventListener) doc.addEventListener('keydown', onKey)
    return () => {
      if (doc && doc.removeEventListener) doc.removeEventListener('keydown', onKey)
      // 3. Restore focus to the opener, if it is still in the document.
      if (opener && typeof opener.focus === 'function') {
        try { opener.focus() } catch (e) { }
      }
    }
  }, [])
}

function CliBadge({ scene, localScope }) {
  const gateway = isGatewayCapable(scene)
  // The badge must never claim what the current scope suppresses. With a local
  // scope a gateway-capable scene does NOT reach the CLI, so it says so rather
  // than showing a `CLI` it will not honour.
  const reachesCli = gateway && !localScope
  const title = !gateway
    ? 'Desktop only — the CLI cannot use this theme'
    : localScope
      ? 'Gateway skin, but scope is "This profile" — the CLI will NOT follow until you switch to Everywhere'
      : 'Gateway skin — the CLI and every connected Desktop follow this theme'
  return jsx('span', {
    title,
    className: cn(
      'shrink-0 rounded px-1 text-[0.5rem] uppercase leading-4 tracking-wide',
      reachesCli ? 'text-(--ui-accent)' : 'text-(--ui-text-tertiary)'
    ),
    // The 15% accent fill is an inline colour: `bg-(--ui-accent)/15` is an
    // arbitrary-value utility the host's compiled stylesheet never generated.
    style: reachesCli ? { backgroundColor: 'color-mix(in srgb, var(--ui-accent) 15%, transparent)' } : undefined,
    children: reachesCli ? 'CLI' : gateway ? 'cli off' : 'desktop'
  })
}

/** Reuses the existing badge classes; the dot fill is inline. */
function UnseenMark({ name }) {
  return jsxs('span', {
    className: 'shrink-0 rounded px-1 text-[0.5rem] uppercase leading-4 tracking-wide',
    style: { color: 'var(--ui-accent)' },
    title: 'New from your agent: ' + (name || '') + ' — not acknowledged yet',
    children: [
      jsx('span', {
        'aria-hidden': 'true',
        className: 'mr-0.5 inline-block h-1.5 w-1.5 rounded-full',
        style: { backgroundColor: 'var(--ui-accent)' }
      }),
      'unseen'
    ]
  })
}

/** How long a click-triggered preview holds before it reverts. */
const PREVIEW_MS = 10000

/** Seconds left on a preview, floored at zero and never negative. Pure, so the
 *  countdown can be asserted without a clock. */
function previewSecondsLeft(until, now) {
  if (!until) return 0
  return Math.max(0, Math.ceil((until - now) / 1000))
}

/** Display-only countdown. The picker owns the single revert timer; this only
 *  re-renders the pill it lives in, so a preview never re-renders the whole
 *  gallery. `previewTheme` repaints the entire app, which is why the previous
 *  hover-driven version made the page crawl. */
function PreviewCountdown({ until }) {
  const [, tick] = useState(0)
  useEffect(() => {
    const id = setInterval(() => tick(n => n + 1), 250)
    return () => clearInterval(id)
  }, [])
  return jsx('span', { children: previewSecondsLeft(until, Date.now()) + 's' })
}

// The anatomy of a theme, six roles in reading order: the shell, the raised
// surface, the signature, the reading colour, the secondary text, the structure.
// Six is what a card can carry and still be read at a glance; more turns into
// confetti. The status signals are deliberately NOT here - every theme ships a
// green, an amber and a red, so they say nothing about the palette.
const STRIP_BANDS = [
  ['background'],
  ['status_bar_bg', 'completion_menu_bg'],
  ['ui_accent', 'banner_accent', 'banner_title'],
  ['ui_text', 'banner_text', 'status_bar_text'],
  ['banner_dim'],
  ['ui_border', 'banner_border', 'session_border']
]

// Exactly six colours, always, and a missing role is MIXED from the shell rather
// than repeated. The first version fell back to the accent, which painted four
// identical cream swatches down the dark row of `nous` - a preview of a theme
// nobody will ever see. Mixing background toward text is what the desktop theme
// engine itself does to fill the roles a skin omits (see SKIN_RAMP), so the
// swatch shows the anatomy the theme will actually have.
function paletteStrip(colors) {
  const first = (aliases) => {
    for (const key of aliases) {
      if (colors[key]) return colors[key]
    }
    return null
  }
  const band = (index, fallback) => first(STRIP_BANDS[index]) || fallback
  const background = band(0, '#888888')
  const shell = oklch(background)
  const text = band(3, shell && shell.l < 0.5 ? '#F2F2F2' : '#161616')
  const accent = band(2, text)
  return [
    background,
    // Surface, secondary text and structure are the roles a skin most often
    // omits; each is mixed from the shell at the weight the desktop ramp uses.
    band(1, mix(background, text, 0.06)),
    accent,
    text,
    band(4, mix(background, text, 0.45)),
    band(5, mix(background, text, 0.16))
  ]
}

// The card's hover title: what the theme is, and what it can do.
function cardTitle(scene, mode) {
  const support = scene.modeSupport === 'dynamic' ? mode + ' variant' : scene.modeSupport + ' only'
  return (scene.description || scene.name) + ' (' + support + ')'
}

// The colour block fills the card, and it is the only child of a circle: a
// rounded-full box does not clip its children, so anything else inside a circle
// would paint over the page background.
// The swatch matrix: a 2 x 6 grid, the light variant over the dark one, so a
// single card shows both halves of the pair it will actually apply. Orientation
// is FIXED - light above, dark below - so the eye learns the layout once and
// reads every card in the gallery the same way.
//
// Neither row is dimmed for the current mode. A preview exists to show the
// colours as they are, and the label already says which mode is live.
function ThemeCardPalette({ lightStrip, darkStrip, shape, label }) {
  const rows = [lightStrip, darkStrip]
  // On a card the strip IS the theme's preview, so it is an image named by the
  // skin (a concise text alternative, never a wall of hex). In the editor the
  // fields are the authority and the strip is decoration, so it is hidden. The
  // role is decided by whether a label was supplied, not by a second prop.
  const imgProps = label
    ? { role: 'img', 'aria-label': label }
    : { 'aria-hidden': 'true' }
  return jsx('div', {
    // `flex` IS REQUIRED: `flex-col` alone sets only flex-direction and leaves
    // the div a block, so its inline <span> children collapse to zero size and
    // the swatches paint nothing. The render harness cannot see layout — see
    // the flex-contract assertion in tests/theme-card.test.mjs.
    ...imgProps,
    className: cn(
      'flex flex-col min-h-0 w-full flex-1 overflow-hidden',
      shape === 'circle' ? 'rounded-full' : 'rounded-[4px]'
    ),
    // The 1px hairline is a ring the host never generated (`ring-black/15`), so
    // it is an inline box-shadow the build cannot drop.
    style: { boxShadow: '0 0 0 1px rgba(0, 0, 0, 0.15)' },
    children: rows.map((row, r) =>
      jsx('div', {
        key: r,
        // The hairline is the only chrome in the block: it separates light from
        // dark, so the pair reads as a pair and not as twelve loose swatches.
        className: cn('flex flex-row min-h-0 w-full flex-1', r === 1 && 'border-t'),
        // `border-black/25` has no rule in the host stylesheet; the colour is
        // inline, and only the top edge carries a width.
        style: r === 1 ? { borderColor: 'rgba(0, 0, 0, 0.25)' } : undefined,
        children: row.map((color, i) =>
          jsx('span', { key: i, className: 'min-w-0 flex-1', style: { backgroundColor: color } })
        )
      })
    )
  })
}

// The label row: the mode glyph, the skin's name, its CLI badge and, when the
// scene carries an override, the `edited` marker. Plus either the ACTIVE badge or
// the mode the skin supports. It sits INSIDE the card when the card has an edge
// to sit in, and BENEATH it when it does not (a circle).
function ThemeCardLabel({ scene, mode, active, localScope, showState, className, edited, unseen }) {
  const isActive = scene.name === active
  // Words, not glyphs. `⇄` / `☾` / `☀` are not in every font this pane may be
  // rendered with, and a missing glyph is an empty box on every card at once.
  // `Both` was noise: most of the catalogue is dynamic, so it repeated on every
  // card and pushed the name aside to say what the card already shows. Only a
  // single-mode skin carries a word now, because that is the exceptional case.
  const glyph = scene.modeSupport === 'dynamic' ? '' : (scene.modeSupport === 'dark' ? 'Dark' : 'Light')
  // `text-(--ui-warn)` is not in the host's compiled stylesheet, so the glyph
  // colour is inline: the one channel the build cannot drop.
  const modeStyle = { color: mode === 'dark' ? 'var(--ui-accent)' : 'var(--ui-warn)' }
  const support = scene.modeSupport === 'dynamic' ? mode : scene.modeSupport
  const bit = isActive
    ? jsx(Badge, { variant: 'outline', className: 'shrink-0 px-1 text-[0.5625rem] text-(--ui-accent)', children: 'ACTIVE' })
    : jsx('span', { className: 'shrink-0 text-[0.5625rem] uppercase tracking-wide text-(--ui-text-tertiary)', children: support })
  // The bits are built as a LIST rather than a fixed array with a hole in it: an
  // edited card must add one element, and a card without an override must digest
  // byte-for-byte as it did before the editor existed.
  const parts = [
    glyph ? jsx('span', { className: 'shrink-0 text-[0.6875rem] leading-none', style: modeStyle, children: glyph }) : null,
    jsx('span', { className: 'truncate text-[0.6875rem] font-medium', children: scene.label || scene.name.replace(/-/g, ' ') }),
    jsx(CliBadge, { scene, localScope })
  ]
  if (edited) {
    // Distinct from the future pack badge: this says what you are looking at is
    // not what shipped, which a user has to be able to see (§17.3.1).
    parts.push(jsx('span', {
      className: 'shrink-0 rounded px-1 text-[0.5rem] uppercase leading-4 tracking-wide',
      // `text-(--ui-warn)` has no host rule; the warning colour is inline.
      style: { color: 'var(--ui-warn)' },
      title: 'Edited: this card paints your override, not the shipped palette',
      children: 'edited'
    }))
  }
  // The mark is additive; unmarked cards digest exactly as before.
  if (unseen) parts.push(jsx(UnseenMark, { name: scene.name }))
  const bits = jsxs('span', { className: 'flex min-w-0 items-center gap-1', children: parts })
  return jsxs('div', { className, children: showState ? [bits, bit] : bits })
}

// The preview pill sits visually INSIDE the square but is a DOM SIBLING of the
// card: the card is itself a button, and a button inside a button is invalid HTML.
// It reveals on hover (a CSS opacity change, not an app repaint) and on keyboard
// focus, so it is reachable without a pointer.
// Centred inside the card, not anchored to its bottom edge: a circle's bottom edge
// lies OUTSIDE the circle, so a bottom-anchored pill would poke out of the shape.
// Centring also keeps it clear of the label row.
const PREVIEW_PILL_CLASS = 'absolute inset-0 z-10 w-fit rounded-full border px-1.5 py-0.5 text-center text-[0.5rem] font-medium leading-tight backdrop-blur transition-opacity'
// Centring (`m-auto`), the intrinsic height (`h-fit`) and the width cap
// (`max-w-[calc(...)]`) are arbitrary values the host never generated; they are
// inline so the build cannot drop them.
const PREVIEW_PILL_STYLE = { margin: 'auto', height: 'fit-content', maxWidth: 'calc(100% - 0.5rem)' }
const PREVIEW_PILL_LIVE = 'border-(--ui-accent) bg-(--ui-bg-tertiary) text-(--ui-accent) opacity-100'
const PREVIEW_PILL_IDLE = 'border-white/30 bg-black/50 text-white opacity-0 group-hover:opacity-100 focus-visible:opacity-100'

function ThemeCardPreviewPill({ scene, previewing, previewUntil, onPreview, onStopPreview }) {
  // The countdown is a sighted affordance; the accessible NAME must not tick.
  // It is the skin and the action, so it survives every re-render of the timer.
  const pillName = scene.label || scene.name
  return jsx('button', {
    type: 'button',
    onClick: () => { if (previewing) onStopPreview(); else onPreview(scene) },
    // Entered from the card by ArrowDown; part of the card's action toolbar.
    tabIndex: -1,
    title: previewing ? 'Stop the preview and go back to your theme' : 'Preview this theme for 10 seconds, then revert',
    'aria-label': previewing ? 'Stop previewing ' + pillName : 'Preview ' + pillName + ' for 10 seconds',
    className: cn(PREVIEW_PILL_CLASS, previewing ? PREVIEW_PILL_LIVE : PREVIEW_PILL_IDLE),
    style: PREVIEW_PILL_STYLE,
    children: previewing
      ? jsx(PreviewCountdown, { until: previewUntil })
      : 'Preview 10s'
  })
}

// The editor's door. A DOM SIBLING of the card for the same reason the pill is
// (a button inside a button is invalid HTML), and it rides the card's own
// positioning context. Hidden until hover, but ALWAYS in the DOM and reachable
// without a pointer: `focus-visible:` for the keyboard and `pointer-coarse:` for
// touch — the standing rule this project applies to hover-only affordances.
//
// It is anchored to the bottom edge, centred, rather than a corner: the label row
// owns the top of a square card and the caption owns the top of a circle, while
// the centre of the card belongs to the preview pill.
// A card action must be legible over ANY skin, and it must be legible when the
// host's stylesheet does not contain our utility class. It shipped twice as an
// empty white box: `bg-black/45` was never generated, so the button fell back to
// the host's default paint (white) while the label stayed white. Inline styles
// are the one channel the host cannot fail to apply, so the pill carries its own.
// Legible over ANY skin, and never invisible when the host's stylesheet lacks one
// of our utilities: inline paint, no build step in the way. Semi-transparent so
// the swatch under it still reads, opaque on hover so it can be hit.
const CARD_ACTION_STYLE = {
  background: 'rgba(0, 0, 0, 0.55)',
  color: '#ffffff',
  border: '1px solid rgba(255, 255, 255, 0.32)',
  backdropFilter: 'blur(2px)',
  opacity: 0.9
}
const EDIT_GEAR_CLASS = 'rounded px-2 py-0.5 text-[0.6875rem] font-semibold leading-5 transition-all shadow-sm'

// A starred pill reads as ON: the paint inverts. Same channel as the gear's own
// paint (inline, so no host stylesheet can discard it) with the two colours
// swapped, which is the one difference that survives any skin behind it.
const CARD_ACTION_STYLE_ON = {
  background: 'rgba(255, 255, 255, 0.92)',
  color: '#111111',
  border: '1px solid rgba(255, 255, 255, 0.55)',
  boxShadow: '0 1px 2px rgba(0, 0, 0, 0.35)',
  opacity: 1
}
const FAVORITE_CLASS = 'rounded px-1.5 py-0.5 text-[0.8125rem] leading-5 transition-transform shadow-sm'

/** The star. A Unicode glyph, not an icon font: the codicon face and the inline
 *  SVG both reached the field as an empty control, and a text star cannot. */
function ThemeCardFavorite({ scene, favorited, onToggleFavorite }) {
  return jsx('button', {
    type: 'button',
    onClick: () => onToggleFavorite(scene),
    tabIndex: -1,
    title: favorited
      ? 'Remove this skin from your favourites'
      : 'Star this skin: it joins the favourites rail on the left',
    'aria-label': favorited
      ? 'Remove ' + (scene.label || scene.name) + ' from favourites'
      : 'Add ' + (scene.label || scene.name) + ' to favourites',
    'aria-pressed': favorited ? 'true' : 'false',
    className: FAVORITE_CLASS,
    style: favorited ? CARD_ACTION_STYLE_ON : CARD_ACTION_STYLE,
    children: favorited ? '\u2605' : '\u2606'
  })
}

function ThemeCardEditGear({ scene, onEdit }) {
  return jsx('button', {
    type: 'button',
    onClick: () => onEdit(scene),
    tabIndex: -1,
    title: 'Edit this skin: recolour it and save your own override',
    'aria-label': 'Edit ' + (scene.label || scene.name),
    className: EDIT_GEAR_CLASS,
    style: CARD_ACTION_STYLE,
    // A label, not an icon. The codicon face is not loaded by every Desktop and
    // this app's JSX runtime does not paint namespaced SVG, so an icon either
    // arrived as an empty square or did not arrive at all. A word always arrives.
    children: 'Edit'
  })
}

// E2's card affordance (§6, task 1): a SECOND action beside the gear, offered
// for ANY scene — built-in or owned. A built-in's duplicate is the escape hatch
// §3 requires: it forks the EFFECTIVE palette (override ?? authored) into a new
// OWNED skin, so a shipped theme's colours can be edited without touching the
// shipped file (§17.1). It sits at the bottom-RIGHT so it never collides with
// the centred gear, and it carries the same keyboard/touch reachability rule
// (`focus-visible:` + `pointer-coarse:`) the gear carries.
const EDIT_DUPLICATE_CLASS = 'rounded px-2 py-0.5 text-[0.6875rem] font-semibold leading-5 transition-all shadow-sm'

function ThemeCardDuplicate({ scene, onDuplicate }) {
  return jsx('button', {
    type: 'button',
    onClick: () => onDuplicate(scene),
    tabIndex: -1,
    title: 'Fork this skin into a new skin you own — the source file is untouched',
    'aria-label': 'Duplicate ' + (scene.label || scene.name),
    className: EDIT_DUPLICATE_CLASS,
    style: CARD_ACTION_STYLE,
    children: 'Fork'
  })
}

// The manage actions live OUTSIDE the card button, for the same reason the pill
// does. Only an owned skin has them, and only one mode shows at a time: renaming,
// confirming a delete, or the three actions themselves.
const MANAGE_ROW_CLASS = 'mt-1 flex items-center gap-1 text-[0.625rem]'
const MANAGE_BUTTON_CLASS = 'shrink-0 rounded border border-(--ui-stroke-secondary) px-1 py-0.5 focus-visible:outline focus-visible:outline-2'

function ThemeCardRename({ scene, draft, setDraft, managing, onRename, onCancel }) {
  const inputRef = useRef(null)
  // WS1b: the row that replaces the buttons must take focus, or focus falls to
  // <body>. A guard keeps the harness (no DOM) from throwing.
  useEffect(() => { focusFirstIn(inputRef.current) }, [])
  const name = scene.label || scene.name
  return [
    jsx('input', {
      key: 'name',
      ref: inputRef,
      type: 'text',
      value: draft,
      'aria-label': 'New name for ' + name,
      onChange: e => setDraft(e.target.value),
      onKeyDown: e => {
        if (e.key === 'Enter') { onRename(scene.name, draft); onCancel() }
        if (e.key === 'Escape') { onCancel() }
      },
      className: 'min-w-0 flex-1 rounded border border-(--ui-stroke-secondary) bg-(--ui-bg-secondary) px-1 py-0.5'
    }),
    jsx('button', {
      key: 'save',
      type: 'button',
      disabled: managing,
      'aria-label': 'Save rename of ' + name,
      onClick: () => { onRename(scene.name, draft); onCancel() },
      className: MANAGE_BUTTON_CLASS,
      children: managing ? 'Saving…' : 'Save'
    })
  ]
}

function ThemeCardDeleteConfirm({ scene, managing, onDelete, onCancel }) {
  const noRef = useRef(null)
  // WS1b: focus the SAFE default on open — No, never the destructive Yes.
  useEffect(() => { focusFirstIn(noRef.current) }, [])
  const name = scene.label || scene.name
  return [
    jsx('span', {
      key: 'q',
      className: 'text-(--ui-text-tertiary)',
      children: scene.unindexed
        ? 'Delete anyway? Chroma has no record of this skin. It goes to the trash.'
        : 'Delete? It goes to the trash.'
    }),
    jsx('button', {
      key: 'yes',
      type: 'button',
      disabled: managing,
      'aria-label': 'Delete ' + name,
      onClick: () => { onDelete(scene.name); onCancel() },
      className: 'shrink-0 rounded border border-(--ui-stroke-secondary) px-1 py-0.5',
      // The destructive colour is inline: `text-(--ui-error)` has no host rule.
      style: { color: 'var(--ui-error)' },
      children: managing ? 'Deleting…' : 'Yes'
    }),
    jsx('button', {
      key: 'no',
      ref: noRef,
      type: 'button',
      'aria-label': 'Keep ' + name,
      onClick: onCancel,
      className: MANAGE_BUTTON_CLASS,
      children: 'No'
    })
  ]
}

function ThemeCardManageButtons({ scene, onDelete, onRename, onExport, onStartRename, onStartConfirm, categories, currentCategory, onSetCategory, renameRef, deleteRef }) {
  const builtin = builtinCategoryIds()
  const userCats = Array.isArray(categories) ? categories : []
  const name = scene.label || scene.name
  return [
    jsx('select', {
      key: 'category',
      value: currentCategory || '',
      tabIndex: -1,
      onChange: e => onSetCategory(scene.name, e && e.target ? e.target.value : ''),
      title: 'File this skin under a category. Empty resets to its measured shelf.',
      'aria-label': 'Category for ' + name,
      className: 'min-w-0 flex-1 rounded border border-(--ui-stroke-secondary) bg-(--ui-bg-secondary) px-1 py-0.5 text-[0.625rem] text-(--ui-text-secondary)',
      children: [
        jsx('option', { key: 'measured', value: '', children: 'Measured shelf' }),
        builtin.map(id => jsx('option', { key: 'b-' + id, value: id, children: id })),
        userCats.map(cat => jsx('option', { key: 'u-' + cat.id, value: cat.id, children: cat.title || cat.id }))
      ]
    }),
    jsx('button', {
      key: 'export',
      type: 'button',
      tabIndex: -1,
      onClick: () => onExport(scene.name),
      title: 'Save this skin as hand-editable YAML you can edit and re-import',
      'aria-label': 'Export ' + name,
      className: MANAGE_BUTTON_CLASS,
      children: 'Export'
    }),
    jsx('button', {
      key: 'rename',
      ref: renameRef,
      type: 'button',
      tabIndex: -1,
      onClick: () => onStartRename(scene),
      'aria-label': 'Rename ' + name,
      className: MANAGE_BUTTON_CLASS,
      children: 'Rename'
    }),
    jsx('button', {
      key: 'delete',
      ref: deleteRef,
      type: 'button',
      tabIndex: -1,
      onClick: onStartConfirm,
      'aria-label': 'Delete ' + name,
      className: MANAGE_BUTTON_CLASS,
      children: 'Delete'
    })
  ]
}

/**
 * A card whose skin file exists without a provenance record (or a purely local
 * import) can only be deleted: rename/PUT/export/category all 404 at the
 * backend. Keep this predicate next to the actions so every affordance asks
 * the same question.
 */
function isUnindexedScene(scene) {
  return !!(scene && (scene.unindexed || (scene.row && scene.row.unindexed) || scene.themePickerSource === 'local'))
}

function ThemeCardActions({ scene, managing, onDelete, onRename, onExport, categories, onSetCategory, containerRef }) {
  const unindexed = isUnindexedScene(scene)
  const [renaming, setRenaming] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [draft, setDraft] = useState('')
  const renameButtonRef = useRef(null)
  const deleteButtonRef = useRef(null)
  const pendingFocus = useRef(null)
  const startRename = (target) => { setDraft(target.name); setRenaming(true) }
  const stopRenaming = () => { pendingFocus.current = 'rename'; setRenaming(false) }
  const stopConfirming = () => { pendingFocus.current = 'delete'; setConfirming(false) }
  // The manage buttons are UNMOUNTED while the rename/confirm row is shown, so
  // the restore cannot run synchronously at cancel time — it waits for the
  // re-render that remounts them. The ref is consumed once, so a subsequent
  // render does not steal focus.
  useEffect(() => {
    const target = pendingFocus.current
    if (!target) return
    pendingFocus.current = null
    focusFirstIn((target === 'rename' ? renameButtonRef : deleteButtonRef).current)
  }, [renaming, confirming])
  const currentCategory = effectiveCategory(scene, categories)
  const body = renaming
    ? jsx(ThemeCardRename, { scene, draft, setDraft, managing, onRename, onCancel: stopRenaming })
    : (confirming
      ? jsx(ThemeCardDeleteConfirm, { scene, managing, onDelete, onCancel: stopConfirming })
      : (unindexed
        ? jsx('button', {
            key: 'force-delete',
            type: 'button',
            disabled: managing,
            onClick: () => setConfirming(true),
            title: 'Chroma has no record of this skin. Only Delete with confirmation can remove it.',
            'aria-label': 'Delete ' + (scene.label || scene.name) + ' (unindexed)',
            className: MANAGE_BUTTON_CLASS,
            children: 'Delete'
          })
        : jsx(ThemeCardManageButtons, { scene, onDelete, onRename, onExport, onStartRename: startRename, onStartConfirm: () => setConfirming(true), categories, currentCategory, onSetCategory, renameRef: renameButtonRef, deleteRef: deleteButtonRef })))
  return jsxs('div', {
    ref: containerRef,
    role: 'toolbar',
    'aria-label': (scene.label || scene.name) + ' manage actions',
    className: MANAGE_ROW_CLASS,
    ...(unindexed ? { 'data-unindexed': 'true' } : {}),
    children: body
  })
}

// ---------------------------------------------------------------------------
// The editor (§6, §17): the colour input, the six role rows and the modal.
//
// The host UI kit has NO free-form colour input — only a fixed ColorSwatches
// grid — so the control is hand-rolled here: a styled swatch over a hidden
// native <input type="color">, plus a free-text hex field. No HSV picker in E1.
//
// The dialog is an IN-PANE OVERLAY, not the SDK's Radix Dialog. The SDK does
// export Dialog, but Dialog needs a mounted React tree and a portal of its own,
// and this pane renders inside the picker's tree; an overlay keeps the editor in
// that same tree, adds no import the plugin contract has to grow for, and stays
// visible to the DOM-contract tests — the same reason the preview pill and the
// strip are plain host elements.
// ---------------------------------------------------------------------------

/** The three advisory contrast targets the port uses (§6): body text 9:1,
 *  interface chrome 3:1, status signals 4.5:1. WCAG 2.2, as the host speaks it;
 *  APCA is deliberately not adopted in E1 (§18.3). */
const ADVICE_TARGETS = [
  { id: 'text', label: 'Text', target: 9, hint: 'body text on its shell' },
  { id: 'interface', label: 'Interface', target: 3, hint: 'chrome, borders and signature surfaces' },
  { id: 'signals', label: 'Signals', target: 4.5, hint: 'status colours: shipped per skin, not editable in E1' }
]

/** A role's advisory target, from its kind. Same table as the strip above, so a
 *  role cannot carry a target the legend does not show. */
function adviceTarget(role) {
  for (const item of ADVICE_TARGETS) {
    if (item.id === role.kind) return item.target
  }
  return ADVICE_TARGETS[0].target
}

/** The six editable roles, in the strip's reading order, each naming the SAME
 *  alias chain paletteStrip() reads (STRIP_BANDS) so a row and the preview can
 *  never disagree about which key a role is.
 *
 *  The chain's FIRST key must be the one the palette engine reads first
 *  (skinSeeds / skinPalette). Two roles shipped with the order reversed: they
 *  wrote `banner_text` and `status_bar_bg` while the engine reads `ui_text` and
 *  `background`, so the row, the strip and the save all moved and the applied
 *  theme did not. `tests/editor-role-application.test.mjs` now pins the seam.
 *
 *  `kind` picks the advisory target. `against` names the colour the read-out is
 *  measured against: every role is read against the shell, and the shell itself
 *  against its own text — its contrast with itself is 1:1 by definition and
 *  would say nothing. */
// The six headline roles are how a skin is usually thought about and they carry
// the advisory readouts. They are NOT the whole palette: a full skin holds 43
// named colours and a ported half holds 27. Every one of them is editable below,
// grouped, because "which colour am I editing" must never be answered with
// "the editor does not have that one".
const EDITOR_ROLES = [
  { id: 'shell', group: 'Core', label: 'Shell', hint: 'the base every other role is read against', keys: ['background'], kind: 'interface', against: 'text' , desktop: true },
  { id: 'surface', group: 'Core', label: 'Surface', hint: 'raised bars, menus, cards', keys: ['status_bar_bg', 'completion_menu_bg'], kind: 'interface', against: 'shell' , desktop: true },
  { id: 'signature', group: 'Core', label: 'Signature', hint: 'accent surfaces and highlights', keys: ['ui_accent', 'banner_accent', 'banner_title'], kind: 'interface', against: 'shell' , desktop: true },
  { id: 'text', group: 'Core', label: 'Text', hint: 'the reading colour', keys: ['ui_text', 'banner_text', 'status_bar_text'], kind: 'text', against: 'shell' , desktop: true },
  { id: 'dim', group: 'Core', label: 'Dim text', hint: 'secondary and muted labels', keys: ['banner_dim'], kind: 'text', against: 'shell' , desktop: true },
  { id: 'structure', group: 'Core', label: 'Structure', hint: 'borders and dividers', keys: ['ui_border', 'banner_border', 'session_border'], kind: 'interface', against: 'shell' , desktop: true },
  { id: 'completion_menu_current_bg', group: 'Menus', label: 'Menu selection', hint: 'the highlighted row in a menu', keys: ['completion_menu_current_bg'], kind: 'interface', against: 'shell' , desktop: false },
  { id: 'completion_menu_meta_bg', group: 'Menus', label: 'Menu meta', hint: 'the meta strip under a menu row', keys: ['completion_menu_meta_bg'], kind: 'interface', against: 'shell' , desktop: false },
  { id: 'completion_menu_meta_current_bg', group: 'Menus', label: 'Menu meta selection', hint: 'the meta strip on the highlighted row', keys: ['completion_menu_meta_current_bg'], kind: 'interface', against: 'shell' , desktop: false },
  { id: 'selection_bg', group: 'Menus', label: 'Text selection', hint: 'selected text in the transcript', keys: ['selection_bg'], kind: 'interface', against: 'shell' , desktop: false },
  { id: 'voice_status_bg', group: 'Menus', label: 'Voice bar', hint: 'the voice input bar surface', keys: ['voice_status_bg'], kind: 'interface', against: 'shell' , desktop: false },
  { id: 'ui_label', group: 'Text', label: 'Labels', hint: 'small interface labels', keys: ['ui_label'], kind: 'text', against: 'shell' , desktop: false },
  { id: 'status_bar_dim', group: 'Text', label: 'Status dim', hint: 'secondary status bar text', keys: ['status_bar_dim'], kind: 'text', against: 'shell' , desktop: false },
  { id: 'status_bar_strong', group: 'Text', label: 'Status strong', hint: 'emphasised status bar text', keys: ['status_bar_strong'], kind: 'text', against: 'shell' , desktop: false },
  { id: 'session_label', group: 'Text', label: 'Session label', hint: 'the session name in the header', keys: ['session_label'], kind: 'text', against: 'shell' , desktop: false },
  { id: 'prompt', group: 'Text', label: 'Prompt', hint: 'the input prompt mark', keys: ['prompt'], kind: 'text', against: 'shell' , desktop: false },
  { id: 'shell_dollar', group: 'Text', label: 'Shell mark', hint: 'the shell prompt glyph', keys: ['shell_dollar'], kind: 'text', against: 'shell' , desktop: false },
  { id: 'ui_ok', group: 'State', label: 'OK', hint: 'success', keys: ['ui_ok'], kind: 'interface', against: 'shell' , desktop: false },
  { id: 'ui_warn', group: 'State', label: 'Warning', hint: 'caution', keys: ['ui_warn'], kind: 'interface', against: 'shell' , desktop: false },
  { id: 'ui_error', group: 'State', label: 'Error', hint: 'failure', keys: ['ui_error'], kind: 'interface', against: 'shell' , desktop: true },
  { id: 'ui_thinking', group: 'State', label: 'Thinking', hint: 'the reasoning indicator', keys: ['ui_thinking'], kind: 'interface', against: 'shell' , desktop: false },
  { id: 'ui_tool', group: 'State', label: 'Tool', hint: 'the tool-call accent', keys: ['ui_tool'], kind: 'interface', against: 'shell' , desktop: false },
  { id: 'status_bar_good', group: 'State', label: 'Status good', hint: 'status bar, healthy', keys: ['status_bar_good'], kind: 'interface', against: 'shell' , desktop: false },
  { id: 'status_bar_warn', group: 'State', label: 'Status warn', hint: 'status bar, warning', keys: ['status_bar_warn'], kind: 'interface', against: 'shell' , desktop: false },
  { id: 'status_bar_bad', group: 'State', label: 'Status bad', hint: 'status bar, failure', keys: ['status_bar_bad'], kind: 'interface', against: 'shell' , desktop: false },
  { id: 'status_bar_critical', group: 'State', label: 'Status critical', hint: 'status bar, critical', keys: ['status_bar_critical'], kind: 'interface', against: 'shell' , desktop: false },
  { id: 'syntax_comment', group: 'Syntax', label: 'Comment', hint: 'code comments', keys: ['syntax_comment'], kind: 'text', against: 'shell' , desktop: false },
  { id: 'syntax_keyword', group: 'Syntax', label: 'Keyword', hint: 'language keywords', keys: ['syntax_keyword'], kind: 'text', against: 'shell' , desktop: false },
  { id: 'syntax_number', group: 'Syntax', label: 'Number', hint: 'numeric literals', keys: ['syntax_number'], kind: 'text', against: 'shell' , desktop: false },
  { id: 'syntax_string', group: 'Syntax', label: 'String', hint: 'string literals', keys: ['syntax_string'], kind: 'text', against: 'shell' , desktop: false },
  { id: 'diff_added', group: 'Diffs', label: 'Added line', hint: 'an added line', keys: ['diff_added'], kind: 'interface', against: 'shell' , desktop: false },
  { id: 'diff_added_word', group: 'Diffs', label: 'Added word', hint: 'the changed word in an added line', keys: ['diff_added_word'], kind: 'interface', against: 'shell' , desktop: false },
  { id: 'diff_removed', group: 'Diffs', label: 'Removed line', hint: 'a removed line', keys: ['diff_removed'], kind: 'interface', against: 'shell' , desktop: false },
  { id: 'diff_removed_word', group: 'Diffs', label: 'Removed word', hint: 'the changed word in a removed line', keys: ['diff_removed_word'], kind: 'interface', against: 'shell' , desktop: false },
  { id: 'response_border', group: 'Framing', label: 'Response frame', hint: 'the border around a response', keys: ['response_border'], kind: 'interface', against: 'shell' , desktop: false },
  { id: 'input_rule', group: 'Framing', label: 'Input rule', hint: 'the rule above the composer', keys: ['input_rule'], kind: 'interface', against: 'shell' , desktop: false },
]

/** The first present value among `keys`, else ''. A row shows what the palette
 *  actually holds, so a role a thin skin omits is an empty field with a `—`
 *  read-out rather than an invented colour. */
function firstColorIn(colors, keys) {
  for (const key of keys) {
    const value = colors ? colors[key] : null
    if (typeof value === 'string' && value) return value
  }
  return ''
}

/** One mode's authored palette: a scene carries lightColors/darkColors, and a
 *  single-mode scene carries `colors` instead. Same chain the card uses. */
function sceneModePalette(scene, modeKey) {
  if (!scene) return {}
  if (modeKey === 'dark') return scene.darkColors || scene.colors || {}
  return scene.lightColors || scene.colors || {}
}

/** EFFECTIVE palette = override ?? authored (§17.1), per mode, merged role by
 *  role onto a COPY. The authored scene object is never mutated, and the
 *  classifier is never handed the result — see groupCards(). */
function applyOverride(scene, overrides) {
  const record = scene && overrides ? overrides[scene.name] : null
  if (!record || typeof record !== 'object') return scene
  const next = safeMerge(scene)
  const light = record.light && typeof record.light === 'object' ? record.light : null
  const dark = record.dark && typeof record.dark === 'object' ? record.dark : null
  if (light) {
    next.lightColors = safeMerge(scene.lightColors || scene.colors || {}, light)
    next.colors = next.lightColors
  }
  if (dark) {
    next.darkColors = safeMerge(scene.darkColors || scene.colors || {}, dark)
    if (!light) next.colors = next.darkColors
  }
  // E5 — typography rides the same override record. A font-only override is
  // valid: the record may carry `typography` with no `light`/`dark` keys.
  const typo = record.typography && typeof record.typography === 'object' ? record.typography : null
  if (typo) {
    next.typography = safeMerge(next.typography || {}, typo)
  }
  return next
}

/** The gallery's groups: CLASSIFY the authored catalogue, RENDER the effective
 *  palette (§17.3.2 — the shelf does not move). buildGroups() measures category
 *  from the scene it is handed, so a resolved list would re-file a card the
 *  moment its accent changed. Grouping runs on the authored list; the override
 *  is layered on afterwards, per card. */
function groupCards(scenes, overrides, groupMode, userCategories) {
  return buildGroups(scenes, groupMode, userCategories).map(group => safeMerge(group, {
    scenes: group.scenes.map(scene => applyOverride(scene, overrides))
  }))
}

/** A draft: one value per role, from the palette's own chain, '' when absent. */
function draftFromPalette(palette) {
  const draft = {}
  for (const role of EDITOR_ROLES) draft[role.id] = firstColorIn(palette, role.keys)
  return draft
}

function draftForScene(scene, modeKey) {
  return draftFromPalette(sceneModePalette(scene, modeKey))
}

/** Two drafts for the SAME mode are equal when every role normalises to the
 *  same colour, so a three-digit entry and its six-digit twin are not a change,
 *  and '' and a missing role are the same absence.
 *
 *  One mode at a time, deliberately: the modal keeps a light draft and a dark
 *  draft as separate state, and a comparator that took the whole nested shape
 *  would answer "equal" for two flat drafts that disagree (nothing to look up,
 *  nothing to find). */
/** Save is offered always, enabled only when the draft differs from what is
 *  stored. Saving an untouched palette pins the shipped colours as an override,
 *  so a later catalogue fix would never reach that skin. */
function saveDisabled(dirty, busy) {
  return Boolean(busy) || !dirty
}

function modeDraftEqual(a, b) {
  for (const role of EDITOR_ROLES) {
    const av = a ? a[role.id] : ''
    const bv = b ? b[role.id] : ''
    if (normaliseHex(av) !== normaliseHex(bv)) return false
  }
  return true
}

/** A draft painted as a palette: the effective palette with every role's PRIMARY
 *  key replaced. Never a later alias — a palette that carries only
 *  `banner_accent` would otherwise keep painting the authored `ui_accent` the
 *  strip reads first, and the preview would ignore the edit. */
function draftPalette(scene, modeKey, draftRoles) {
  const colors = safeMerge(sceneModePalette(scene, modeKey))
  for (const role of EDITOR_ROLES) {
    const hex = normaliseHex(draftRoles ? draftRoles[role.id] : '')
    if (hex) colors[role.keys[0]] = hex
  }
  return colors
}

/** The body of a PUT /overrides/{scene} (and the same skin-keyed palette for
 *  PUT /skins/{name}): primary skin key per role, per mode. Empty roles are
 *  omitted rather than sent as '' — an override records what the user set, not
 *  what they cleared.
 *
 *  The mode list comes from /schema when the editor has it (§19.2 item 1), so
 *  the pane writes the modes the backend actually speaks; the two are the same
 *  pair today, and reading it is what stops them drifting apart silently. */
function overridePayload(draft, modes) {
  const out = { light: {}, dark: {} }
  const keys = Array.isArray(modes) && modes.length ? modes : ['light', 'dark']
  for (const modeKey of keys) {
    for (const role of EDITOR_ROLES) {
      const hex = normaliseHex(draft && draft[modeKey] ? draft[modeKey][role.id] : '')
      if (hex) out[modeKey][role.keys[0]] = hex
    }
  }
  // E5 — typography keys ride the same payload. Only the keys the user set
  // are included; a font-only override carries no light/dark.
  if (draft && draft.typography && typeof draft.typography === 'object') {
    const t = draft.typography
    if (typeof t.fontSans === 'string' && t.fontSans) {
      if (!out.typography) out.typography = {}
      out.typography.fontSans = t.fontSans
    }
    if (typeof t.fontMono === 'string' && t.fontMono) {
      if (!out.typography) out.typography = {}
      out.typography.fontMono = t.fontMono
    }
  }
  return out
}

/** WCAG 2.2 contrast as a read-out: the plugin's OWN contrastRatio (§16.4 — the
 *  two are algebraically identical, so a second implementation is a second thing
 *  to drift), with exactly one host convention adopted: NULL for a colour that
 *  will not parse. relativeLuminance() answers 0 for unreadable input, which
 *  would print a confident, meaningless ratio; the read-out must render `—`. */
function contrastReadout(a, b) {
  const ha = normaliseHex(a)
  const hb = normaliseHex(b)
  if (!ha || !hb) return null
  return contrastRatio(ha, hb)
}

/** One colour control: a styled swatch, a hidden native <input type="color"> and
 *  a free-text hex field. The swatch is the label FOR the native input, so a
 *  click or a tap opens the platform picker; the text field is the keyboard
 *  path, and a value normaliseHex cannot read is marked invalid and NOT
 *  committed, so a half-typed hex never reaches the palette or the save. */
function ColorField({ id, value, label, onChange }) {
  const [draft, setDraft] = useState(typeof value === 'string' ? value : '')
  const hex = normaliseHex(value)
  const rawDraft = draft.trim()
  const invalid = rawDraft.length > 0 && !normaliseHex(rawDraft)
  // normaliseHex accepts #rgba and #rrggbbaa but flattens alpha to opaque. Say
  // so beside the field: the loss is otherwise invisible at the only place the
  // user could notice it (R5 F10).
  const alphaDropped = /^#?(?:[0-9a-f]{4}|[0-9a-f]{8})$/i.test(rawDraft)
  const change = raw => {
    setDraft(raw)
    const next = normaliseHex(raw)
    if (next) onChange(next)
  }
  const commit = () => {
    const next = normaliseHex(draft)
    if (next) onChange(next)
  }
  const errorId = id ? id + '-hex-error' : undefined
  return jsxs('span', { className: 'flex min-w-0 flex-1 items-center gap-1', children: [
    jsxs('label', {
      // The host's own focus ring pair (accent-swatch.tsx). Both utilities exist
      // in the compiled stylesheet; a plain `focus-within:outline` would not.
      className: 'relative inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded focus-within:outline-2 focus-within:outline-ring',
      title: label,
      children: [
        jsx('input', {
          id: id ? id + '-color' : undefined,
          type: 'color',
          value: hex || '#000000',
          onChange: event => change(event && event.target ? event.target.value : ''),
          // Visually hidden but NOT display:none and not off-screen: it has to
          // stay focusable, since it is the keyboard path to the platform picker.
          className: 'absolute inset-0 h-full w-full cursor-pointer opacity-0',
          'aria-label': label
        }),
        jsx('span', {
          className: 'pointer-events-none h-5 w-5 rounded border border-(--ui-stroke-secondary)',
          // The error border colour is inline: `border-(--ui-error)` has no host rule.
          style: invalid
            ? { borderColor: 'var(--ui-error)', backgroundColor: hex }
            : (hex ? { backgroundColor: hex } : undefined)
        })
      ]
    }),
    jsx('input', {
      id: id ? id + '-hex' : undefined,
      type: 'text',
      value: draft,
      spellCheck: false,
      placeholder: '#rrggbb',
      'aria-label': label + ' hex',
      'aria-invalid': invalid ? 'true' : 'false',
      // aria-invalid says "invalid"; the described-by message says WHY.
      'aria-describedby': invalid ? errorId : undefined,
      title: invalid ? 'Not a hex colour — try #rrggbb' : label,
      onChange: event => change(event && event.target ? event.target.value : ''),
      onBlur: commit,
      onKeyDown: event => { if (event && event.key === 'Enter') commit() },
      className: 'min-w-0 w-full flex-1 rounded border border-(--ui-stroke-secondary) bg-(--ui-bg-secondary) px-1 py-0.5 font-mono text-[0.625rem]',
      // The error border colour is inline, not a utility the host must generate.
      style: invalid ? { borderColor: 'var(--ui-error)' } : undefined
    }),
    alphaDropped
      ? jsx('span', {
          className: 'text-[0.5625rem] text-(--ui-text-tertiary)',
          children: 'Alpha dropped — saved as ' + normaliseHex(rawDraft)
        })
      : null,
    errorId
      ? jsx('span', {
          id: errorId,
          role: 'alert',
          className: 'sr-only',
          children: invalid ? 'Not a hex colour — use #rrggbb' : ''
        })
      : null
  ]})
}

/** A role's read-out. ADVISORY, never blocking (§6, §18.3): a role below its
 *  target is marked, not refused — it is the user's skin. */
function ContrastChip({ ratio, target, label }) {
  const measured = typeof ratio === 'number' && isFinite(ratio)
  const text = measured ? ratio.toFixed(2) + ':1' : '—'
  const below = measured && ratio < target
  const title = measured
    ? label + ': ' + text + (below ? ' — below the ' + target + ':1 advisory target' : ' — meets the ' + target + ':1 advisory target')
    : label + ': not a colour that can be measured'
  return jsx('span', {
    title,
    // The chip's children stay exactly the ratio string (a pinned assertion);
    // the advisory sentence rides aria-label instead of a new child span.
    'aria-label': title,
    className: cn('shrink-0 rounded px-1 font-mono text-[0.5625rem] leading-4', below ? null : 'text-(--ui-text-tertiary)'),
    // Warning colour and its 15% fill are inline: neither utility is generated
    // by the host's compiled stylesheet.
    style: below ? {
      color: 'var(--ui-warn)',
      backgroundColor: 'color-mix(in srgb, var(--ui-warn) 15%, transparent)'
    } : undefined,
    children: text
  })
}

// `bg-black/50` is missing from the host's stylesheet too, so the scrim is inline.
const EDITOR_OVERLAY_CLASS = 'fixed inset-0 z-50 flex items-start justify-center p-4'
/** The opaque surface a dialog sits on, as a real colour.
 *
 *  Two attempts failed before this one. `bg-(--ui-bg-secondary)` resolved to
 *  nothing in the overlay's context, so the editor read straight through to the
 *  gallery; `var(--card, #1b1f27)` then resolved to its fallback, and the panel
 *  went black. A CSS variable is a promise about a scope we do not own. A colour
 *  computed from the skin being edited cannot fail, and it is the honest one:
 *  the editor wears the skin it is editing. */
function sheetSurface(scene, mode) {
  try {
    const theme = scene ? sceneToDesktopTheme(scene) : null
    const palette = theme ? (mode === 'dark' ? theme.darkColors : theme.colors) : null
    const colour = palette && (palette.card || palette.background)
    if (typeof colour === 'string' && /^#[0-9a-f]{6}$/i.test(colour)) return colour
  } catch (e) {
    // A malformed skin must not stop the editor opening.
  }
  return '#20232b'
}
// Wider than it is tall, on a 4px rhythm, so a 43-colour palette reads as a
// list and not as a scroll bar with a clipboard attached.
// The height cap and the width are NOT here: they are inline styles on the sheet.
// `max-h-[87vh]` and `w-[min(94vw,64rem)]` are arbitrary-value utilities, and the
// host's compiled stylesheet does not contain them — the host's own source never
// used those literals — so the cap silently did not apply and the dialog ran off the
// viewport, unscrollable. scripts/check-host-classes.py reports the class of defect.
const EDITOR_SHEET_CLASS = 'mt-4 flex max-w-none flex-col gap-3 rounded-xl border border-(--ui-stroke-secondary) p-4 shadow-2xl'
const EDITOR_PREVIEW_CLASS = 'flex w-full shrink-0 overflow-hidden rounded-lg'
const EDITOR_ROW_CLASS = 'flex items-center gap-2 rounded px-1 py-[3px] transition-colors'
const EDITOR_ACTION_CLASS = 'shrink-0 rounded border border-(--ui-stroke-secondary) px-2 py-0.5 text-[0.625rem] disabled:opacity-50'
const EDITOR_SAVE_CLASS = 'shrink-0 rounded border border-(--ui-accent) px-2 py-0.5 text-[0.625rem] font-medium text-(--ui-accent) disabled:opacity-50'
/** The save button's 15% accent fill, and the preview's fixed height and 1px
 *  hairline: arbitrary-value utilities (`bg-(--ui-accent)/15`, `h-16`,
 *  `ring-black/20`) the host's stylesheet never generated, so they are inline. */
const EDITOR_SAVE_STYLE = { backgroundColor: 'color-mix(in srgb, var(--ui-accent) 15%, transparent)' }
const EDITOR_PREVIEW_STYLE = { height: '4rem', boxShadow: '0 0 0 1px rgba(0, 0, 0, 0.2)' }
// The fork affordance of §18.3 (`Update "<name>"` / separator / `Save as new`) is
// OMITTED from E1, not rendered disabled: it needs POST /skins/duplicate, which
// is E2 and is not mounted, and a disabled control for a route that cannot
// arrive in this build is noise. The reason is carried by the sentence in the
// actions row instead.
const OWNED_SAVE_REASON = 'Rewrite your own skin file in place — this is not an override of a shipped palette'

/** One role across both modes: the label, then a light and a dark cell, each
 *  with the colour input and its own contrast read-out against that mode's
 *  shell. */
// A font is a CHOICE, not a sentence to type. These are the stacks the engine can
// name without shipping a font file; a skin that already carries something else
// keeps it, listed as its own option under its family name.
const FONT_CHOICES_SANS = [
  { label: 'Skin default', value: 'default' },
  { label: 'System UI', value: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif' },
  { label: 'Inter', value: 'Inter, system-ui, -apple-system, "Segoe UI", sans-serif' },
  { label: 'Segoe UI', value: '"Segoe UI", system-ui, Roboto, sans-serif' },
  { label: 'Helvetica Neue', value: '"Helvetica Neue", Helvetica, Arial, sans-serif' },
  { label: 'IBM Plex Sans', value: '"IBM Plex Sans", "Segoe UI", system-ui, sans-serif' },
  { label: 'Space Grotesk', value: '"Space Grotesk", "Segoe UI", system-ui, sans-serif' },
  { label: 'Georgia', value: 'Georgia, "Times New Roman", serif' },
  { label: 'Verdana', value: 'Verdana, Geneva, Tahoma, sans-serif' }
]

const FONT_CHOICES_MONO = [
  { label: 'Skin default', value: 'default' },
  { label: 'JetBrains Mono', value: '"JetBrains Mono", ui-monospace, Consolas, monospace' },
  { label: 'Cascadia Code', value: '"Cascadia Code", "Cascadia Mono", Consolas, monospace' },
  { label: 'Fira Code', value: '"Fira Code", Consolas, ui-monospace, monospace' },
  { label: 'IBM Plex Mono', value: '"IBM Plex Mono", Consolas, ui-monospace, monospace' },
  { label: 'Consolas', value: 'Consolas, "Courier New", ui-monospace, monospace' },
  { label: 'Courier New', value: '"Courier New", Courier, monospace' },
  { label: 'System mono', value: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' }
]

/** The option list for a stack that is already set but not on the short list. */
function fontChoicesWith(current, choices) {
  const empty = !current || current === 'default'
  if (empty || choices.some(choice => choice.value === current)) return choices
  const family = String(current).split(',')[0].replace(/["']/g, '').trim()
  return choices.concat([{ label: 'Custom: ' + family, value: current }])
}

function FontSelect({ label, hint, value, choices, onChange }) {
  const current = value || 'default'
  const options = fontChoicesWith(current, choices)
  return jsxs('div', { className: 'flex items-center gap-2', children: [
    jsx('span', {
      key: 'l',
      title: hint,
      className: 'w-16 shrink-0 text-[0.625rem] text-(--ui-text-secondary)',
      children: label
    }),
    jsx(Select, {
      key: 's',
      value: current,
      onValueChange: next => onChange(next === 'default' ? '' : next),
      children: [
        jsx(SelectTrigger, {
          key: 't',
          className: 'h-7 min-w-0 flex-1 text-[0.625rem]',
          'aria-label': label + ' font',
          children: jsx(SelectValue, {})
        }),
        jsx(SelectContent, {
          key: 'c',
          children: options.map(option => jsx(SelectItem, {
            key: option.value,
            value: option.value,
            children: option.label
          }))
        })
      ]
    }),
    jsx('span', {
      key: 'p',
      'aria-hidden': 'true',
      title: 'A sample in this font',
      className: 'w-8 shrink-0 text-center text-[0.6875rem] text-(--ui-text-tertiary)',
      style: { fontFamily: value || undefined },
      children: 'Aa'
    })
  ]})
}

/** One row per role, with a heading whenever the group changes. The heading is a
 *  row of its own so the list stays a flat scrollable column. */
function editorRoleNodes(draft, onChange, shells, texts) {
  const nodes = []
  let group = null
  for (const role of EDITOR_ROLES) {
    if (role.group !== group) {
      group = role.group
      nodes.push(jsxs('div', {
        key: 'group-' + group,
        className: 'mt-2 flex items-center gap-2 pt-1 first:mt-0',
        children: [
          jsx('span', { key: 't', className: 'text-[0.5625rem] font-semibold uppercase tracking-[0.08em] text-(--ui-text-tertiary)', children: group }),
          jsx('span', { key: 'r', className: 'h-px flex-1 bg-(--ui-stroke-secondary)' })
        ]
      }))
    }
    nodes.push(jsx(EditorRoleRow, {
      key: role.id,
      role,
      draft,
      onChange,
      shells,
      texts
    }))
  }
  return nodes
}

function EditorRoleRow({ role, draft, onChange, shells, texts }) {
  const cell = (modeKey) => {
    const value = draft[modeKey][role.id]
    const against = role.against === 'text' ? texts[modeKey] : shells[modeKey]
    return jsxs('div', {
      key: modeKey,
      className: 'flex min-w-0 flex-1 items-center gap-1',
      children: [
        jsx('span', {
          className: 'w-3 shrink-0 text-center text-[0.625rem] text-(--ui-text-tertiary)',
          'aria-hidden': 'true',
          children: modeKey === 'light' ? '☀' : '☾'
        }),
        jsx(ColorField, {
          id: 'chroma-edit-' + modeKey + '-' + role.id,
          label: role.label + ' in ' + modeKey + ' mode',
          value,
          onChange: next => onChange(modeKey, role.id, next)
        }),
        jsx(ContrastChip, {
          label: role.label + ' against ' + (role.against === 'text' ? 'its text' : 'the shell') + ' (' + modeKey + ')',
          target: adviceTarget(role),
          ratio: contrastReadout(value, against)
        })
      ]
    })
  }
  return jsxs('div', {
    className: EDITOR_ROW_CLASS,
    'data-role': role.id,
    children: [
      jsxs('div', { className: 'w-24 shrink-0 pt-0.5', children: [
        jsxs('div', { className: 'flex items-center gap-1', children: [
          jsx('div', { key: 'l', className: 'font-medium leading-4', children: role.label }),
          // Truth in the row: this window paints a subset of the palette, and a
          // colour this window does not read still reaches the CLI's skins.
          role.desktop === false
            ? jsx('span', {
                key: 'cli',
                title: 'The CLI paints with this colour. This window previews a subset of the palette, so an edit here is saved without repainting the editor.',
                className: 'rounded border border-(--ui-stroke-secondary) px-1 text-[0.5rem] leading-tight text-(--ui-text-tertiary)',
                children: 'CLI'
              })
            : null
        ]}),
        jsx('div', { className: 'text-[0.5625rem] leading-tight text-(--ui-text-tertiary)', children: role.hint })
      ]}),
      cell('light'),
      cell('dark')
    ]
  })
}

/** The editor. Its five zones, in order: header, the 2 x 6 preview matrix, the
 *  six role rows, the advisory strip, the actions.
 *
 *  The draft is local state and the BASELINE is derived from the overrides it is
 *  handed, so `dirty` recomputes after a successful save (the picker re-lists
 *  the overrides) and cannot be cleared by a FAILED one — nothing about the
 *  draft is touched unless the write actually landed. The picker re-seeds the
 *  fields after a Reset by remounting this element under a new key. */
/** The pack's display name, with the same fallback the pane uses. */
function packTitleOf(id) {
  return PACK_TITLES[id] || (id.charAt(0).toUpperCase() + id.slice(1))
}

/** A modal shell: the same overlay and the same opaque sheet the editor uses, so
 *  every dialog in the plugin looks and behaves alike. Escape and a click on the
 *  backdrop close it; the header always carries a real Close button. */
function ModalShell({ title, subtitle, surface, onClose, children, idPrefix, announcement }) {
  const overlayRef = useRef(null)
  const sheetRef = useRef(null)
  useModalA11y({ overlayRef, sheetRef, onClose })
  // Ids must be unique: ModalShell is instantiated for both packs and categories.
  const prefix = idPrefix || 'chroma-modal'
  const titleId = prefix + '-title'
  const subtitleId = prefix + '-subtitle'
  // The live region is a SIBLING of the sheet, not inside it: the sheet's own
  // child shape is pinned, and a region inside the body would move it.
  const live = jsx('div', {
    key: 'live',
    className: 'sr-only',
    'aria-live': 'polite',
    children: announcement || ''
  })
  return jsxs('div', {
    ref: overlayRef,
    className: EDITOR_OVERLAY_CLASS,
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': title,
    'aria-labelledby': titleId,
    'aria-describedby': subtitle ? subtitleId : undefined,
    onClick: event => { if (event && event.target === event.currentTarget && onClose) onClose() },
    onKeyDown: event => { if (event && !event.defaultPrevented && event.key === 'Escape' && onClose) onClose() },
    children: [
      jsxs('div', {
        ref: sheetRef,
        className: EDITOR_SHEET_CLASS,
        style: { backgroundColor: surface || '#20232b' },
        children: [
          jsxs('div', { key: 'head', className: 'flex shrink-0 items-start justify-between gap-2 border-b border-(--ui-stroke-secondary) pb-2', children: [
            jsxs('div', { className: 'min-w-0', children: [
              jsx('div', { id: titleId, className: 'truncate text-sm font-semibold', children: title }),
              subtitle ? jsx('div', { id: subtitleId, className: 'text-[0.625rem] text-(--ui-text-tertiary)', children: subtitle }) : null
            ]}),
            jsx('button', {
              key: 'close',
              type: 'button',
              onClick: onClose,
              title: 'Close (Escape)',
              'aria-label': 'Close ' + title,
              className: EDITOR_ACTION_CLASS,
              children: '✕'
            })
          ]}),
          jsx('div', { key: 'body', className: 'min-h-0 overflow-y-auto', children })
        ]
      }),
      live
    ]
  })
}

/** Which packs the gallery shows. The chips lived in a strip under the search
 *  field and ate the pane; the rule did not change, only where it is set. */
function PackPickerModal({ packIds, packTotals, enabledPacks, hidden, onToggle, surface, management, onClose, announcement }) {
  const [managing, setManaging] = useState(false)
  return jsx(ModalShell, {
    title: 'Theme packs',
    subtitle: 'Core is always on. A pack adds its own skins; nothing is deleted.',
    surface,
    idPrefix: 'chroma-packs',
    announcement,
    onClose,
    children: jsxs('div', { className: 'flex flex-col gap-1.5', children: [
      jsx('div', {
        key: 'core',
        className: 'flex items-center justify-between gap-2 rounded border border-(--ui-accent) px-2 py-1 text-[0.6875rem]',
        children: [
          jsx('span', { className: 'flex items-center gap-1', children: [
            jsx('span', { children: '✓' }),
            jsx('span', { className: 'font-medium', children: 'Core' })
          ]}),
          jsx('span', { className: 'text-(--ui-text-tertiary)', children: String(packTotals.core || 0) })
        ]
      }),
      ...packIds.map(pack => {
        const on = enabledPacks.includes(pack)
        return jsx('button', {
          key: pack,
          type: 'button',
          onClick: () => onToggle(pack),
          'aria-pressed': on ? 'true' : 'false',
          title: on ? packTitleOf(pack) + ' is on — click to hide it' : 'Show the ' + packTitleOf(pack) + ' pack',
          className: 'flex items-center justify-between gap-2 rounded border px-2 py-1 text-left text-[0.6875rem] '
            + (on ? 'border-(--ui-accent) text-(--ui-accent)' : 'border-(--ui-stroke-secondary) text-(--ui-text-secondary)'),
          children: [
            jsx('span', { key: 'name', className: 'flex items-center gap-1', children: [
              jsx('span', { key: 'mark', children: on ? '✓' : '·' }),
              jsx('span', { key: 't', className: 'font-medium', children: packTitleOf(pack) })
            ]}),
            jsx('span', { key: 'n', className: 'text-(--ui-text-tertiary)', children: String(packTotals[pack] || 0) })
          ]
        })
      }),
      hidden > 0 ? jsx('div', {
        key: 'hidden',
        className: 'pt-1 text-[0.625rem] text-(--ui-text-tertiary)',
        children: hidden + (hidden === 1 ? ' skin hidden by these packs' : ' skins hidden by these packs')
      }) : null,
      // Management lives one level deeper still: the pane shows skins, the pack
      // dialog shows packs, this shows the pack files. Nothing renders until it
      // is asked for.
      management ? jsxs('div', { key: 'manage', className: 'mt-2 border-t border-(--ui-stroke-secondary) pt-2', children: [
        jsx('button', {
          key: 'toggle',
          type: 'button',
          onClick: () => setManaging(prev => !prev),
          'aria-expanded': managing ? 'true' : 'false',
          className: MANAGE_BUTTON_CLASS,
          children: managing ? 'Hide pack management' : 'Manage packs…'
        }),
        managing ? jsx('div', { key: 'body', className: 'pt-2', children: management }) : null
      ]}) : null
    ]})
  })
}

/** The user's own shelves. The twelve built-in shelves are the measured colour
 *  families: read-only, and listed only for orientation. The user's shelves get
 *  the full lifecycle — create, rename in place, up/down reorder and a delete
 *  behind a confirm that names its cost. The modal keeps the shared shell. */
function CategoryModal({ categories, skins, busy, title, onTitle, onCreate, error,
  editingId, editTitle, onEditTitle, onStartEdit, onCancelEdit, onSaveEdit,
  onMove, onRequestDelete, rowError, deleting, onConfirmDelete, onCancelDelete,
  surface, onClose, announcement }) {
  const list = Array.isArray(categories) ? categories : []
  return jsx(ModalShell, {
    title: 'Categories',
    subtitle: 'The twelve colour families are measured and fixed. These are your own shelves.',
    surface,
    idPrefix: 'chroma-categories',
    announcement,
    onClose,
    children: jsxs('div', { className: 'flex flex-col gap-2', children: [
      // Built-ins are spans, never buttons: no rename, reorder or delete affordance.
      jsxs('div', { key: 'builtins', className: 'flex flex-col gap-1', children: [
        jsx('div', {
          key: 'why',
          className: 'text-[0.6875rem] text-(--ui-text-tertiary)',
          children: 'The twelve measured colour families are fixed: read-only, with no rename, reorder or delete.'
        }),
        jsx('div', { key: 'chips', className: 'flex flex-wrap gap-1', children:
          THEME_CATEGORIES.map(category => jsx('span', {
            key: category.id,
            className: 'rounded border border-(--ui-stroke-secondary) px-1.5 py-0.5 text-[0.625rem] text-(--ui-text-tertiary)',
            title: category.title + ' is a measured shelf; it cannot be renamed, reordered or deleted',
            children: category.title
          }))
        })
      ]}),
      list.length
        ? jsx(CategoryList, {
            key: 'list', categories: list, skins, busy,
            editingId, editTitle, onEditTitle, onStartEdit, onCancelEdit,
            onSaveEdit, onMove, onRequestDelete, rowError
          })
        : jsx('div', { key: 'none', className: 'text-[0.6875rem] text-(--ui-text-tertiary)', children: 'No categories of your own yet.' }),
      deleting
        ? jsx(CategoryDeleteConfirm, {
            key: 'confirm', target: deleting, busy,
            onConfirm: onConfirmDelete, onCancel: onCancelDelete
          })
        : null,
      jsxs('div', { key: 'create', className: 'flex flex-col gap-1 pt-1', children: [
        jsxs('div', { key: 'fields', className: 'flex flex-wrap items-center gap-1', children: [
          jsx('input', {
            key: 'title',
            type: 'text',
            value: title,
            placeholder: 'Display title',
            title: 'The title shown on the shelf',
            'aria-label': 'Category title',
            onChange: e => onTitle(e && e.target ? e.target.value : ''),
            className: 'h-7 w-32 rounded border border-(--ui-stroke-secondary) px-1 text-[0.625rem]'
          }),
          jsx('button', {
            key: 'go',
            type: 'button',
            disabled: Boolean(busy) || !String(title || '').trim(),
            'aria-label': 'Create category',
            onClick: onCreate,
            className: MANAGE_BUTTON_CLASS,
            children: busy ? 'Working…' : 'Create category'
          })
        ]}),
        jsx('div', {
          key: 'preview',
          className: 'font-mono text-[0.625rem] text-(--ui-text-tertiary)',
          'aria-label': 'Category id preview',
          children: String(title || '').trim() ? ('Creates id: ' + categorySlug(title)) : 'Id is generated from the title'
        }),
        error
          ? jsx('div', {
              key: 'error',
              className: 'text-[0.625rem]',
              // `text-(--ui-error)` has no host rule; the complaint colour is inline.
              style: { color: 'var(--ui-error)' },
              role: 'alert',
              children: String(error)
            })
          : null
      ]})
    ]})
  })
}

function EditorModal({ scene, overrides, owned, mode, busy, modes, caps, onClose, onSave, onReset, onDuplicate, announcement, agentAuthored, onReverted }) {
  const overlayRef = useRef(null)
  const sheetRef = useRef(null)
  useModalA11y({ overlayRef, sheetRef, onClose })
  const idPrefix = 'chroma-editor'
  const titleId = idPrefix + '-title'
  const subtitleId = idPrefix + '-subtitle'
  const effective = applyOverride(scene, overrides)
  const overridden = !!(overrides && overrides[scene.name])
  // One draft per mode, seeded from the effective palette. Kept apart so `dirty`
  // is a comparison of like with like, and so clearing one mode cannot clear the
  // other.
  const seedLight = draftForScene(effective, 'light')
  const seedDark = draftForScene(effective, 'dark')
  const [lightDraft, setLightDraft] = useState(() => safeMerge(seedLight))
  const [darkDraft, setDarkDraft] = useState(() => safeMerge(seedDark))
  // The fork (§18.3): `Update "<name>"` (the Save button) beside a `Save as new`
  // that opens a name prompt and posts the SAME draft as a brand-new skin. The
  // prompt stays open on a 409 with the collision ON THE FIELD — the colours are
  // never lost — and the user, never an auto-suffix, picks the name.
  // Typography rides the same override record (E5), so the draft carries it.
  const seedFonts = safeMerge({}, (effective && effective.typography) || {})
  const [fonts, setFonts] = useState(() => safeMerge(seedFonts))
  const fontsDirty = String(fonts.fontSans || '') !== String(seedFonts.fontSans || '')
    || String(fonts.fontMono || '') !== String(seedFonts.fontMono || '')
  const changeFont = (key, value) => {
    setFonts(prev => {
      const next = safeMerge(prev)
      if (value) next[key] = value
      else delete next[key]
      return next
    })
  }
  const [forking, setForking] = useState(false)
  const [forkName, setForkName] = useState('')
  const [forkError, setForkError] = useState('')
  // Revert is only for agent-authored skins; one state drives busy, reason and live region.
  const [revertState, setRevertState] = useState({ busy: false, reason: '', done: false })
  const revertAlive = useRef(true)
  useEffect(() => {
    revertAlive.current = true
    return () => { revertAlive.current = false }
  }, [])
  const doRevert = async () => {
    if (!agentAuthored || revertState.busy || revertState.reason) return
    setRevertState({ busy: true, reason: '', done: false })
    try {
      const result = await revertOwnedSkin(scene.name)
      if (revertAlive.current) setRevertState({ busy: false, reason: '', done: true })
      if (revertAlive.current && onReverted) onReverted(scene.name, result)
    } catch (e) {
      if (!revertAlive.current) return
      const notice = revertFailureNotice(e)
      setRevertState({ busy: false, reason: notice.message, done: false })
    }
  }
  const revertAnnouncement = revertState.reason ||
    (revertState.done ? 'Reverted ' + (scene.label || scene.name) + ' to its first state.' : '')
  const dirty = !modeDraftEqual(lightDraft, seedLight) || !modeDraftEqual(darkDraft, seedDark) || fontsDirty
  const changeRole = (modeKey, roleId, value) => {
    const setter = modeKey === 'light' ? setLightDraft : setDarkDraft
    setter(prev => {
      const next = safeMerge(prev)
      next[roleId] = value
      return next
    })
  }
  const draft = { light: lightDraft, dark: darkDraft, typography: fonts }
  // What the strip paints is the DRAFT on the effective palette, so an edit shows
  // before it is saved, and the preview cannot disagree with the card.
  const light = draftPalette(effective, 'light', draft.light)
  const dark = draftPalette(effective, 'dark', draft.dark)
  const shells = { light: firstColorIn(light, ['background']), dark: firstColorIn(dark, ['background']) }
  const texts = {
    light: firstColorIn(light, ['banner_text', 'ui_text', 'status_bar_text']),
    dark: firstColorIn(dark, ['banner_text', 'ui_text', 'status_bar_text'])
  }
  const name = scene.label || scene.name
  // The fork (§18.3): `Update "<name>"` (the Save button) beside a `Save as new`
  // which opens a name prompt and posts the SAME draft as a brand-new OWNED
  // skin. The prompt stays open on a 409 with the collision ON THE FIELD — the
  // colours are never lost — and the user, never an auto-suffix, picks the name.
  const startFork = () => { setForkName(duplicateSlug(scene.name)); setForkError(''); setForking(true) }
  const cancelFork = () => { setForking(false); setForkError('') }
  const submitFork = () => {
    if (!onDuplicate || busy) return
    if (!isSlug(forkName)) { setForkError('Use lowercase letters, digits and dashes'); return }
    const body = duplicateBody(draft, forkName.trim(), '', modes, scene)
    Promise.resolve(onDuplicate(body)).then(res => {
      if (res && res.ok) { setForking(false); setForkError(''); return }
      const failure = res && res.failure ? res.failure : null
      setForkError(failure && failure.message ? failure.message : 'Duplicate failed')
    }).catch(err => {
      setForkError(err && err.message ? err.message : 'Duplicate failed')
    })
  }
  // The door is chosen by OWNERSHIP, never by the name (§3, §19.3): a user skin
  // is rewritten in place through PUT /skins/{name}; a built-in goes through
  // PUT /overrides/{scene}. `showReset` is therefore an overridden BUILT-IN only —
  // a user skin has no authored palette to restore, so a Reset would do nothing.
  const showReset = overridden && !owned
  const unindexed = isUnindexedScene(scene)
  const subtitle = unindexed
    ? 'Chroma has no record of this skin. Only Delete (with confirmation) and Fork into a new skin will work.'
    : (owned
      ? 'Your own skin: Save rewrites its file in place.'
      : (overridden
        ? 'Carries your override. Reset puts the shipped palette back.'
        : 'Saving stores an override. The shipped catalogue is never rewritten.'))
  // The live region rides the overlay as a SIBLING of the sheet: the body's five
  // zones are pinned, and a region inside the sheet would sit among them.
  const live = jsx('div', {
    key: 'live',
    className: 'sr-only',
    'aria-live': 'polite',
    children: announcement || revertAnnouncement
  })
  return jsxs('div', {
    ref: overlayRef,
    className: EDITOR_OVERLAY_CLASS,
    // The scrim and the scroll fallback, as inline styles. `bg-black/50` is not in
    // the host's compiled stylesheet (the host never uses that exact class), so the
    // dialog had no dim behind it and no way to reach a sheet taller than the
    // viewport. See scripts/check-host-classes.py.
    style: { backgroundColor: 'rgba(0,0,0,0.5)', overflowY: 'auto' },
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': 'Edit ' + name,
    'aria-labelledby': titleId,
    'aria-describedby': subtitleId,
    // Escape also closes at the document level (useModalA11y); this handler is the
    // same-behaviour fallback for a click order that never moves focus.
    onClick: event => { if (event && event.target === event.currentTarget && onClose) onClose() },
    onKeyDown: event => { if (event && !event.defaultPrevented && event.key === 'Escape' && onClose) onClose() },
    children: [jsxs('div', {
      ref: sheetRef,
      className: EDITOR_SHEET_CLASS,
      // THE MODAL MUST CAP AND SCROLL, and the class cannot do it: `max-h-[87vh]`
      // and `w-[min(94vw,64rem)]` are arbitrary-value utilities that the HOST's
      // compiled stylesheet does not contain — the host's own source never used
      // those literals — so the sheet grew to its full 36-row content height and ran
      // off the viewport, unreachable. Verified live: 0 rules for either class in
      // apps/desktop/dist/assets/*.css. scripts/check-host-classes.py is the gate.
      style: {
        backgroundColor: sheetSurface(effective, mode),
        maxHeight: '87vh',
        width: 'min(94vw, 64rem)',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden'
      },
      children: [
        jsxs('div', { key: 'head', className: 'flex items-start justify-between gap-2', children: [
          jsxs('div', { className: 'min-w-0', children: [
            jsx('div', { id: titleId, className: 'truncate text-sm font-semibold', children: 'Edit ' + name }),
            jsx('div', { id: subtitleId, className: 'text-[0.625rem] text-(--ui-text-tertiary)', children: subtitle })
          ]}),
          jsx('button', {
            key: 'close',
            type: 'button',
            onClick: onClose,
            title: 'Close the editor (Escape)',
            'aria-label': 'Close the editor',
            className: EDITOR_ACTION_CLASS,
            children: '✕'
          })
        ]}),
        // One scroll container, between a pinned header and a pinned footer. The
        // palette is 36 rows; scrolling the whole dialog would take the Save
        // button away with it.
        jsx('div', {
          key: 'body',
          className: 'flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-1',
          // The one scroll container, pinned between header and footer. The classes
          // rely on the host having generated them; the inline trio does not rely on
          // anything. A dialog you cannot scroll is a dialog you cannot save.
          style: { overflowY: 'auto', minHeight: 0, flex: '1 1 auto' },
          children: [
        jsx('div', {
          key: 'preview',
          className: EDITOR_PREVIEW_CLASS,
          style: EDITOR_PREVIEW_STYLE,
          children: jsx(ThemeCardPalette, { lightStrip: paletteStrip(light), darkStrip: paletteStrip(dark), shape: 'square' })
        }),
        jsx('div', {
          key: 'legend',
          className: 'flex flex-wrap items-center gap-2 text-[0.5625rem] uppercase tracking-wide text-(--ui-text-tertiary)',
          children: [
            jsx('span', { key: 'contract', children: 'Light over dark — the same 2 × 6 contract the card paints' }),
            caps
              ? jsx('span', {
                  key: 'caps',
                  title: 'The writer enforces these caps; the pane reads them from GET /schema',
                  className: 'rounded bg-(--ui-bg-tertiary) px-1 normal-case text-(--ui-text-secondary)',
                  children: 'Caps '
                    + (caps.maxColors === null ? '—' : caps.maxColors)
                    + ' colours · '
                    + (caps.maxBytes === null ? '—' : Math.round(caps.maxBytes / 1024))
                    + ' KB'
                })
              : null
          ]
        }),
        jsxs('div', { key: 'roles', className: 'flex flex-col gap-0.5', children: [
          jsxs('div', { key: 'columns', className: 'flex items-center gap-2 text-[0.5625rem] uppercase tracking-wide text-(--ui-text-tertiary)', children: [
            jsx('span', { className: 'w-24 shrink-0', children: 'Role' }),
            jsx('span', { className: 'flex-1', children: '☀ light' }),
            jsx('span', { className: 'flex-1', children: '☾ dark' })
          ]})
        ].concat(editorRoleNodes(draft, changeRole, shells, texts))}),
        // Typography. A skin is not only colour: it carries the two font stacks the
        // engine reads, so an editor that cannot set them cannot make a skin.
        jsxs('div', { key: 'fonts', className: 'flex flex-col gap-1 rounded border border-(--ui-stroke-secondary) p-2', children: [
          jsxs('div', { key: 'head', className: 'flex items-baseline justify-between', children: [
            jsx('span', { key: 't', className: 'text-[0.5625rem] font-semibold uppercase tracking-wide text-(--ui-text-tertiary)', children: 'Typography' }),
            jsx('span', { key: 'h', className: 'text-[0.5625rem] text-(--ui-text-tertiary)', children: 'applies to both modes' })
          ]}),
          jsx(FontSelect, {
            key: 'sans',
            label: 'Interface',
            hint: 'the reading font of the interface',
            value: fonts.fontSans,
            choices: FONT_CHOICES_SANS,
            onChange: value => changeFont('fontSans', value)
          }),
          jsx(FontSelect, {
            key: 'mono',
            label: 'Code',
            hint: 'the font of code, diffs and the prompt',
            value: fonts.fontMono,
            choices: FONT_CHOICES_MONO,
            onChange: value => changeFont('fontMono', value)
          })
        ]}),
        jsxs('div', {
          key: 'advice',
          className: 'flex flex-wrap items-center gap-2 rounded border border-(--ui-stroke-secondary) px-2 py-1 text-[0.5625rem] text-(--ui-text-tertiary)',
          children: [
            jsx('span', { key: 'label', children: 'Advisory targets:' })
          ].concat(ADVICE_TARGETS.map(item => jsx('span', {
            key: item.id,
            title: item.hint,
            className: 'rounded bg-(--ui-bg-tertiary) px-1 text-(--ui-text-secondary)',
            children: item.label + ' ' + item.target + ':1'
          }))).concat([
            jsx('span', { key: 'note', children: 'Marked, never refused — it is your skin.' })
          ])
        }),
        ]}),
        jsxs('div', {
          key: 'actions',
          className: 'flex shrink-0 items-center justify-between gap-2 border-t border-(--ui-stroke-secondary) pt-2',
          children: [
            jsxs('span', { key: 'state', className: 'min-w-0 text-[0.625rem] text-(--ui-text-tertiary)', children: [
              owned
                ? 'Your own skin file. '
                : (overridden ? 'An override exists for this skin. ' : 'No override yet. '),
              dirty ? jsx('span', { style: { color: 'var(--ui-warn)' }, children: 'Unsaved changes.' }) : null,
              revertState.reason
                ? jsx('span', { style: { color: 'var(--ui-error)' }, children: revertState.reason })
                : null
            ]}),
            jsxs('div', { key: 'buttons', className: 'flex shrink-0 items-center gap-1', children: [
              forking
                ? jsxs('span', { key: 'fork', className: 'flex min-w-0 items-center gap-1', children: [
                    jsx('input', {
                      type: 'text',
                      value: forkName,
                      spellCheck: false,
                      placeholder: '<name>-copy',
                      'aria-label': 'Name for the new skin',
                      'aria-invalid': forkError ? 'true' : 'false',
                      title: forkError || 'The new skin\u2019s name (a slug)',
                      onChange: e => { setForkName(e && e.target ? e.target.value : ''); setForkError('') },
                      onKeyDown: e => {
                        if (!e) return
                        if (e.key === 'Enter') submitFork()
                        if (e.key === 'Escape') {
                          // This prompt owns Escape: stop it BEFORE the modal's
                          // document/overlay handlers can close the dialog and
                          // throw away the unsaved colour draft behind it.
                          if (e.preventDefault) e.preventDefault()
                          if (e.stopPropagation) e.stopPropagation()
                          cancelFork()
                        }
                      },
                      className: 'min-w-0 w-32 rounded border border-(--ui-stroke-secondary) px-1 py-0.5 font-mono text-[0.625rem]'
                        + (forkError ? '' : ' bg-(--ui-bg-secondary)'),
                      // The error border colour is inline, not a host utility.
                      style: forkError ? { borderColor: 'var(--ui-error)' } : undefined
                    }),
                    jsx('button', {
                      key: 'forkgo',
                      type: 'button',
                      disabled: !!busy,
                      onClick: submitFork,
                      title: 'Write these colours as a brand-new skin you own',
                      className: EDITOR_SAVE_CLASS,
                      style: EDITOR_SAVE_STYLE,
                      children: busy === 'fork' ? 'Saving…' : 'Save copy'
                    }),
                    jsx('button', {
                      key: 'forkcancel',
                      type: 'button',
                      disabled: !!busy,
                      onClick: cancelFork,
                      className: EDITOR_ACTION_CLASS,
                      children: 'Cancel'
                    })
                  ]})
                : null,
              showReset
                ? jsx('button', {
                    key: 'reset',
                    type: 'button',
                    disabled: !!busy,
                    onClick: () => onReset(scene.name),
                    title: 'Delete your override and put the shipped palette back',
                    className: EDITOR_ACTION_CLASS,
                    children: busy === 'reset' ? 'Resetting…' : 'Reset'
                  })
                : null,
              agentAuthored
                ? jsx('button', {
                    key: 'revert',
                    type: 'button',
                    disabled: !!busy || revertState.busy || !!revertState.reason,
                    onClick: doRevert,
                    title: revertState.reason || 'Restore the first state of this agent-authored skin',
                    'aria-label': 'Revert ' + (scene.label || scene.name) + ' to its first state',
                    className: EDITOR_ACTION_CLASS,
                    children: revertState.busy ? 'Reverting…' : 'Revert'
                  })
                : null,
              jsx('button', {
                key: 'save',
                type: 'button',
                disabled: saveDisabled(dirty, busy),
                onClick: () => { if (onSave) onSave(scene.name, overridePayload(draft, modes)) },
                title: owned ? OWNED_SAVE_REASON : 'Store your edit as an override of the shipped palette',
                className: EDITOR_SAVE_CLASS,
                style: EDITOR_SAVE_STYLE,
                children: busy === 'save' ? 'Saving…' : 'Save'
              }),
              (!forking && typeof onDuplicate === 'function')
                ? jsx('span', { key: 'sep', className: 'px-0.5 text-(--ui-text-tertiary)', 'aria-hidden': 'true', children: '|' })
                : null,
              (!forking && typeof onDuplicate === 'function')
                ? jsx('button', {
                    key: 'forkopen',
                    type: 'button',
                    disabled: !!busy,
                    onClick: startFork,
                    title: 'Save these colours as a NEW skin you own — the source skin is left untouched',
                    className: EDITOR_ACTION_CLASS,
                    children: 'Save as new'
                  })
                : null
            ]})
          ]
        })
      ]
    }), live]
  })
}

/** The favourites rail: a column on the LEFT of the gallery, scrolling on its
 *  own so a long shelf cannot push the skins out of the pane. It is also the one
 *  place a favourite is removed from, and it resolves every name against the
 *  catalogue - a star that outlives its skin is dropped, never a ghost row. */
function FavoritesRail({ favorites, skins, mode, onApply, onRemove }) {
  const rows = []
  for (const name of favorites) {
    const scene = skins.find(candidate => candidate && candidate.name === name)
    if (!scene) continue
    const colors = (mode === 'dark' ? scene.darkColors : scene.lightColors) || scene.colors || {}
    rows.push(jsxs('div', {
      key: name,
      className: 'flex items-center gap-1 rounded',
      children: [
        jsx('button', {
          type: 'button',
          onClick: () => onApply(scene),
          title: 'Apply ' + (scene.label || name),
          className: 'flex min-w-0 flex-1 items-center gap-1 rounded px-1 py-1 text-left',
          children: [
            jsx('span', {
              'aria-hidden': 'true',
              className: 'h-2.5 w-2.5 shrink-0 rounded-full',
              style: { backgroundColor: colors.ui_accent || colors.banner_accent || 'var(--ui-accent)' }
            }),
            jsx('span', { className: 'truncate text-[0.6875rem]', children: scene.label || name.replace(/-/g, ' ') })
          ]
        }),
        jsx('button', {
          type: 'button',
          onClick: () => onRemove(scene),
          title: 'Remove from favourites',
          'aria-label': 'Remove ' + (scene.label || name) + ' from favourites',
          className: 'shrink-0 rounded px-1 text-[0.8125rem] leading-5 text-(--ui-text-tertiary)',
          children: '\u00d7'
        })
      ]
    }))
  }
  return jsxs('aside', {
    className: 'flex w-36 shrink-0 flex-col gap-1 overflow-hidden rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-secondary) p-1.5',
    'aria-label': 'Favourites',
    'data-favorites': String(rows.length),
    children: [
      jsx('div', {
        className: 'text-[0.625rem] font-semibold uppercase tracking-wide text-(--ui-text-tertiary)',
        children: 'Favourites (' + rows.length + ')'
      }),
      jsx('div', {
        className: 'flex min-h-0 flex-1 flex-col overflow-y-auto',
        children: rows
      })
    ]
  })
}

function ThemeCard({ scene, mode, active, applying, onApply, owned, managing, onDelete, onRename, onExport, previewing, previewUntil, onPreview, onStopPreview, shape, localScope, onEdit, onDuplicate, edited, unseen, categories, onSetCategory, favorited, onToggleFavorite }) {
  // Both halves of the pair, always: every scene ships both modes now, and the
  // card shows them side by side rather than only the mode that happens to be
  // live.
  const lightStrip = paletteStrip(scene.lightColors || scene.colors || {})
  const darkStrip = paletteStrip(scene.darkColors || scene.colors || {})
  const isActive = scene.name === active
  // C9: the card is ONE tab stop, and its controls are a roving set reached with
  // the arrow keys. Only the card is tabbable; every action is tabIndex=-1 and is
  // entered from the card. A mouse user is unaffected — everything stays visible
  // and clickable.
  const cardRef = useRef(null)
  const roveRef = useRef(null)
  const actionsRef = useRef(null)
  const manageRef = useRef(null)
  const name = scene.label || scene.name
  const support = scene.modeSupport === 'dynamic' ? mode + ' variant' : scene.modeSupport + ' only'
  // An unindexed/orphan card has no provenance record: PUT /skins, rename,
  // export and category all 404. The manage row offers Delete only; the edit
  // gear must not invite a save that can only fail. Fork stays: it writes a
  // fresh, properly indexed skin.
  const unindexed = isUnindexedScene(scene)
  const onRove = event => {
    if (!event) return
    const key = event.key
    const nav = (key === 'ArrowDown' || key === 'ArrowRight') ? 1
      : ((key === 'ArrowUp' || key === 'ArrowLeft') ? -1 : 0)
    if (key === 'Escape') {
      if (event.preventDefault) event.preventDefault()
      focusFirstIn(cardRef.current)
      return
    }
    if (!nav) return
    if (event.target === cardRef.current) {
      if (nav < 0) return
      if (event.preventDefault) event.preventDefault()
      focusFirstIn(actionsRef.current || manageRef.current)
      return
    }
    if (event.preventDefault) event.preventDefault()
    focusRelative(roveRef.current, event.target, nav)
  }
  // Attach the roving handler+ref to whichever element is outermost for the shape,
  // exactly once, so a bubbling key event cannot move focus twice.
  const withRove = el => cloneElement(el, { ref: roveRef, onKeyDown: onRove })
  const labelClass = shape === 'circle'
    ? 'mb-1 flex w-full items-center justify-center gap-1'
    : 'flex w-full items-center justify-between gap-1'
  const cardChildren = []
  if (shape !== 'circle') {
    cardChildren.push(jsx(ThemeCardLabel, { scene, mode, active, localScope, showState: true, className: labelClass, edited, unseen }))
  }
  // The palette IS the preview, so the card names it (a concise text alternative);
  // in the editor the same component is called without a label and is decorative.
  cardChildren.push(jsx(ThemeCardPalette, {
    lightStrip,
    darkStrip,
    shape,
    label: name + ' palette, ' + support + ', six bands per mode'
  }))
  const card = jsxs('button', {
    type: 'button',
    ref: cardRef,
    // The card is the ONE tab stop for this card's controls; its actions rove.
    tabIndex: 0,
    onClick: () => onApply(scene),
    disabled: applying === scene.name,
    title: cardTitle(scene, mode),
    // The accessible name is explicit and item-scoped. Content-derived, it leaked
    // a child's text in, and for a circle the palette was its only name.
    'aria-label': 'Apply ' + name + ' (' + support + ')',
    // The active state rides the BUTTON as an attribute, so a circle card needs no
    // extra child to say it.
    'aria-current': isActive ? 'true' : undefined,
    // The card FILLS its frame. The border, the radius and the aspect ratio
    // belong to the box that also carries the action row (see cardBox below), so
    // the row can sit inside the same edge instead of floating over it.
    className: cn('absolute inset-0 flex w-full flex-col gap-1 text-left', cardShapePadding(shape)),
    children: cardChildren
  })
  // The preview pill and the editor's gear are DOM siblings of the card, and the
  // card's own box has to stay their positioning context, so they travel together.
  // The gear appears only when the pane hands in an edit handler: a card with no
  // editor behind it must not offer the affordance.
  const boxChildren = [card, jsx(ThemeCardPreviewPill, { scene, previewing, previewUntil, onPreview, onStopPreview })]
  // A circle has no label row, so its mark rides the frame.
  if (unseen && shape === 'circle') {
    boxChildren.push(jsx('span', {
      className: 'absolute right-0 top-0 z-20 rounded bg-(--ui-bg-secondary) px-1',
      children: jsx(UnseenMark, { name: scene.name })
    }))
  }
  // The action row is IN FLOW: the frame's last child. It cannot hang over the
  // card's edge, because it is not positioned at all. It rides the palette's
  // bottom band (the card fills the frame behind it), and the row itself takes no
  // pointer, so a click in the gap still reaches the card while the pills do not.
  // The star rides alone on the LEFT of the row; the manage actions stay
  // together on the right, so the row reads as one shelf rather than a scatter.
  const manageActions = []
  if (typeof onEdit === 'function' && !unindexed) manageActions.push(jsx(ThemeCardEditGear, { scene, onEdit }))
  if (typeof onDuplicate === 'function') manageActions.push(jsx(ThemeCardDuplicate, { scene, onDuplicate }))
  const rowChildren = []
  if (typeof onToggleFavorite === 'function') {
    rowChildren.push(jsx('span', {
      key: 'star',
      className: 'pointer-events-auto',
      children: jsx(ThemeCardFavorite, { scene, favorited, onToggleFavorite })
    }))
  }
  if (manageActions.length) {
    rowChildren.push(jsx('div', {
      key: 'manage',
      className: 'pointer-events-auto flex items-center gap-1.5',
      children: manageActions
    }))
  }
  if (rowChildren.length) {
    boxChildren.push(jsxs('div', {
      ref: actionsRef,
      role: 'toolbar',
      'aria-label': name + ' actions',
      className: cn(
        'pointer-events-none relative z-20 mt-auto flex items-center gap-1.5',
        shape === 'circle' ? 'justify-center px-2 pb-2' : 'justify-between px-1.5 pb-1.5'
      ),
      children: rowChildren
    }))
  }
  const cardBox = jsxs('div', {
    // The frame: one border, one radius, the gallery's aspect ratio, and the
    // overflow guard that keeps every child inside the edge.
    style: { aspectRatio: cardAspect(shape) },
    className: cn(
      'group relative flex w-full flex-col overflow-hidden border transition-colors',
      cardShapeClasses(shape),
      isActive
        ? 'border-(--ui-accent) bg-(--ui-bg-tertiary)'
        : 'border-(--ui-stroke-secondary) bg-(--ui-bg-secondary)'
    ),
    children: boxChildren
  })
  // A circle cannot hold its label inside: a rounded-full box does not clip its
  // children, so a name set at the top of the box would fall outside the arc.
  // It rides ABOVE the circle instead - above, like every other shape, not below.
  const stacked = shape === 'circle'
    ? jsxs('div', {
        className: 'flex w-full flex-col',
        children: [
          jsx(ThemeCardLabel, { scene, mode, active, localScope, showState: false, className: labelClass, edited }),
          cardBox
        ]
      })
    : cardBox
  // Only an owned skin has manage actions, and it keeps its unwrapped shape when it
  // does not: the extra flex column is what holds the action row.
  if (!owned) return withRove(stacked)
  // Theme Packs badge (§9): 'core' for core members; pack id otherwise. Text only (not colour-only) per plan.
  const packId = scene && scene.pack ? scene.pack : (scene && scene.name ? 'core' : 'core')
  // A local-only import is not in the backend: say so on the card, next to its
  // one supported action (Delete), instead of silently offering no management.
  const badgeText = scene.themePickerSource === 'local'
    ? 'local only'
    : (packId === 'core' ? 'core' : (packId || 'core'))
  return withRove(jsxs('div', { className: 'flex w-full flex-col', children: [
    stacked,
    jsxs('div', { className: 'mt-1 flex items-center gap-1', children: [
      jsx('span', { className: 'inline-flex items-center rounded border border-(--ui-stroke-secondary) bg-(--ui-bg-secondary) px-0.5 py-0.5 text-[0.5625rem] text-(--ui-text-secondary) font-medium', children: badgeText }),
      jsx(ThemeCardActions, { scene, managing, onDelete, onRename, onExport, categories, onSetCategory, containerRef: manageRef })
    ]})
  ]}))
}

// ---------------------------------------------------------------------------
// E3 — the pack surface (plan §7). Kept IN the pane: a list with member counts
// and an honest missing-member warning, an export that rides saveTextFile, an
// import that previews before it writes, and a delete with two real choices.
// ---------------------------------------------------------------------------

const PACK_ROW_CLASS = 'flex items-center justify-between gap-2 rounded border border-(--ui-stroke-secondary) bg-(--ui-bg-secondary) px-2 py-1'
const PACK_SECTION_CLASS = 'flex flex-col gap-1 rounded border border-(--ui-stroke-secondary) p-2'

/** One pack: its name, its membership (honest about absence), and its two
 *  actions. A pack that lost members says so — it is never rendered as whole. */
function PackRow({ pack, busy, onExport, onDelete }) {
  const missing = packMissing(pack)
  // The chip states the fact AND names the members: `missing` is the only place
  // the names exist, and the ready-made notice is advice, not a replacement for
  // them (R5 F15 without losing R4's wording). Built only when there is one.
  const missingNotice = missing.length ? packMissingNotice(pack) : null
  const missingNames = missing.length ? missing.join(', ') : ''
  const missingAdvice = missingNotice
    ? [missingNotice.title, missingNotice.message, missingNotice.detail].filter(Boolean).join(' ')
    : ''
  const slugName = pack.slug || slug(pack.name) || 'pack'
  return jsxs('div', { className: PACK_ROW_CLASS, 'data-pack': slugName, children: [
    jsxs('div', { key: 'id', className: 'min-w-0', children: [
      jsx('div', { className: 'truncate text-[0.6875rem] font-medium', children: pack.name || slugName }),
      jsx('div', { className: 'text-[0.5625rem] text-(--ui-text-tertiary)', children: packMemberSummary(pack) })
    ]}),
    missing.length
      ? jsx('span', {
          key: 'missing',
          title: 'The pack record names skins whose files are gone: ' + missingNames
            + (missingAdvice ? ' — ' + missingAdvice : ''),
          className: 'shrink-0 rounded px-1 text-[0.5625rem]',
          // Warning colour and its 15% fill are inline, not host utilities.
          style: { color: 'var(--ui-warn)', backgroundColor: 'color-mix(in srgb, var(--ui-warn) 15%, transparent)' },
          children: missing.length + ' missing'
        })
      : null,
    missingAdvice
      ? jsx('span', { key: 'missing-advice', className: 'sr-only', children: missingAdvice })
      : null,
    jsxs('div', { key: 'actions', className: 'flex shrink-0 items-center gap-1', children: [
      jsx('button', {
        key: 'export',
        type: 'button',
        disabled: !!busy,
        onClick: () => onExport(pack),
        title: 'Save this pack as a self-contained bundle you can send to someone else',
        'aria-label': 'Export ' + (pack.name || slugName),
        className: MANAGE_BUTTON_CLASS,
        children: 'Export'
      }),
      jsx('button', {
        key: 'delete',
        type: 'button',
        disabled: !!busy,
        onClick: () => onDelete(pack),
        title: 'Drop the pack record, or the record and the skins it names',
        'aria-label': 'Delete ' + (pack.name || slugName),
        className: MANAGE_BUTTON_CLASS,
        children: 'Delete'
      })
    ]})
  ]})
}

/** The delete confirm, rendered in the row's place once asked. The count comes
 *  from the skins the pane already holds — no extra route, no guess. */
function CategoryDeleteConfirm({ target, busy, onConfirm, onCancel }) {
  const t = target || {}
  const notice = categoryDeleteNotice(t, t.count)
  const name = t.title || t.id || ''
  return jsxs('div', {
    key: 'delete-confirm',
    role: 'alert',
    className: 'flex flex-col gap-1 rounded border border-(--ui-stroke-secondary) px-2 py-1 text-[0.625rem]',
    children: [
      jsx('div', { key: 'q', className: 'font-medium', children: notice.title }),
      jsx('div', { key: 'c', children: notice.message + ' ' + notice.detail }),
      jsxs('div', { key: 'a', className: 'flex items-center gap-1', children: [
        jsx('button', {
          key: 'yes',
          type: 'button',
          disabled: !!busy,
          'aria-label': 'Confirm delete category ' + name,
          // `text-(--ui-error)` has no host rule; the destructive colour is inline.
          style: { color: 'var(--ui-error)' },
          onClick: () => { if (onConfirm) onConfirm(t.id) },
          className: MANAGE_BUTTON_CLASS,
          children: busy ? 'Deleting…' : notice.confirm
        }),
        jsx('button', {
          key: 'no',
          type: 'button',
          disabled: !!busy,
          'aria-label': 'Keep category ' + name,
          onClick: () => { if (onCancel) onCancel() },
          className: MANAGE_BUTTON_CLASS,
          children: 'Cancel'
        })
      ]})
    ]
  })
}

/** One user row. The id is shown read-only beside the title because every skin
 *  holds it. Rename swaps the title for an input; Enter or Save commits, Escape
 *  cancels. Up/down are disabled at the ends; Delete only asks for a confirm. */
function CategoryRow({ cat, index, total, skins, categories, busy, editingId, editTitle,
  onEditTitle, onStartEdit, onCancelEdit, onSaveEdit, onMove, onRequestDelete, rowError }) {
  const id = (cat && cat.id) || ''
  const title = (cat && (cat.title || cat.id)) || ''
  const editing = editingId === id
  const count = categorySkinCount(skins, categories, id)
  const commit = () => onSaveEdit(id, editTitle)
  return jsxs('div', {
    key: id,
    className: 'flex flex-col gap-1',
    children: [
      jsxs('div', { key: 'row', className: 'flex items-center gap-1', children: [
        editing
          ? jsx('input', {
              key: 'edit',
              type: 'text',
              value: editTitle,
              'aria-label': 'New title for category ' + id,
              onChange: e => onEditTitle(e && e.target ? e.target.value : ''),
              onKeyDown: e => {
                if (!e) return
                if (e.key === 'Enter') { if (e.preventDefault) e.preventDefault(); commit() }
                else if (e.key === 'Escape') { if (e.preventDefault) e.preventDefault(); onCancelEdit() }
              },
              className: 'h-7 min-w-0 flex-1 rounded border border-(--ui-stroke-secondary) px-1 text-[0.625rem]'
            })
          : jsx('span', {
              key: 'title',
              className: 'min-w-0 flex-1 truncate text-[0.625rem] text-(--ui-text-secondary)',
              title: id,
              children: title
            }),
        jsx('span', {
          key: 'id',
          className: 'shrink-0 font-mono text-[0.625rem] text-(--ui-text-tertiary)',
          title: 'The id every skin holds; it cannot change',
          children: id
        }),
        jsx('span', {
          key: 'count',
          className: 'shrink-0 text-[0.625rem] text-(--ui-text-tertiary)',
          title: 'Skins holding this category',
          children: String(count)
        }),
        editing
          ? jsx('button', {
              key: 'save',
              type: 'button',
              disabled: !!busy || !String(editTitle || '').trim(),
              'aria-label': 'Save title for category ' + id,
              onClick: commit,
              className: MANAGE_BUTTON_CLASS,
              children: 'Save'
            })
          : jsx('button', {
              key: 'rename',
              type: 'button',
              disabled: !!busy,
              'aria-label': 'Rename category ' + title,
              onClick: () => onStartEdit(id),
              className: MANAGE_BUTTON_CLASS,
              children: 'Rename'
            }),
        editing
          ? jsx('button', {
              key: 'cancel',
              type: 'button',
              disabled: !!busy,
              'aria-label': 'Cancel rename of category ' + id,
              onClick: () => onCancelEdit(),
              className: MANAGE_BUTTON_CLASS,
              children: 'Cancel'
            })
          : null,
        jsx('button', {
          key: 'up',
          type: 'button',
          disabled: !!busy || index === 0,
          'aria-label': 'Move category ' + title + ' up',
          onClick: () => onMove(id, 'up'),
          className: MANAGE_BUTTON_CLASS,
          children: '↑'
        }),
        jsx('button', {
          key: 'down',
          type: 'button',
          disabled: !!busy || index === total - 1,
          'aria-label': 'Move category ' + title + ' down',
          onClick: () => onMove(id, 'down'),
          className: MANAGE_BUTTON_CLASS,
          children: '↓'
        }),
        jsx('button', {
          key: 'delete',
          type: 'button',
          disabled: !!busy,
          'aria-label': 'Delete category ' + title,
          title: 'Delete this category. ' + count + ' skin(s) fall back to their measured shelf; their files do not change.',
          onClick: () => onRequestDelete(id),
          className: MANAGE_BUTTON_CLASS,
          children: 'Delete'
        })
      ]}),
      rowError && !editing
        ? jsx('div', {
            key: 'err',
            className: 'text-[0.625rem]',
            // `text-(--ui-error)` has no host rule; the failure colour is inline.
            style: { color: 'var(--ui-error)' },
            role: 'alert',
            children: String(rowError)
          })
        : null
    ]
  })
}

/** The user's own shelves, in the backend's saved order. Built-ins are handled
 *  by CategoryModal and never reach this list, so no lifecycle control can be
 *  offered for one of the twelve measured shelves. */
function CategoryList({ categories, skins, busy, editingId, editTitle, onEditTitle,
  onStartEdit, onCancelEdit, onSaveEdit, onMove, onRequestDelete, rowError }) {
  const list = Array.isArray(categories) ? categories : []
  if (!list.length) {
    return jsx(EmptyState, {
      title: 'No user categories yet',
      description: 'Create your own shelf to file skins under, beside the twelve measured ones.'
    })
  }
  return jsxs('div', { className: 'flex flex-col gap-1', children: list.map((cat, index) =>
    jsx(CategoryRow, {
      key: (cat && cat.id) || index,
      cat, index, total: list.length, skins, categories: list, busy,
      editingId, editTitle, onEditTitle, onStartEdit, onCancelEdit,
      onSaveEdit, onMove, onRequestDelete,
      rowError: rowError && rowError.id === (cat && cat.id) ? rowError.message : null
    })
  )})
}

/** The pack list, with the required empty state. */
function PackList({ packs, busy, onExport, onDelete }) {
  if (!packs || !packs.length) {
    return jsx(EmptyState, { title: 'No packs yet', description: 'Save your filtered skins as a pack, or import one someone sent you.' })
  }
  return jsxs('div', { className: 'flex flex-col gap-1', children: packs.map(pack =>
    jsx(PackRow, { key: pack.slug || slug(pack.name), pack, busy, onExport, onDelete })
  )})
}

/** The import preview, grouped by status (§7). `new` will be written, `identical`
 *  is skipped, `collides` needs a choice — rename or skip — and nothing is
 *  written until the user confirms. */
function PackImportPreview({ groups, choices, onChoice }) {
  const g = groups || { new: [], identical: [], collides: [] }
  const names = (rows, cls) => rows.map(r =>
    jsx('div', { key: r.name, className: cls, children: r.name }))
  const collisions = g.collides.map(r => jsxs('div', {
    key: r.name,
    className: 'flex items-center gap-2 text-[0.625rem]',
    children: [
      jsx('span', { className: 'min-w-0 truncate text-(--ui-text-secondary)', children: r.name }),
      jsx('input', {
        className: 'min-w-0 flex-1 rounded border border-(--ui-stroke-secondary) bg-(--ui-bg-secondary) px-1 py-0.5 font-mono text-[0.625rem]',
        value: (choices && choices[r.name] && choices[r.name].to) || r.to,
        'aria-label': 'Rename ' + r.name + ' on import',
        onChange: e => onChoice(r.name, { action: 'rename', to: e && e.target ? e.target.value : '' })
      }),
      jsx('button', {
        type: 'button',
        onClick: () => onChoice(r.name, { action: 'skip' }),
        'aria-label': 'Skip ' + r.name,
        'aria-pressed': (choices && choices[r.name] && choices[r.name].action === 'skip') ? 'true' : 'false',
        className: MANAGE_BUTTON_CLASS,
        children: (choices && choices[r.name] && choices[r.name].action === 'skip') ? 'skipped' : 'skip'
      })
    ]
  }))
  const block = (key, label, items) => jsxs('div', { key: key, className: 'flex flex-col gap-0.5', children: [
    jsx('div', { className: 'text-[0.5625rem] uppercase tracking-wide text-(--ui-text-tertiary)', children: label }),
    items.length ? items : jsx('div', { className: 'text-[0.625rem] text-(--ui-text-tertiary)', children: '— none —' })
  ]})
  return jsxs('div', { className: 'flex flex-col gap-2 rounded border border-(--ui-stroke-secondary) p-2', children: [
    block('new', 'New (' + g.new.length + ')', names(g.new, 'text-[0.625rem] text-(--ui-text-secondary)')),
    block('identical', 'Identical — skipped (' + g.identical.length + ')', names(g.identical, 'text-[0.625rem] text-(--ui-text-tertiary)')),
    block('collides', 'Collides — choose (' + g.collides.length + ')', collisions)
  ]})
}

// ---------------------------------------------------------------------------
// Untrusted entries and the render boundary
//
// A skin arriving from local storage or the backend is UNTRUSTED input. A card
// dereferences `scene.name.replace(...)` during render, so one entry with a
// missing or non-string name throws and React tears down the WHOLE picker — the
// user loses every card, not one. Two layers guard that:
//   1. splitUsableSkins rejects entries that cannot be drawn, keeping the rest;
//   2. SkinBoundary catches anything that still throws and offers a way on.
// ---------------------------------------------------------------------------

/** A name is usable only if it is a string with non-whitespace content. */
function hasUsableSkinName(value) {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * Split a mixed list into what can be drawn and what cannot. Never drops the
 * list for one bad entry: the usable skins are returned intact and the rejected
 * ones are handed back so the caller can say so.
 */
function splitUsableSkins(list) {
  const usable = []
  const unusable = []
  for (const item of Array.isArray(list) ? list : []) {
    if (item && typeof item === 'object' && hasUsableSkinName(item.name)) usable.push(item)
    else unusable.push(item)
  }
  return { usable, unusable }
}

/** The grid's scene list, pure: catalogue + imported + live + one synthesized
 *  card per backend row that has no card yet.
 *
 *  The backend listing is the source of every owned skin. A row whose name is
 *  already drawn by SKINS, IMPORTED_SKINS or a live `skin.changed` payload keeps
 *  that card; only a row with NO card is synthesized, so a name is never
 *  reported twice. Pure so the suite can drive the grid without a DOM. */
function paneSkinList(owned, live) {
  const known = new Set(SKINS.map(s => s && s.name))
  const imported = IMPORTED_SKINS.filter(s => !known.has(s.name))
  const liveScenes = (Array.isArray(live) ? live : [])
    .filter(s => s && !known.has(s.name) && !IMPORTED_SKINS.some(x => x.name === s.name))
  const liveNames = new Set(liveScenes.map(s => s.name))
  const backend = Object.values(owned || {})
    .filter(row => row && hasUsableSkinName(row.name) && !known.has(row.name)
      && !IMPORTED_SKINS.some(x => x.name === row.name) && !liveNames.has(row.name))
    .map(backendSceneFromRow)
  return splitUsableSkins([...imported, ...SKINS, ...liveScenes, ...backend])
}

/**
 * Last line of defence behind the validation above. If a card still throws
 * during render, React unmounts the whole tree by default; this keeps the page
 * alive and replaces only the gallery with an honest message and a way to carry
 * on. It reports the failure rather than swallowing it silently.
 */
class SkinBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { failed: false }
    this.reset = this.reset.bind(this)
  }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error) {
    host.notify({
      kind: 'warning',
      message: 'A theme could not be drawn: ' + (error && error.message ? error.message : error)
    })
  }

  reset() {
    this.setState({ failed: false })
  }

  render() {
    if (this.state.failed) {
      return jsxs('div', {
        className: 'flex flex-col items-center gap-2 p-6 text-center',
        children: [
          jsx('div', { className: 'text-[0.8125rem] text-(--ui-text-secondary)', children: 'This theme could not be drawn.' }),
          jsx('button', {
            type: 'button',
            onClick: this.reset,
            className: 'rounded border border-(--ui-stroke-secondary) px-2 py-0.5 text-[0.6875rem]',
            children: 'Try again'
          })
        ]
      })
    }
    return this.props.children
  }
}

function ThemePicker() {
  // The delivery callback is a hoisted function declaration below: the hook
  // registers it during render, but the host only invokes it after the render.
  const [active, setActive, live] = useActiveSkin(receiveDelivery)
  const desktopTheme = useDesktopThemeApi()
  const [q, setQ] = useState('')
  // One polite announcement channel for the pane. Written on DISCRETE events
  // only — never the preview countdown, which ticks four times a second.
  const [announcement, setAnnouncement] = useState('')
  const [applying, setApplying] = useState(null)
  const profile = useValue(host.state.profile) || 'default'
  // The provider publishes the rendered polarity; reading the attribute it paints
  // was a second copy of the same fact, kept in sync by an observer.
  const hostRenderedMode = (desktopTheme && desktopTheme.renderedMode) || ''
  const [mode, setMode] = useState(() => desktopModeFor(profile, hostRenderedMode))
  const [importMode, setImportMode] = useState('url')
  // Scope governs whether a pick is broadcast. Read per profile, so two profiles
  // on one Desktop can answer this differently.
  const [scope, setScope] = useState(() => readApplyScope(profile))
  useEffect(() => { setScope(readApplyScope(profile)) }, [profile])
  const changeScope = next => {
    if (next !== APPLY_SCOPE_LOCAL && next !== APPLY_SCOPE_EVERYWHERE) return
    writeApplyScope(profile, next)
    setScope(next)
    haptic('tap')
  }
  const [shape, setShape] = useState(() => readCardShape())
  const changeShape = next => {
    if (CARD_SHAPES.indexOf(next) < 0) return
    writeCardShape(next)
    setShape(next)
    haptic('tap')
  }
  const [size, setSize] = useState(() => readCardSize())
  const changeSize = next => {
    if (CARD_SIZES.indexOf(next) < 0) return
    writeCardSize(next)
    setSize(next)
    haptic('tap')
  }
  // Favourites: one list, written once, and both surfaces read it - the star on
  // the card and the rail beside the gallery. A refused write says so instead of
  // showing a shelf the next mount would drop.
  const [favorites, setFavorites] = useState(() => readFavorites())
  const toggleFavorite = scene => {
    if (!scene || !scene.name) return
    const next = toggleFavoriteName(favorites, scene.name)
    const starred = next.indexOf(scene.name) >= 0
    if (!writeFavorites(next)) {
      host.notify({ kind: 'error', message: 'Could not save your favourites' })
      return
    }
    setFavorites(next)
    haptic('tap')
    setAnnouncement((starred ? 'Starred ' : 'Unstarred ') + (scene.label || scene.name))
    host.notify({
      kind: 'info',
      message: (starred ? 'Starred ' : 'Unstarred ') + (scene.label || scene.name)
    })
  }
  const removeFavorite = scene => toggleFavorite(scene)
  const [groupMode, setGroupMode] = useState(() => readGroupMode())
  const changeGroupMode = next => {
    if (GROUP_MODES.indexOf(next) < 0) return
    writeGroupMode(next)
    setGroupMode(next)
    haptic('tap')
  }
  const [importRef, setImportRef] = useState('')
  // The pack chips and the category manager moved off the pane: two buttons open
  // them as modals, so the gallery keeps its height for the skins themselves.
  const [packsOpen, setPacksOpen] = useState(false)
  const [categoriesOpen, setCategoriesOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [importedTick, setImportedTick] = useState(0)
  const [owned, setOwned] = useState({})
  // Whether the Python half answered. The Desktop half still applies and
  // previews themes without it, but normalisation, gateway sync and the manage
  // actions cannot work, so the pane states that instead of hiding the buttons.
  const [backendReady, setBackendReady] = useState(hasGatewayBackend())
  const [managing, setManaging] = useState(null)
  // The editor's own state (§17): the override map (effective = override ??
  // authored), which scene is open, whether a write is in flight, and an epoch the
  // modal is keyed by so a Reset re-seeds its fields.
  const [overrides, setOverrides] = useState({})
  const [editing, setEditing] = useState(null)
  const [editorBusy, setEditorBusy] = useState(null)
  const [editorEpoch, setEditorEpoch] = useState(0)
  // The backend schema (§19.2 item 1), read once per session. Null means the
  // route was absent — the editor keeps its own defaults and says so quietly.
  const [schema, setSchema] = useState(null)
  const schemaNoted = useRef(false)
  // A refresh can outlive the pane that started it. Its late answers must not
  // write state on a dead view or repopulate the module-level gateway map.
  const ownedAlive = useRef(true)
  // E4 — the user's own categories. These are additive records the user creates;
  // they never edit the twelve measured shelves. `categories` is the list the
  // "by theme" lens renders as extra shelves, and the picker assigns a skin's
  // category field. An absent /categories route (older backend) leaves this
  // empty and the editor falls back to measured-only, same as packs.
  const [categories, setCategories] = useState([])

  // Stage 3 — the category lifecycle. Create has ONE field (the title): the id
  // is previewed from it and minted by the backend. `categoryError` is the field
  // complaint (a 409 adds no row), the `editing*` pair is the rename-in-place
  // row, `categoryRowError` keeps a failed rename's old title visible, and
  // `deletingCategory` is the confirm that names its cost.
  const [categoryTitle, setCategoryTitle] = useState('')
  const [categoryBusy, setCategoryBusy] = useState(false)
  const [categoryError, setCategoryError] = useState('')
  const [editingCategoryId, setEditingCategoryId] = useState(null)
  const [categoryEditTitle, setCategoryEditTitle] = useState('')
  const [categoryRowError, setCategoryRowError] = useState(null)
  const [deletingCategory, setDeletingCategory] = useState(null)

  // E3 — the pack surface. `packs` is the list the section renders; the import
  // flow is a small state machine: a paste box, a dry-run PREVIEW grouped by
  // status, per-collision choices, then a confirmed write. Nothing is written
  // until the user confirms.
  const [packs, setPacks] = useState([])
  const [packBusy, setPackBusy] = useState(false)
  const [packName, setPackName] = useState('')
  const [importOpen, setImportOpen] = useState(false)
  const [packText, setPackText] = useState('')
  const [packBundle, setPackBundle] = useState(null)
  const [packGroups, setPackGroups] = useState(null)
  const [packChoices, setPackChoices] = useState({})
  const [packConfirm, setPackConfirm] = useState(null)
  // Theme Packs (CHROMA-PACKS.md §8): profile-scoped enabled pack ids.
  const [enabledPacks, setEnabledPacks] = useState([])
  // E2 — the card's Duplicate action, in flight for one scene at a time.
  const [duplicating, setDuplicating] = useState(null)

  // Fetch /schema once on mount: modes and caps come from it, and a disagreement
  // between a role's primary key and the backend's palette keys is raised as a
  // drift alarm rather than swallowed. A missing route degrades gracefully — the
  // editor must never block on it.
  useEffect(() => {
    let alive = true
    fetchEditorSchema().then(next => {
      if (!alive) return
      if (!next) {
        // No backend, or a route that answered nothing useful. The editor has a
        // documented default pair and works without the schema. Say so ONCE as
        // an info note: a desktop-only install is not a broken backend, but the
        // ready-made notice should not stay unreachable (R5 F14).
        if (!schemaNoted.current) {
          schemaNoted.current = true
          host.notify(schemaMissingNotice())
        }
        return
      }
      setSchema(next)
      const drift = schemaDrift(EDITOR_ROLES, next.paletteKeys)
      const typoDrift = schemaTypoDrift(next.typography)
      const catDrift = schemaCategoryDrift(next.categories, THEME_CATEGORIES)
      if (typoDrift.length) {
        console.warn('Chroma editor typography schema drift: ' + typoDrift.length
          + ' font keys absent from GET /schema')
        host.notify(schemaTypoDriftNotice(typoDrift))
      }
      if (drift.length) {
        for (const item of drift) {
          console.warn('Chroma editor schema drift: role ' + item.role + ' writes ' + item.key
            + ', which GET /schema does not list')
        }
        host.notify(schemaDriftNotice(drift))
      }
      if (catDrift.length) {
        console.warn('Chroma editor schema category drift: ' + catDrift.length
          + ' built-in categories absent from GET /schema')
        host.notify(schemaCategoryDriftNotice(catDrift))
      }
    })
      // fetchEditorSchema is contractually non-throwing (it degrades to null), so
      // this is the last line of defence rather than error handling: an unhandled
      // rejection inside a mount effect surfaces only in the console, where a
      // shipped plugin's user will never look.
      .catch(() => {})
    return () => { alive = false }
  }, [])

  const modes = editorModes(schema)
  const caps = schemaCaps(schema)

  const refreshOwned = useCallback(async () => {
    if (!ownedAlive.current) return
    setBackendReady(hasGatewayBackend())
    try {
      const owned = await listOwnedSkins(ownedAlive)
      if (!ownedAlive.current) return
      setOwned(owned)
    } catch (e) {
      if (!ownedAlive.current) return
      // A backend that is not mounted is not worth shouting about, but it IS a
      // real limitation: the manage actions cannot work and an import cannot
      // mint a gateway skin. Track it so the pane can say so rather than hiding
      // the buttons and pretending everything is fine.
      setOwned({})
      setBackendReady(false)
    }
    // Overrides are a store of their own beside the skin index. A backend older
    // than the editor answers /skins and not /overrides, so this failure must be
    // read as "no overrides here" and must not re-flag the whole pane as
    // backend-less: the manage actions still work.
    try {
      const overrides = await listOverrides()
      if (!ownedAlive.current) return
      setOverrides(overrides)
    } catch (e) {
      if (ownedAlive.current) setOverrides({})
    }
    // Packs are the same story as overrides: an older backend answers /skins and
    // not /packs, which means "no packs here", never a backend-less pane.
    try {
      const packs = await listPacks()
      if (!ownedAlive.current) return
      setPacks(packs)
    } catch (e) {
      if (ownedAlive.current) setPacks([])
    }
    // Theme Packs persistence: load enabled pack ids from profile-scoped storage.
    if (!ownedAlive.current) return
    setEnabledPacks(readEnabledPacks())
    // Categories follow the same lenient read: an older backend answers /skins
    // and not /categories, so a failure means "no user categories here" and the
    // editor still renders the twelve measured shelves. A corrupt store makes a
    // WRITER fail loudly, never a silent reset — see the backend.
    try {
      const categories = await listCategories()
      if (!ownedAlive.current) return
      setCategories(categories)
    } catch (e) {
      if (ownedAlive.current) setCategories([])
    }
  }, [])

  useEffect(() => {
    ownedAlive.current = true
    refreshOwned()
    return () => { ownedAlive.current = false }
  }, [refreshOwned, importedTick])
  // One unseen list, one ack door; state, drain and revert callback live in helpers.
  const [unseen, setUnseen] = useUnseen()
  const deliveryContext = {
    profile, alive: ownedAlive, mode, setActive, api: desktopTheme,
    unseen, setUnseen, importedTick
  }
  useDeliveryDrain(deliveryContext)

  // Registered during render; the host invokes the delivery afterwards.
  async function receiveDelivery(payload) {
    await deliverLive(payload, deliveryContext)
  }

  const removeSkin = async (name) => {
    if (managing) return
    if (name === active) {
      host.notify({ kind: 'error', message: 'Switch to another theme before deleting this one' })
      return
    }
    setManaging(name)
    try {
      // A purely local import has no skin file for the backend to delete. Its
      // only record is ours, so forgetScene removes both the card and the boot
      // entry and no 404-producing DELETE is attempted.
      const row = owned && owned[name]
      const scene = allSkins.find(item => item && item.name === name) || knownSceneByName(name)
      const localOnly = !!(scene && (scene.themePickerSource === 'local' || scene.localOnly)) || !!(row && row.source === 'local')
      let result = null
      if (localOnly) {
        writeOverrideMirror(name, null)
      } else {
        // A card drawn from an UNINDEXED backend row can still be deleted, but
        // only with the explicit force the backend asks for: it cannot prove it
        // wrote that file. The confirm dialog says as much before this runs.
        result = await deleteOwnedSkin(name, active, !!(row && row.unindexed))
      }
      haptic('tap')
      // The backend half is gone (or never existed); drop the pane's own copies
      // so the card actually leaves the list instead of lingering as a scene
      // with no manage actions.
      forgetScene(name)
      await refreshOwned()
      if (!ownedAlive.current) return
      setImportedTick(n => n + 1)
      host.notify({
        kind: 'info',
        message: localOnly
          ? 'Removed local-only import ' + name + ' from this Desktop'
          : (result && result.deleted ? 'Deleted ' + name + ' (files kept in skins/.chroma/_trash/). Chroma has no in-app restore.' : 'Removed the record for ' + name)
      })
    } catch (e) {
      host.notify({ kind: 'error', message: 'Delete failed: ' + (e && e.message ? e.message : e) })
    } finally {
      setManaging(null)
    }
  }

  const renameSkin = async (name, target) => {
    const to = (target || '').trim().toLowerCase()
    if (!to || to === name || managing) return
    if (isUnindexedScene(allSkins.find(item => item && item.name === name) || null)) {
      host.notify({ kind: 'error', message: 'Rename failed: Chroma has no record of this skin. Fork it into a new skin instead.' })
      return
    }
    setManaging(name)
    try {
      const result = await renameOwnedSkin(name, to, active)
      const newName = (result && result.to) || to
      const wasActive = !!(result && result.wasActive) || isSceneActive(profile, name)
      const previousMode = activeModeForScene(profile, name) || mode
      // The backend moved the file; the pane's mirrors must move with it.
      // forgetScene (inside renameStoredScene) drops the old-name card AND its
      // boot-store record; the new record is persisted before re-registering.
      const moved = renameStoredScene(name, newName)
      // An override of the old name must not resurface as a phantom edit on a
      // different skin. Carry it to the new name when the backend did not.
      try {
        if (overrides[name]) writeOverrideMirror(newName, overrides[name])
        writeOverrideMirror(name, null)
      } catch (e) { }
      if (moved) rehandoffScene(moved, newName, profile, previousMode, desktopTheme)
      // Renaming the ACTIVE skin leaves the gateway holding a name that no longer
      // resolves. Repair our record and the live provider here (not on a reload).
      // Broadcast only under 'everywhere'; a local scope must not overwrite
      // another machine's choice.
      if (wasActive) {
        persistAppearance(newName, previousMode, profile)
        setActive(newName)
        handThemeToProvider(newName, previousMode, desktopTheme)
        if (readApplyScope(profile) === APPLY_SCOPE_EVERYWHERE) {
          try { await host.request('config.set', { key: 'skin', value: newName }) } catch (e) { }
        } else {
          host.notify({
            kind: 'info',
            message: 'Renamed. The CLI may still name "' + name + '"; set scope to Everywhere and re-apply to repair it.'
          })
        }
      }
      haptic('tap')
      await refreshOwned()
      if (!ownedAlive.current) return
      setImportedTick(n => n + 1)
      host.notify({ kind: 'info', message: 'Renamed to ' + newName })
    } catch (e) {
      host.notify({ kind: 'error', message: 'Rename failed: ' + (e && e.message ? e.message : e) })
    } finally {
      setManaging(null)
    }
  }

  const exportSkin = async (name) => {
    if (managing || exporting) return
    setExporting(true)
    try {
      const payload = await exportOwnedSkins(name)
      if (!ownedAlive.current) return
      const art = exportArtifact(payload)
      saveTextFile(art.filename, art.text)
      haptic('tap')
      host.notify({ kind: 'info', message: 'Exported ' + name + ' as ' + art.filename })
    } catch (e) {
      host.notify({ kind: 'error', message: 'Export failed: ' + (e && e.message ? e.message : e) })
    } finally {
      setExporting(false)
    }
  }

  const exportAllSkins = async () => {
    if (managing || exporting) return
    setExporting(true)
    try {
      const payload = await exportOwnedSkins('')
      if (!ownedAlive.current) return
      const art = exportArtifact(payload)
      saveTextFile(art.filename, art.text)
      haptic('tap')
      // The backend counts what it wrote under `count` and what it could not read
      // under `unreadable`. Naming both keeps the toast honest about its scope.
      const unreadable = payload && Array.isArray(payload.unreadable) ? payload.unreadable : []
      const counted = payload && Number.isFinite(payload.count) ? payload.count : 0
      host.notify({
        kind: 'info',
        message: 'Exported ' + counted + ' skins as ' + art.filename
          + (unreadable.length ? ' — ' + unreadable.length + ' unreadable' : '')
      })
    } catch (e) {
      host.notify({ kind: 'error', message: 'Export failed: ' + (e && e.message ? e.message : e) })
    } finally {
      setExporting(false)
    }
  }

  useEffect(() => { ensureImportedSkinsLoaded() }, [])

  useEffect(() => {
    setMode(desktopModeFor(profile, hostRenderedMode))
  }, [profile, hostRenderedMode])

  const { usable: allSkins, unusable: unusableSkins } = useMemo(() => paneSkinList(owned, live), [live, importedTick, owned])

  const announcedUnusable = useRef('')
  // A stored or backend entry with no usable name cannot be drawn. Say so once
  // per distinct set, not once per refresh: the array is rebuilt on every tick.
  useEffect(() => {
    if (!unusableSkins.length) return
    const signature = unusableSkins.length + ':' + unusableSkins
      .map(s => String(s && s.name)).sort().join(',')
    if (signature === announcedUnusable.current) return
    announcedUnusable.current = signature
    host.notify({
      kind: 'warning',
      message: unusableSkins.length + ' theme(s) could not be drawn and were skipped'
    })
  }, [unusableSkins])

  // A synthesized backend card has to be applicable the moment it appears, not
  // at the next boot: register() ran from the static catalogue only, so the
  // hand-off would refuse its own name and the provider would repaint the
  // previous skin. reRegisterSceneTheme is idempotent (same contribution id),
  // so a re-read is a refresh, never a duplicate.
  useEffect(() => {
    for (const scene of allSkins) {
      if (scene && scene.source === 'backend') {
        try { reRegisterSceneTheme(scene) } catch (e) { }
      }
    }
  }, [allSkins])

  const importTweakcn = async () => {
    const ref = importRef.trim()
    if (!ref || busy) return
    setBusy(true)
    try {
      const theme = (importMode === 'url')
        ? await fetchTweakcnTheme(ref)
        : await parseImportedTheme(ref)
      // The preset fetch and the backend import can both outlive this pane.
      // ownedAlive is the ref the mount effect re-arms and its cleanup clears,
      // so it is the same liveness signal every other post-await write uses.
      if (!ownedAlive.current) return
      if (CORE_DESKTOP_THEMES && CORE_DESKTOP_THEMES.has(theme.name)) throw new Error('refusing to shadow a built-in theme')
      persistTheme(theme)
      const scene = {
        name: theme.name,
        label: theme.label || theme.name,
        description: theme.description || 'Imported theme',
        modeSupport: sceneModeSupport(theme),
        palette: sceneModeSupport(theme),
        colors: theme.colors,
        lightColors: theme.colors,
        darkColors: theme.darkColors || theme.colors,
        typography: theme.typography,
        themePickerManaged: true,
        themePickerSource: theme.source || 'tweakcn'
      }
      if (!IMPORTED_SKINS.some(s => s.name === scene.name)) IMPORTED_SKINS.push(scene)
      // An import is a save with a different front door. Publish it to the host
      // registry and cache it for boot HERE, as the E1b save and the fork do:
      // without the registration, availableThemes never learns the name, the
      // hand-off is refused, and the provider repaints the previous skin — the
      // same revert the save path was fixed for.
      try {
        reRegisterSceneTheme(scene)
      } catch (e) { }
      // Mint the real gateway skin only if the Python half is mounted, and treat
      // a failure as exactly that: a local-only import, never a success. Swallow
      // nothing - the notice below is chosen from what actually happened.
      let minted = false
      let mintError = null
      try {
        await importThemeIntoSkins(theme.name, theme)
        minted = true
      } catch (e) {
        mintError = e
      }
      if (!ownedAlive.current) return
      haptic('tap')
      // An import is still an apply, so it obeys the scope too.
      if (readApplyScope(profile) === APPLY_SCOPE_EVERYWHERE) {
        try { await host.request('config.set', { key: 'skin', value: theme.name }) } catch (e) { }
      }
      if (!ownedAlive.current) return
      try { applyScene(scene, scene.modeSupport === 'dynamic' ? mode : scene.modeSupport, () => {}, desktopTheme) } catch (e) { }
      setImportedTick(n => n + 1)
      setImportRef('')
      host.notify(importOutcomeNotice(theme.label || theme.name, minted, mintError))
    } catch (e) {
      if (!ownedAlive.current) return
      host.notify({ kind: 'error', message: 'Import failed: ' + (e && e.message ? e.message : e) })
    } finally {
      setBusy(false)
    }
  }

  const filtered = useMemo(() => {
    const ql = q.trim().toLowerCase()
    return allSkins.filter(s => {
      const haystack = (s.name + ' ' + (s.label || '') + ' ' + (s.description || '')).toLowerCase()
      if (ql && !haystack.includes(ql)) return false
      return true
    })
  }, [allSkins, q])

  // One preview at a time, and exactly one authority for the revert: the timer
  // below. The countdown in the pill is display-only, so the revert still fires
  // if a previewing card is filtered away or scrolled out of the tree.
  const [preview, setPreview] = useState(null)
  const previewTimer = useRef(null)
  const themeApiRef = useRef(desktopTheme)
  themeApiRef.current = desktopTheme
  const revertPreview = useCallback(() => {
    const api = themeApiRef.current
    if (api && typeof api.clearThemePreview === 'function') {
      try { api.clearThemePreview() } catch (e) { }
    }
    setPreview(null)
    setAnnouncement('Preview ended.')
  }, [])
  const stopPreview = useCallback(() => {
    if (previewTimer.current) { clearTimeout(previewTimer.current); previewTimer.current = null }
    revertPreview()
  }, [revertPreview])
  const startPreview = useCallback(scene => {
    const api = themeApiRef.current
    if (!api || typeof api.previewTheme !== 'function') {
      // The pill was clicked; this Desktop has no host-side preview. Say so
      // instead of leaving a button that does nothing unexplained.
      const why = 'Preview is not available in this Desktop'
      host.notify({ kind: 'info', message: why })
      setAnnouncement(why)
      return
    }
    if (previewTimer.current) clearTimeout(previewTimer.current)
    const previewMode = scene.modeSupport === 'dynamic' ? mode : scene.modeSupport
    try { api.previewTheme(scene.name, previewMode === 'dark' ? 'dark' : 'light') } catch (e) { }
    setPreview({ name: scene.name, until: Date.now() + PREVIEW_MS })
    setAnnouncement('Previewing ' + (scene.label || scene.name) + '. It reverts in 10 seconds.')
    previewTimer.current = setTimeout(() => { previewTimer.current = null; revertPreview() }, PREVIEW_MS)
  }, [mode, revertPreview])
  // A preview left armed when the picker unmounts would strand the user on a
  // theme they never chose — the exact class of bug this plugin exists to stop.
  useEffect(() => () => {
    if (previewTimer.current) clearTimeout(previewTimer.current)
    const api = themeApiRef.current
    if (api && typeof api.clearThemePreview === 'function') { try { api.clearThemePreview() } catch (e) { } }
  }, [])

  const onApply = scene => {
    // Committing a theme while a preview is armed would leave the revert timer
    // to fire against the theme the user just chose. The preview is a HOST-SIDE
    // overlay, not just our countdown: tell the provider to drop it before the
    // apply, or the committed skin can be repainted over by the stale preview.
    if (previewTimer.current) { clearTimeout(previewTimer.current); previewTimer.current = null }
    try {
      const api = themeApiRef.current
      if (api && typeof api.clearThemePreview === 'function') api.clearThemePreview()
    } catch (e) { }
    setPreview(null)
    // Applying a delivered skin acknowledges it before the paint.
    markSeenIn(unseen, setUnseen, scene.name, profile)
    const nextMode = scene.modeSupport === 'dynamic' ? mode : scene.modeSupport
    setApplying(scene.name)
    try {
      applyScene(scene, nextMode, setActive, desktopTheme)
    } catch (e) {
      // A throwing host seam must not leave the pane busy with no explanation.
      host.notify({ kind: 'error', message: 'Apply failed: ' + (e && e.message ? e.message : e) })
    } finally {
      setApplying(null)
    }
  }

  const onModeChange = next => {
    if (next !== 'light' && next !== 'dark') return
    const previous = mode
    setMode(next)
    // The effective scene, so switching mode keeps an override in play (§17.1).
    const scene = applyOverride(allSkins.find(item => item.name === active) || null, overrides)
    if (!scene) {
      // Native themes (nous, github, catppuccin, ...) are deliberately NOT in
      // the embedded catalogue: there is no Chroma scene to apply, but Desktop
      // still owns their polarity. Hand the mode straight to the provider and
      // remember it in Chroma's own appearance record, so a restart keeps it.
      try {
        if (desktopTheme && typeof desktopTheme.setMode === 'function') desktopTheme.setMode(next)
      } catch (e) {
        setMode(previous)
        host.notify({ kind: 'error', message: 'Mode switch failed: ' + (e && e.message ? e.message : e) })
        return
      }
      persistAppearance(active || (desktopTheme && desktopTheme.themeName) || 'nous', next, profile)
      return
    }
    // applyScene resolves on the GATEWAY sync, which reports false for a local
    // scope or a gateway-less Desktop even when Desktop accepted the hand-off.
    // Track the actual setActive call (only made once the provider accepted the
    // scene) instead of treating that false as a refused mode switch.
    let hostApplied = false
    const markApplied = name => { hostApplied = true; setActive(name) }
    const reportFailure = e => {
      setMode(previous)
      host.notify({ kind: 'error', message: 'Mode switch failed: ' + (e && e.message ? e.message : e) })
    }
    try {
      // The second argument IS the rejection handler: applyScene resolves on the
      // gateway sync, and that promise can reject from a host call outside its own
      // catch. A rejected sync must roll the toggle back AND say why (R5 F11).
      Promise.resolve(applyScene(scene, next, markApplied, desktopTheme)).then(ok => {
        if (!ok && !hostApplied) setMode(previous)
      }, reportFailure)
    } catch (e) {
      reportFailure(e)
    }
  }

  // --- the editor's write path (§17) -----------------------------------------
  // Open on the AUTHORED scene: the modal resolves the effective palette itself,
  // so what it shows and what a save sends come from one place.
  const openEditor = scene => {
    if (!scene) return
    stopPreview()
    // Opening the editor also acknowledges the delivery.
    markSeenIn(unseen, setUnseen, scene.name, profile)
    setEditing({ name: scene.name })
  }
  const closeEditor = () => setEditing(null)

  // A restore rewrites the file, so refresh the catalogue and remount the draft.
  const restoreEditorSkin = editorRevertCallback({
    alive: ownedAlive, refreshOwned, setImportedTick, setEditing,
    setEditorEpoch, setEditorBusy, setAnnouncement
  })

  const saveEditor = async (name, palettes) => {
    if (editorBusy) return false
    setEditorBusy('save')
    // One button, two doors, chosen by OWNERSHIP (§3, §19.3): an owned skin is
    // rewritten in place through PUT /skins/{name}; a built-in goes through
    // PUT /overrides/{scene}. The name never decides the door.
    const isOwned = !!owned[name]
    try {
      if (isOwned) {
        const saved = await putSkin(name, palettes)
        // Read the list back rather than trusting the local draft — the same
        // discipline the override save uses. The file may have been normalised.
        try {
          setOwned(await listOwnedSkins())
        } catch (readError) {
          // Keep the prior list; the write itself succeeded.
        }
        // Fold the backend's own read-back into the pane's scene and re-seed the
        // editor, so a successful save clears the dirty state against what was
        // actually written rather than leaving the draft disagreeing with a
        // stale scene.
        foldSavedSkin(name, saved)
        // The saved scene has to reach the provider NOW, not at the next boot:
        // register() ran from the static catalogue only, so this name may have
        // been absent from the host's live theme list — and the hand-off below
        // then refused it, letting the persisted theme repaint over the pick.
        // Best-effort: a registration failure must not fail a save that already
        // landed on disk.
        rehandoffScene(knownSceneByName(name), name, profile, mode, desktopTheme)
        setImportedTick(n => n + 1)
        setEditorEpoch(n => n + 1)
        haptic('tap')
        host.notify({
          kind: 'success',
          title: 'Skin saved',
          message: (name.replace(/-/g, ' ')) + ' was rewritten in place',
          detail: 'Your own skin file was updated. There is no shipped palette to reset.'
        })
        return true
      }
      await putOverride(name, palettes)
      // Read the store back rather than echoing the payload: what is now in
      // force is what the backend holds, not what we sent (it may normalise).
      let effectiveOverride = { light: palettes.light, dark: palettes.dark, typography: palettes.typography }
      try {
        const store = await listOverrides()
        setOverrides(store)
        if (store && store[name]) effectiveOverride = store[name]
      } catch (readError) {
        setOverrides(prev => safeMerge(prev, { [name]: { light: palettes.light, dark: palettes.dark } }))
      }
      // Mirror for the next boot: register() reads this synchronously, and
      // Desktop's own boot cache gets the resolved theme so the selected skin
      // already carries the edit before the plugin runs.
      writeOverrideMirror(name, effectiveOverride)
      // Imported skins are editable too: resolve from the pane's FULL scene
      // list (SKINS + IMPORTED_SKINS), not the shipped catalogue alone. With
      // SKINS.find an imported skin's save repainted the card but not the live
      // surface -- the whole block below was skipped.
      const authoredScene = knownSceneByName(name)
      if (authoredScene) {
        const resolvedScene = applyOverride(authoredScene, { [name]: effectiveOverride })
        // A colour or font edit must reach the live registry too, for the same
        // reason an owned save does. Best-effort: the write already succeeded.
        rehandoffScene(resolvedScene, name, profile, mode, desktopTheme)
      }
      haptic('tap')
      host.notify({
        kind: 'success',
        title: 'Override saved',
        message: (name.replace(/-/g, ' ')) + ' now uses your colours',
        detail: 'Reset in the editor puts the shipped palette back. The catalogue itself is untouched.'
      })
      return true
    } catch (e) {
      // A failed write changes nothing: the draft stays dirty and the notice says
      // what actually happened and WHICH door failed (a 404 means "restart
      // Hermes", not "broken").
      host.notify(overrideFailureNotice(e, 'save', isOwned ? 'skin' : 'override'))
      return false
    } finally {
      setEditorBusy(null)
    }
  }

  const resetEditor = async (name) => {
    if (editorBusy) return false
    setEditorBusy('reset')
    try {
      await dropOverride(name)
      try {
        setOverrides(await listOverrides())
      } catch (readError) {
        setOverrides(prev => {
          const next = safeMerge(prev)
          delete next[name]
          return next
        })
      }
      // Clear the boot mirror with the backend, so the next start resolves the
      // shipped palette rather than the edit just withdrawn.
      writeOverrideMirror(name, null)
      // The mirror is cleared, but the LIVE surface still holds the overridden
      // palette handed off at save time. Re-publish the authored (unoverridden)
      // scene and re-hand it off so Reset repaints immediately, not at next
      // boot. knownSceneByName covers imported skins as well as built-ins.
      rehandoffScene(knownSceneByName(name), name, profile, mode, desktopTheme)
      // The fields are seeded from the effective palette, so they have to be
      // re-seeded: the modal is keyed by this epoch and remounts.
      setEditorEpoch(n => n + 1)
      haptic('tap')
      host.notify({
        kind: 'info',
        title: 'Override reset',
        message: (name.replace(/-/g, ' ')) + ' is back to the palette it shipped with',
        detail: 'Nothing else about the skin changed.'
      })
      return true
    } catch (e) {
      host.notify(overrideFailureNotice(e, 'reset'))
      return false
    } finally {
      setEditorBusy(null)
    }
  }

  // --- the fork (§18.3, E2) --------------------------------------------------
  // After a successful duplicate the skin is OWNED, so the pane folds it in the
  // same way the E1b in-place save does (foldSavedSkin + a re-read): the card
  // list picks it up, there is no phantom card, and no reload is needed.
  const foldDuplicate = async (name, light, dark, typography) => {
    foldSavedSkin(name, { light: light, dark: dark, typography: typography })
    try { setOwned(await listOwnedSkins()) } catch (e) { }
    setImportedTick(n => n + 1)
    // A fork exists for this session from the moment it is written. Publish its
    // theme here; foldSavedSkin above already cached the resolved scene for
    // boot, so the fork is also there at the next start. Without both halves the
    // first apply has no registration to hand off to and the provider repaints
    // the previous skin. Best-effort, like every boot write.
    try {
      const madeScene = knownSceneByName(name)
      if (madeScene) {
        reRegisterSceneTheme(madeScene)
      }
    } catch (e) { }
  }

  const duplicateCard = async (scene) => {
    if (!scene || duplicating) return
    // The scene the CARD holds is already the EFFECTIVE palette (groupCards
    // layered the override), so a built-in's duplicate forks override ?? authored.
    const draftRoles = {
      light: draftForScene(scene, 'light'),
      dark: draftForScene(scene, 'dark'),
      typography: scene.typography || {}
    }
    const body = duplicateBody(draftRoles, duplicateSlug(scene.name), '', modes, scene)
    setDuplicating(scene.name)
    try {
      const result = await duplicateSkin(body.to, body.label, body.light, body.dark, body.typography)
      const made = duplicateResultName(result, body.to)
      await foldDuplicate(made, body.light, body.dark, body.typography)
      haptic('tap')
      host.notify({
        kind: 'success',
        title: 'Skin duplicated',
        message: made + ' is now a skin you own',
        detail: 'The source palette was not touched. Edit the copy freely.'
      })
    } catch (e) {
      const failure = duplicateFailure(e)
      host.notify(failure.notice)
      // A collision never auto-suffixes: open the editor so the user picks the
      // name there, with the collision on the field.
      if (failure.kind === 'collision') openEditor(scene)
    } finally {
      setDuplicating(null)
    }
  }

  /** The editor's fork: the same writer, but the NAME comes from the modal's own
   *  prompt and the RESULT is handed back, so a 409 lands on the field rather
   *  than in a thrown crash. */
  const duplicateFromEditor = async (body) => {
    if (editorBusy) return { ok: false, failure: duplicateFailure({ message: 'a write is already in flight' }) }
    setEditorBusy('fork')
    try {
      const result = await duplicateSkin(body.to, body.label, body.light, body.dark, body.typography)
      const made = duplicateResultName(result, body.to)
      await foldDuplicate(made, body.light, body.dark, body.typography)
      haptic('tap')
      host.notify({
        kind: 'success',
        title: 'Saved as a new skin',
        message: made + ' is yours now',
        detail: 'The source theme was not touched.'
      })
      return { ok: true, name: made }
    } catch (e) {
      const failure = duplicateFailure(e)
      if (failure.kind !== 'collision') host.notify(failure.notice)
      return { ok: false, failure: failure }
    } finally {
      setEditorBusy(null)
    }
  }

  // --- packs (E3) ------------------------------------------------------------
  const exportPackFromFilter = async () => {
    if (packBusy) return
    // A pack must hold what the user can see AND what the backend can look up.
    // POST /packs/export calls _owned_record for every member, so a catalogue
    // name (the default filter's whole contents) would 404 on the first one.
    const members = visibleSkins.map(s => s.name).filter(name => !!(owned && owned[name]))
    const body = packExportBody(packName || slug(q) || 'chroma-pack', members, '')
    if (!isSlug(body.name)) {
      host.notify({ kind: 'error', message: 'Pack name "' + body.name + '" is not a slug — lowercase letters, digits and dashes' })
      return
    }
    if (!body.members.length) {
      host.notify({ kind: 'error', message: 'No owned skins in the current filter to pack' })
      return
    }
    setPackBusy(true)
    try {
      const bundle = await requestPackExport(body.name, body.members, body.author)
      if (!ownedAlive.current) return
      const art = packArtifact(bundle)
      saveTextFile(art.filename, art.text)
      haptic('tap')
      await refreshOwned()
      if (!ownedAlive.current) return
      host.notify({ kind: 'success', title: 'Pack exported', message: 'Saved ' + art.filename, detail: body.members.length + ' skin(s) travelled with it.' })
    } catch (e) {
      host.notify({ kind: 'error', message: 'Export failed: ' + (e && e.message ? e.message : e) })
    } finally {
      setPackBusy(false)
    }
  }

  const previewPackImport = async () => {
    if (packBusy) return
    const parsed = parsePackBundle(packText)
    if (!parsed.ok) {
      setPackBundle(null)
      setPackGroups(null)
      host.notify({ kind: 'error', title: 'That is not a Chroma pack', message: parsed.error })
      return
    }
    setPackBusy(true)
    try {
      const preview = await requestPackImport(parsed.bundle, true)
      if (!ownedAlive.current) return
      const plan = groupImportPlan(preview)
      setPackBundle(parsed.bundle)
      setPackGroups(plan)
      setPackChoices(plan.choices)
      setAnnouncement(plan.collides.length
        ? (plan.collides.length + ' name collision(s): ' + plan.collides.map(r => r.name).join(', ') + '. Rename or skip each before confirming.')
        : ('Ready to import ' + plan.new.length + ' skin(s); ' + plan.identical.length + ' already identical.'))
    } catch (e) {
      setPackBundle(null)
      setPackGroups(null)
      host.notify({ kind: 'error', message: 'Preview failed: ' + (e && e.message ? e.message : e) })
    } finally {
      setPackBusy(false)
    }
  }

  const chooseCollision = (name, choice) => setPackChoices(prev => safeMerge(prev, { [name]: choice }))

  const confirmPackImport = async () => {
    if (packBusy || !packBundle) return
    setPackBusy(true)
    setAnnouncement('Importing the pack.')
    try {
      const applied = applyPackChoices(packBundle, packChoices)
      const result = await requestPackImport(applied.bundle, false)
      if (!ownedAlive.current) return
      haptic('tap')
      // Stage 3: a pack that wanted to retitle a user category is reported ONCE,
      // by both titles. The backend kept the user's title; nothing is overwritten.
      const changed = categoryConflictNotice(result && result.category_conflicts)
      setAnnouncement(changed ? changed.title : packImportNotice(result).title)
      setPackBundle(null)
      setPackGroups(null)
      setPackChoices({})
      setPackText('')
      setImportOpen(false)
      await refreshOwned()
      if (!ownedAlive.current) return
      host.notify(packImportNotice(result))
      if (changed) host.notify(changed)
    } catch (e) {
      host.notify({ kind: 'error', message: 'Import failed: ' + (e && e.message ? e.message : e) })
    } finally {
      setPackBusy(false)
    }
  }

  const exportPack = async (pack) => {
    if (packBusy || !pack) return
    const name = pack.name || pack.slug
    const members = Array.isArray(pack.members) ? pack.members : []
    if (!members.length) {
      host.notify({ kind: 'error', message: 'That pack has no members to export' })
      return
    }
    setPackBusy(true)
    try {
      const bundle = await requestPackExport(name, members, pack.author || '')
      if (!ownedAlive.current) return
      const art = packArtifact(bundle)
      saveTextFile(art.filename, art.text)
      haptic('tap')
      host.notify({ kind: 'success', title: 'Pack exported', message: 'Saved ' + art.filename, detail: members.length + ' skin(s) travelled with it.' })
    } catch (e) {
      host.notify({ kind: 'error', message: 'Export failed: ' + (e && e.message ? e.message : e) })
    } finally {
      setPackBusy(false)
    }
  }

  const askDeletePack = pack => setPackConfirm({ pack: pack, withSkins: false })
  const cancelDeletePack = () => setPackConfirm(null)
  const confirmDeletePack = async () => {
    if (packBusy || !packConfirm) return
    const pack = packConfirm.pack
    const slugName = pack.slug || slug(pack.name)
    const withSkins = packConfirm.withSkins
    setPackBusy(true)
    try {
      const result = await dropPack(slugName, withSkins)
      if (!ownedAlive.current) return
      const removed = result && Array.isArray(result.removedSkins) ? result.removedSkins.length : 0
      setPackConfirm(null)
      await refreshOwned()
      if (!ownedAlive.current) return
      haptic('tap')
      host.notify({
        kind: 'info',
        title: 'Pack deleted',
        message: withSkins ? ('Removed ' + slugName + ' and ' + removed + ' skin(s)') : ('Removed the ' + slugName + ' record'),
        detail: withSkins ? 'Only skins Chroma owns that still exist move to skins/.chroma/_trash/; Chroma has no in-app restore.' : 'The skins themselves were left untouched.'
      })
    } catch (e) {
      host.notify({ kind: 'error', message: 'Delete failed: ' + (e && e.message ? e.message : e) })
    } finally {
      setPackBusy(false)
    }
  }

  // Stage 3 — the category lifecycle. Create posts a TITLE only; rename PATCHes
  // the title with the immutable id in the path; reorder PUTs the FULL id list;
  // delete is behind a confirm naming the skins that fall back. A failure keeps
  // the old local value and says so — no write is assumed to have landed.
  const handleCreateCategory = async () => {
    if (categoryBusy) return
    const title = (categoryTitle || '').trim()
    if (!title) {
      setCategoryError('Give the category a title')
      return
    }
    setCategoryError('')
    setCategoryBusy(true)
    try {
      const made = await createCategory(title)
      if (!ownedAlive.current) return
      setCategoryTitle('')
      haptic('tap')
      await refreshOwned()
      if (!ownedAlive.current) return
      host.notify({
        kind: 'success',
        title: 'Category created',
        message: 'Created ' + (made && made.title ? made.title : title),
        detail: 'Id: ' + categorySlug(title) + '. File skins under it from a card.'
      })
    } catch (e) {
      const failure = categoryCreateFailure(e)
      // The complaint sits beside the field, not only in a toast; no row is added.
      setCategoryError(failure.message)
      host.notify(failure.notice)
    } finally {
      setCategoryBusy(false)
    }
  }

  const startCategoryEdit = (id) => {
    const row = categories.find(cat => cat && cat.id === id)
    if (!row) return
    setCategoryRowError(null)
    setCategoryEditTitle(row.title || id)
    setEditingCategoryId(id)
  }
  const cancelCategoryEdit = () => { setEditingCategoryId(null); setCategoryRowError(null) }

  const commitCategoryRename = async (id, draft) => {
    if (categoryBusy || !id) return
    const title = (draft || '').trim()
    if (!title) {
      setCategoryRowError({ id, message: 'Give the category a title' })
      return
    }
    setCategoryBusy(true)
    setCategoryRowError(null)
    try {
      await renameCategory(id, title)
      if (!ownedAlive.current) return
      setEditingCategoryId(null)
      haptic('tap')
      await refreshOwned()
      if (!ownedAlive.current) return
      host.notify({
        kind: 'info',
        title: 'Category renamed',
        message: 'Title is now ' + title + '. The id ' + id + ' did not change.'
      })
    } catch (e) {
      // The local list is untouched: the old title stays on the row, and the
      // reason is named there rather than hidden in a toast.
      setEditingCategoryId(null)
      setCategoryRowError({
        id,
        message: 'Rename failed: ' + (e && e.message ? e.message : e) + '. The old title was kept.'
      })
    } finally {
      setCategoryBusy(false)
    }
  }

  const moveCategory = async (id, direction) => {
    if (categoryBusy) return
    setCategoryBusy(true)
    try {
      const result = await commitCategoryMove(categories, id, direction, setCategories, refreshOwned)
      if (!ownedAlive.current) return
      if (result.error) {
        host.notify({
          kind: 'error', title: 'Reorder failed',
          message: 'The old order was restored. ' + (result.error.message || result.error)
        })
      } else if (result.moved) {
        haptic('tap')
      }
    } finally {
      setCategoryBusy(false)
    }
  }

  const requestDeleteCategory = (id) => {
    if (categoryBusy) return
    const row = categories.find(cat => cat && cat.id === id)
    if (!row) return
    // No new route: the count comes from the skins the pane already holds.
    setDeletingCategory({
      id, title: row.title || id,
      count: categorySkinCount(allSkins, categories, id)
    })
  }
  const cancelDeleteCategory = () => setDeletingCategory(null)

  const confirmDeleteCategory = async () => {
    const target = deletingCategory
    if (!target || categoryBusy) return
    setCategoryBusy(true)
    try {
      await deleteCategory(target.id)
      if (!ownedAlive.current) return
      setDeletingCategory(null)
      haptic('tap')
      await refreshOwned()
      if (!ownedAlive.current) return
      host.notify({
        kind: 'info',
        title: 'Category deleted',
        message: 'Removed ' + target.id + '.',
        detail: target.count + (target.count === 1 ? ' skin falls' : ' skins fall')
          + ' back to its measured shelf; no skin file changed.'
      })
    } catch (e) {
      host.notify({ kind: 'error', message: 'Delete failed: ' + (e && e.message ? e.message : e) })
    } finally {
      setCategoryBusy(false)
    }
  }

  const assignSkinCategory = async (name, category) => {
    if (!name) return
    setManaging(name)
    try {
      await putSkinCategory(name, category)
      if (!ownedAlive.current) return
      haptic('tap')
      await refreshOwned()
      if (!ownedAlive.current) return
      host.notify({
        kind: 'info',
        message: category
          ? ('Filed ' + name + ' under ' + category)
          : ('Reset ' + name + ' to its measured shelf')
      })
    } catch (e) {
      host.notify({ kind: 'error', message: 'Category assignment failed: ' + (e && e.message ? e.message : e) })
    } finally {
      setManaging(null)
    }
  }

  // Cards. A grid with auto-fill adapts to a resized window without a second
  // calculation -- the aspect ratio carries the look, not the width. The target
  // width is fixed, so a wide window shows MORE cards rather than four enormous
  // ones.
  const gap = 10
  const cardMin = cardMinFor(shape, size)
  // Groups are cut from the AUTHORED list, then each card is handed its effective
  // palette (§17.3.2): the shelf must not move when a scene is recoloured.
  // Theme Packs filter. Core is the default shelf: the pane opens on the thirty
  // core skins, and enabling a pack adds that pack (filterByPacks owns the rule).
  const packsAvailable = SKINS.some(scene => scene && scene.pack)
  const visibleSkins = filterByPacks(filtered, enabledPacks)
  const groups = groupCards(visibleSkins, overrides, groupMode, categories)
  // Cards carry their own mark; the header covers deliveries filtered off screen.
  const headerUnseen = headerUnseenName(unseen, visibleSkins)
  // The pack chips are built from the catalogue, so a new pack appears by itself.
  const packIds = Array.from(new Set(SKINS.map(scene => scene && scene.pack).filter(p => p && p !== 'core')))
  const packTotals = {}
  for (const scene of SKINS) {
    const id = (scene && scene.pack) || 'core'
    packTotals[id] = (packTotals[id] || 0) + 1
  }
  const hiddenByPacks = Math.max(0, filtered.length - visibleSkins.length)
  // GET /export walks the provenance index, not the skins directory. An
  // unindexed row is a card the pane can draw but the backend cannot export, so
  // the button counts indexed rows only — never the catalogue or the orphans.
  const indexedOwnedCount = Object.values(owned || {}).filter(row => row && !row.unindexed).length
  const togglePack = (pack) => {
    setEnabledPacks(prev => togglePackChoice(prev, pack))
  }
  const activeScene = applyOverride(allSkins.find(scene => scene.name === active) || null, overrides)
  const activeColors = activeScene && ((mode === 'dark' ? activeScene.darkColors : activeScene.lightColors) || activeScene.colors)
  const editingScene = editing ? (allSkins.find(scene => scene.name === editing.name) || null) : null

  // The dialog surface is the skin the pane is showing, so a modal can never
  // come up on a colour that resolves to nothing.
  const modalSurface = sheetSurface(editingScene || activeScene || SKINS[0], mode)

  // Pack management was a block in the manage panel that sat in the pane even
  // with nothing in it. It is a dialog's job now: the Theme packs modal owns it,
  // behind a Manage button, and the gallery keeps the whole pane for skins.
  const packManagerNode =           jsxs('div', { key: 'packs', className: PACK_SECTION_CLASS, children: [
      jsxs('div', { key: 'head', className: 'flex flex-wrap items-center justify-between gap-2', children: [
        jsxs('div', { className: 'flex items-center gap-2', children: [
          jsx('span', { className: 'text-[0.6875rem] font-semibold uppercase tracking-wide text-(--ui-text-tertiary)', children: 'Packs' }),
          jsx(Badge, { variant: 'muted', children: packCountLabel(packs) })
        ]}),
        jsxs('div', { className: 'flex min-w-0 items-center gap-1', children: [
          jsx('input', {
            type: 'text',
            value: packName,
            placeholder: 'pack name',
            title: 'Name for the pack you save from the current filter (a slug)',
            'aria-label': 'Pack name',
            onChange: e => setPackName(e && e.target ? e.target.value : ''),
            className: 'h-6 w-28 rounded border border-(--ui-stroke-secondary) bg-(--ui-bg-secondary) px-1 font-mono text-[0.625rem]'
          }),
          jsx('button', {
            type: 'button',
            disabled: packBusy,
            onClick: exportPackFromFilter,
            title: 'Save the owned skins in the current filter as a pack bundle',
            className: MANAGE_BUTTON_CLASS,
            children: packBusy ? 'Working…' : 'Save filter as pack'
          }),
          jsx('button', {
            type: 'button',
            onClick: () => setImportOpen(v => !v),
            className: MANAGE_BUTTON_CLASS,
            children: importOpen ? 'Close import' : 'Import pack'
          })
        ]})
      ]}),
      jsx(PackList, { packs, busy: packBusy, onExport: exportPack, onDelete: askDeletePack }),
      importOpen
        ? jsxs('div', { key: 'import', className: 'flex flex-col gap-1', children: [
            jsx('textarea', {
              className: 'rounded border border-(--ui-stroke-secondary) bg-(--ui-bg-secondary) px-2 py-1 font-mono text-[0.6875rem]',
              rows: 4,
              placeholder: 'Paste a Chroma pack bundle (JSON) here',
              'aria-label': 'Pack bundle',
              value: packText,
              onChange: e => setPackText(e && e.target ? e.target.value : '')
            }),
            jsxs('div', { className: 'flex flex-wrap items-center gap-1', children: [
              jsx('button', {
                type: 'button',
                disabled: packBusy || !packText.trim(),
                onClick: previewPackImport,
                title: 'Check what this bundle would do — nothing is written yet',
                className: MANAGE_BUTTON_CLASS,
                children: packBusy ? 'Checking…' : 'Preview import'
              }),
              packGroups
                ? jsx('button', {
                    type: 'button',
                    disabled: packBusy,
                    onClick: confirmPackImport,
                    className: EDITOR_SAVE_CLASS,
                    style: EDITOR_SAVE_STYLE,
                    children: packBusy ? 'Importing…' : 'Confirm import'
                  })
                : null,
              packGroups
                ? jsx('button', {
                    type: 'button',
                    onClick: () => { setPackGroups(null); setPackBundle(null); setPackChoices({}) },
                    className: MANAGE_BUTTON_CLASS,
                    children: 'Cancel'
                  })
                : null
            ]}),
            packGroups ? jsx(PackImportPreview, { groups: packGroups, choices: packChoices, onChoice: chooseCollision }) : null,
            packGroups ? jsx('div', { className: 'text-[0.5625rem] text-(--ui-text-tertiary)', children: 'Nothing is written until you confirm. A collision you leave as a rename is written under that new name; a skipped one is left alone.' }) : null
          ]})
        : null,
      packConfirm
        ? jsxs('div', { key: 'confirm', className: 'flex flex-col gap-1 rounded border p-2', style: { borderColor: 'var(--ui-error)' }, children: [
            jsx('div', { className: 'text-[0.625rem]', style: { color: 'var(--ui-error)' }, children: packDeleteNotice(packConfirm.pack, packConfirm.withSkins).title }),
            jsx('div', { className: 'text-[0.5625rem] text-(--ui-text-tertiary)', children: packDeleteNotice(packConfirm.pack, packConfirm.withSkins).message }),
            jsxs('div', { className: 'flex flex-wrap items-center gap-2', children: [
              jsx('label', { className: 'flex items-center gap-1 text-[0.5625rem] text-(--ui-text-secondary)', children: [
                jsx('input', {
                  type: 'checkbox',
                  checked: !!packConfirm.withSkins,
                  onChange: e => setPackConfirm(prev => prev ? safeMerge(prev, { withSkins: !!(e && e.target && e.target.checked) }) : prev)
                }),
                'and the skins it names'
              ]}),
              jsx('button', {
                type: 'button',
                disabled: packBusy,
                onClick: confirmDeletePack,
                className: 'shrink-0 rounded border px-1 py-0.5 text-[0.625rem]',
                style: { borderColor: 'var(--ui-error)', color: 'var(--ui-error)' },
                children: packBusy ? 'Deleting…' : packDeleteNotice(packConfirm.pack, packConfirm.withSkins).confirm
              }),
              jsx('button', { type: 'button', onClick: cancelDeletePack, className: MANAGE_BUTTON_CLASS, children: 'Cancel' })
            ]})
          ]})
        : null
    ]})

  return jsxs('div', {
    className: 'flex h-full min-h-0 flex-col',
    children: [
      // The pane's polite announcement channel. Discrete events only; the preview
      // countdown never writes here.
      jsx('div', { key: 'live', className: 'sr-only', 'aria-live': 'polite', role: 'status', children: announcement }),
      jsxs('div', {
        className: 'flex flex-col gap-2 border-b border-(--ui-stroke-secondary) p-3',
        children: [
          jsxs('div', {
            className: 'flex items-center justify-between gap-2',
            children: [
              jsxs('div', { className: 'flex items-baseline gap-1.5', children: [
                jsx('div', { key: 'n', className: 'text-sm font-semibold', children: 'Chroma' }),
                // Which build is on screen. A field report can then name it
                // instead of us inferring it from symptoms.
                jsx('span', { key: 'v', title: 'Loaded build', className: 'rounded border border-(--ui-stroke-secondary) px-1 text-[0.5625rem] text-(--ui-text-tertiary)', children: BUILD_STAMP })
              ]}),
              jsxs('div', {
                className: 'flex min-w-0 items-center gap-1.5',
                children: [
                  active
                    ? jsxs('span', {
                        className: 'flex min-w-0 items-center gap-1 rounded-full border border-(--ui-stroke-secondary) px-2 py-0.5',
                        children: [
                          jsx('span', {
                            'aria-hidden': 'true',
                            className: 'h-2 w-2 shrink-0 rounded-full',
                            style: { backgroundColor: activeColors?.ui_accent || activeColors?.banner_accent || 'var(--ui-accent)' }
                          }),
                          jsx('span', { className: 'truncate text-[0.6875rem] text-(--ui-text-secondary)', children: activeScene?.label || active.replace(/-/g, ' ') })
                        ]
                      })
                    : null,
                  jsx('button', {
                    type: 'button',
                    onClick: exportAllSkins,
                    disabled: exporting || indexedOwnedCount === 0,
                    title: 'Save the ' + indexedOwnedCount + ' indexed skin(s) Chroma owns as one hand-editable bundle',
                    className: 'rounded border border-(--ui-stroke-secondary) px-1.5 py-0.5 text-[0.625rem] disabled:opacity-50',
                    children: exporting ? 'Exporting…' : 'Export all'
                  }),
                  jsx(Badge, { variant: 'muted', title: 'Skins shown', children: `${visibleSkins.length}` }),
                  headerUnseen ? jsx(UnseenMark, { name: headerUnseen }) : null
                ]
              })
            ]
          }),
          jsx(SearchField, {
            placeholder: 'Search skins…',
            value: q,
            onChange: v => setQ(typeof v === 'string' ? v : '')
          }),
          // One line, not four. The settings stack was eating the pane, so the
          // lens switch, mode, shape, size and scope share a single row that
          // wraps only when the window is genuinely too narrow for them.
          jsx('div', {
            className: 'flex flex-wrap items-center gap-2',
            children: [
              jsx(Select, {
                value: groupMode,
                onValueChange: changeGroupMode,
                children: [
                  jsx(SelectTrigger, {
                    className: 'h-7 text-[0.6875rem]',
                    // `w-[7.5rem]` is an arbitrary value the host never generated.
                    style: { width: '7.5rem' },
                    title: 'Group the gallery by skin, or by colour family',
                    'aria-label': 'Group gallery by',
                    children: jsx(SelectValue, {})
                  }),
                  jsxs(SelectContent, {
                    children: [
                      jsx(SelectItem, { value: 'scene', children: 'By skin' }),
                      jsx(SelectItem, { value: 'theme', children: 'By colour family' }),
                      jsx(SelectItem, { value: 'pack', children: 'By theme pack' })
                    ]
                  })
                ]
              }),
              packsAvailable ? jsx('button', {
                type: 'button',
                onClick: () => setPacksOpen(true),
                title: 'Choose which theme packs the gallery shows',
                className: MANAGE_BUTTON_CLASS + ' h-7 px-2 text-[0.6875rem]',
                children: 'Theme packs' + (enabledPacks.length ? ' · ' + enabledPacks.length : '')
              }) : null,
              jsx('button', {
                type: 'button',
                onClick: () => setCategoriesOpen(true),
                title: 'Your own category shelves',
                className: MANAGE_BUTTON_CLASS + ' h-7 px-2 text-[0.6875rem]',
                children: 'Categories'
              }),
              // Word labels, not glyphs: `☾`/`□` are meaningless to a screen
              // reader and are not in every font. Each control sits in a labelled
              // `group` because the host SegmentedControl exposes no group prop.
              jsx('div', {
                role: 'group',
                'aria-label': 'Preview mode',
                title: 'Preview in dark or light mode',
                children: jsx(SegmentedControl, {
                  options: [
                    { id: 'dark', label: 'Dark' },
                    { id: 'light', label: 'Light' }
                  ],
                  value: mode,
                  onChange: onModeChange
                })
              }),
              jsx('div', {
                role: 'group',
                'aria-label': 'Card shape',
                title: 'Card shape: squares, rectangles or circles',
                children: jsx(SegmentedControl, {
                  options: [
                    { id: 'square', label: 'Square' },
                    { id: 'rectangle', label: 'Rectangle' },
                    { id: 'circle', label: 'Circle' }
                  ],
                  value: shape,
                  onChange: changeShape
                })
              }),
              jsx('div', {
                role: 'group',
                'aria-label': 'Card size',
                title: 'Card size: small, medium or large',
                children: jsx(SegmentedControl, {
                  options: [
                    { id: 'sm', label: 'Small' },
                    { id: 'md', label: 'Medium' },
                    { id: 'lg', label: 'Large' }
                  ],
                  value: size,
                  onChange: changeSize
                })
              }),
              jsx('div', {
                role: 'group',
                'aria-label': 'Apply scope',
                children: jsx(SegmentedControl, {
                  // The scope is a first-class control, not a setting buried elsewhere:
                  // it decides whether a pick reaches the CLI, and the badges below
                  // change meaning with it.
                  options: [
                    { id: APPLY_SCOPE_LOCAL, label: 'This profile' },
                    { id: APPLY_SCOPE_EVERYWHERE, label: 'Everywhere' }
                  ],
                  value: scope,
                  onChange: changeScope
                })
              })
            ]
          }),
          jsx('div', {
            className: 'flex items-center gap-2 min-w-0',
            children: [
              jsx('div', { className: 'shrink-0', role: 'group', 'aria-label': 'Import from', children: jsx(SegmentedControl, {
                options: [ { id: 'url', label: 'URL' }, { id: 'css', label: 'CSS' } ],
                value: importMode,
                onChange: v => { if (v === 'url' || v === 'css') setImportMode(v) }
              }) }),
              importMode === 'url'
                ? jsx(Input, { placeholder: 'TweakCN preset name or URL (e.g. catppuccin)', 'aria-label': 'TweakCN preset name or URL', value: importRef, onChange: e => setImportRef(e && e.target ? e.target.value : '') })
                : jsx('textarea', { className: 'flex-1 rounded-md border px-2 py-1 text-[0.75rem] font-mono', style: { borderColor: 'var(--chrome-stroke)', backgroundColor: 'var(--chrome-surface)', color: 'var(--chrome-text)' }, placeholder: 'Paste shadcn CSS, a Windows Terminal scheme, a Base16/24 scheme, or a VS Code color theme', 'aria-label': 'Paste a theme to import', value: importRef, rows: 3, onChange: e => setImportRef(e && e.target ? e.target.value : '') }),
              jsx(Button, { variant: 'secondary', disabled: busy || !importRef.trim(), onClick: importTweakcn, children: busy ? 'Importing…' : 'Import' })
            ]
          }),
          !backendReady && jsx('div', {
            className: 'rounded-md border border-(--ui-stroke-secondary) px-2 py-1 text-[0.6875rem] text-(--ui-text-tertiary)',
            children: 'Gateway-skin backend not installed. Themes apply and preview on this Desktop, but an import cannot mint a gateway skin and rename, export and delete are unavailable. Install the Python half and restart Hermes to enable them.'
          }),
          // E3 — the pack surface (plan §7). A list with member counts and an
          // honest missing-member warning, an export that rides saveTextFile, an
          // import that PREVIEWS before it writes, and a two-choice delete.
          // Import reads a pasted bundle: the host exposes no file-OPEN dialog
          // (only a save path), so the paste box is the honest channel here.
          // E4 — the category management surface. The twelve built-ins are
          // measured and read-only; this section manages the user's OWN
          // shelves. Create takes a slug id + display title; delete removes
          // the record (skins filed under it fall back to their measured
          // shelf); per-skin assignment rides the card's own selector.
          // The category manager lives in its own modal now (see the Categories
          // button in the settings row); the manage panel keeps the pack
          // scaffolding, which is a different job.
        ]
      }),
      // The gallery and the rail share one row. An empty rail is not rendered at
      // all: the star on every card is the door, and an empty column is noise.
      jsxs('div', {
        className: 'flex min-h-0 flex-1 items-stretch gap-2 p-2',
        children: [
          favorites.length
            ? jsx(FavoritesRail, {
                key: 'favorites',
                favorites,
                skins: allSkins,
                mode,
                onApply,
                onRemove: removeFavorite
              })
            : null,
          jsx(ScrollArea, {
            className: 'min-h-0 flex-1',
            'aria-label': 'Theme skins',
            tabIndex: 0,
            children: jsx(SkinBoundary, {
          children:
            // Group builders always return their shelves, so a group count is
            // never zero. The empty state is decided by emptyStateFor, which
            // reads the skins that survived the search AND the pack filter.
            visibleSkins.length === 0
              ? jsx(EmptyState, emptyStateFor(visibleSkins.length, hiddenByPacks))
                : jsx('div', {
                  className: 'flex flex-col gap-4',
                  children: groups.map((group, index) => {
                    const headingId = 'chroma-group-' + group.id
                    return jsxs('section', {
                      key: group.id,
                      'aria-labelledby': headingId,
                      className: index ? 'border-t border-(--ui-stroke-secondary) pt-4' : '',
                      children: [
                        // A real heading, not a styled div, so the group is a
                        // navigable landmark and the section can be named by it.
                        jsx('h3', {
                          id: headingId,
                          className: 'mb-2 text-[0.6875rem] font-semibold uppercase tracking-wide text-(--ui-text-tertiary)',
                          children: `${group.title} (${group.scenes.length})`
                        }),
                        jsx('div', {
                          role: 'list',
                          className: 'grid',
                          style: { gap, gridTemplateColumns: 'repeat(auto-fill, minmax(' + cardMin + 'px, 1fr))' },
                          children: group.scenes.map(scene =>
                            jsx('div', {
                              key: scene.name,
                              role: 'listitem',
                              children: jsx(ThemeCard, {
                              scene,
                              mode: scene.modeSupport === 'dynamic' ? mode : scene.modeSupport,
                              active,
                              applying,
                              onApply,
                              // Only skins Chroma owns can be managed. A local-only
                              // import has no backend row, but it still needs a
                              // card with a Delete action: the pane owns that
                              // record and can remove it itself. The card's
                              // `unindexed` marker hides every 404-ing action.
                              owned: !!owned[scene.name] || (scene.themePickerSource === 'local' && !owned[scene.name]),
                              managing: managing === scene.name,
                              onDelete: removeSkin,
                              onRename: renameSkin,
                              onExport: exportSkin,
                              previewing: !!preview && preview.name === scene.name,
                              previewUntil: preview ? preview.until : 0,
                              onPreview: startPreview,
                              onStopPreview: stopPreview,
                              onEdit: openEditor,
                              // E2: a second action beside the gear, for ANY
                              // scene — a built-in forks its effective palette.
                              onDuplicate: duplicateCard,
                              // The marker reads from the override map, and the
                              // card already carries the resolved palette.
                              edited: !!overrides[scene.name],
                              unseen: unseenHas(unseen, scene.name),
                              favorited: favorites.indexOf(scene.name) >= 0,
                              onToggleFavorite: toggleFavorite,
                              shape,
                              localScope: scope === APPLY_SCOPE_LOCAL,
                              categories,
                              onSetCategory: assignSkinCategory
                              })
                            })
                          )
                        })
                      ]
                    })
                  })
                })
            })
          })
        ]
      }),
      // The two surfaces that used to sit inline: the pack chips and the category
      // manager. Both are modals now, reached from the settings row.
      packsOpen
        ? jsx(PackPickerModal, {
            key: 'chroma-packs-modal',
            packIds,
            packTotals,
            enabledPacks,
            hidden: hiddenByPacks,
            onToggle: togglePack,
            surface: modalSurface,
            management: packManagerNode,
            announcement: packBusy ? 'Working on the pack import.' : '',
            onClose: () => setPacksOpen(false)
          })
        : null,
      categoriesOpen
        ? jsx(CategoryModal, {
            key: 'chroma-categories-modal',
            categories,
            skins: allSkins,
            busy: categoryBusy,
            title: categoryTitle,
            onTitle: setCategoryTitle,
            error: categoryError,
            onCreate: handleCreateCategory,
            editingId: editingCategoryId,
            editTitle: categoryEditTitle,
            onEditTitle: setCategoryEditTitle,
            onStartEdit: startCategoryEdit,
            onCancelEdit: cancelCategoryEdit,
            onSaveEdit: commitCategoryRename,
            onMove: moveCategory,
            onRequestDelete: requestDeleteCategory,
            rowError: categoryRowError,
            deleting: deletingCategory,
            onConfirmDelete: confirmDeleteCategory,
            onCancelDelete: cancelDeleteCategory,
            surface: modalSurface,
            announcement: categoryBusy ? 'Working on the category.' : '',
            onClose: () => setCategoriesOpen(false)
          })
        : null,
      // The editor's dialog, inside the pane's own tree as an overlay rather than
      // through the SDK's Radix Dialog (see the editor section). It is keyed by
      // the epoch so a Reset re-seeds the fields from the shipped palette.
      editingScene
        ? jsx(EditorModal, {
            key: 'chroma-editor-' + editorEpoch,
            epoch: editorEpoch,
            scene: editingScene,
            overrides,
            owned: !!owned[editingScene.name],
            mode,
            modes,
            caps,
            busy: editorBusy,
            announcement: editorBusy === 'save' ? 'Saving your skin.' : (editorBusy === 'reset' ? 'Resetting the override.' : (editorBusy === 'fork' ? 'Saving a copy.' : '')),
            onClose: closeEditor,
            onSave: saveEditor,
            onReset: resetEditor,
            onDuplicate: duplicateFromEditor,
            agentAuthored: agentAuthoredRow(owned, editingScene.name),
            onReverted: restoreEditorSkin
          })
        : null
    ]
  })
}

// ---------------------------------------------------------------------------
// Statusbar chip — shows the active theme, opens the Chroma page
// ---------------------------------------------------------------------------

function ThemeChip() {
  const desktopTheme = useDesktopThemeApi()
  const [active, setActive] = useActiveSkin()
  const { mode } = useTheme()
  const activeSkin = active
    ? (SKINS.find(s => s.name === active) || IMPORTED_SKINS.find(s => s.name === active)) || null
    : null
  const supportsBoth = !!(activeSkin && activeSkin.darkColors)
  const toggleMode = () => {
    if (!supportsBoth) return
    haptic('tap')
    // Hand BOTH the scene and the polarity to the provider. A bare setMode would
    // repaint whatever theme Desktop happens to hold -- a gateway broadcast can
    // leave it on the single-mode transport skin, and an unresolvable name falls
    // back to the default. The scene is named, so the two cannot drift apart.
    try {
      applyScene(activeSkin, mode === 'light' ? 'dark' : 'light', setActive, desktopTheme)
    } catch (e) {
      host.notify({ kind: 'error', message: 'Apply failed: ' + (e && e.message ? e.message : e) })
    }
  }
  const activeColors = activeSkin && activeSkin.colors ? activeSkin.colors : null
  const activeLabel = activeSkin?.label || (active ? active.replace(/-/g, ' ') : 'Nous')

  return jsxs('div', {
    className: 'flex h-full items-center gap-0.5',
    children: [
      jsx('button', {
        type: 'button',
        onClick: () => {
          haptic('tap')
          host.navigate(PAGE_PATH)
        },
        title: `Active theme: ${active || 'nous'} — open Chroma`,
        'aria-label': 'Active theme: ' + (active || 'nous') + ' — open Chroma',
        className: 'flex h-full items-center gap-1.5 px-1.5 text-[0.6875rem] text-(--ui-text-secondary) transition-colors hover:bg-(--chrome-action-hover) hover:text-foreground',
        children: [
          jsx('span', {
            'aria-hidden': 'true',
            className: 'h-2 w-2 shrink-0 rounded-full',
            style: { backgroundColor: activeColors?.ui_accent || activeColors?.banner_accent || 'var(--ui-accent)' }
          }),
          jsx('span', { className: 'truncate', style: { maxWidth: '6rem' }, children: activeLabel })
        ]
      }),
      supportsBoth ? jsx('button', {
        type: 'button',
        onClick: toggleMode,
        title: `Switch to ${mode === 'light' ? 'dark' : 'light'} mode`,
        className: 'flex h-full items-center px-1 text-[0.6875rem] text-(--ui-text-secondary) transition-colors hover:bg-(--chrome-action-hover) hover:text-foreground',
        // The target mode, as a word. The glyph it used to carry was a codicon
        // that painted as an empty box wherever that font is not loaded.
        children: mode === 'light' ? 'Dark' : 'Light'
      }) : null
    ]
  })
}

// ---------------------------------------------------------------------------
// Plugin registration
// ---------------------------------------------------------------------------

export default {
  id: ID,
  name: 'Chroma',
  register(ctx) {
    _rest = ctx.rest
    // The host's namespaced store, when it provides one. Chroma's appearance map
    // and imported themes live here, so every one of our keys sits under
    // hermes.plugin.chroma.* and no app key is touched.
    _pluginStorage = synchronousStore(ctx && ctx.storage)
    // Keep the host's registration function, not just the boot-time call. A
    // fork or a font edit made later in the session has to publish its theme
    // through this same function (see reRegisterSceneTheme).
    _pluginRegister = ctx.register
    // A new registration gets a fresh schema: the cache is per session, not per
    // process, so a reload re-reads it.
    _editorSchemaCache = null
    // E5 — an override must survive a restart. register() is synchronous by
    // host contract (see OVERRIDES_MIRROR_KEY), so the boot read comes from the
    // local mirror the override write updates, never from the network.
    const overrides = readOverrideMirror()
    // Register each scene as one Desktop theme. Matched scenes carry a true
    // light palette plus darkColors, so Desktop's mode switch changes polarity
    // without creating duplicate Appearance entries. Core names stay native.
    // applyOverride layers the user's edits onto each scene before the theme
    // is built, so the boot theme carries the override, not the authored value.
    // Imported themes are read synchronously here, and they MUST be contributed
    // at boot: a skin the user imported last session is the persisted choice at
    // launch, and a name nothing registers is a name normalizeSkin coerces to the
    // default. Without this loop a Desktop-only install (no Python backend
    // minting skins) loses the user's theme on every restart.
    ensureImportedSkinsLoaded()
    const bootScenes = SKINS.concat(IMPORTED_SKINS)
      .filter(scene => scene && !CORE_DESKTOP_THEMES.has(scene.name))
      .map(scene => applyOverride(scene, overrides))
      .map(sceneToDesktopTheme)
      .filter(Boolean)
    const seenThemes = new Set()
    for (const theme of bootScenes) {
      if (seenThemes.has(theme.name)) continue
      seenThemes.add(theme.name)
      ctx.register({
        id: `theme:${theme.name}`,
        area: THEMES_AREA,
        data: theme
      })
      _publishedThemeNames.add(theme.name)
    }

    // A full page — reachable from the statusbar chip, sidebar nav, and palette.
    ctx.register({
      id: 'chroma-page',
      area: ROUTES_AREA,
      data: { path: PAGE_PATH },
      render: () => jsx('div', { className: 'h-full', children: jsx(ThemePicker, {}) })
    })
    ctx.register({
      id: 'chroma-nav',
      area: SIDEBAR_NAV_AREA,
      data: { path: PAGE_PATH, label: 'Chroma', codicon: 'paintcan' }
    })
    ctx.register({
      id: 'chroma-command',
      area: PALETTE_AREA,
      data: {
        id: 'chroma.open',
        label: 'Open Chroma',
        keywords: ['theme', 'skin', 'appearance', 'color'],
        run: () => host.navigate(PAGE_PATH)
      }
    })

    // Statusbar chip: current theme at a glance; click opens the picker.
    ctx.register({
      id: 'chroma-chip',
      area: STATUSBAR_AREAS.right,
      order: 130,
      render: () => jsx(ThemeChip, {})
    })
  }
}
