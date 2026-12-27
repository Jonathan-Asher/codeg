/** The platform as detected on first use; null until then. */
let detectedMac: boolean | null = null
/** A platform a test pinned; null reads the detected one. */
let pinnedMac: boolean | null = null

/**
 * Whether chords are read the macOS way. There `mod` is ⌘ and `ctrl` is ⌃,
 * two keys of their own. On Windows and Linux both name Ctrl (and `mod` also
 * takes the Windows/Super key, as it always has).
 *
 * Read once from the platform the app runs on, by the same check as
 * `detectPlatform` (`hooks/use-platform.ts`, what `useIsMac` reads); kept
 * here rather than imported so this module stays free of the hooks, which
 * many tests replace. Before there is a `navigator` (the static export's
 * prerender) it answers "not macOS" without remembering it, so the page
 * still detects the real platform once it runs in a window.
 */
export function isMacShortcutPlatform(): boolean {
  if (pinnedMac !== null) return pinnedMac
  if (detectedMac !== null) return detectedMac
  if (typeof navigator === "undefined") return false
  const platform = (navigator.platform ?? "").toLowerCase()
  const userAgent = (navigator.userAgent ?? "").toLowerCase()
  detectedMac = platform.includes("mac") || userAgent.includes("mac os")
  return detectedMac
}

/**
 * Tests: read chords as on macOS (`true`), as on Windows and Linux (`false`),
 * or as detected (`null`).
 */
export function setShortcutPlatformForTests(mac: boolean | null): void {
  pinnedMac = mac
  activeBindingsCache = null
}

export type ShortcutActionId =
  | "toggle_search"
  | "switch_session_in_tab"
  | "split_tab"
  | "focus_split_pane"
  | "toggle_sidebar"
  | "toggle_terminal"
  | "new_terminal_tab"
  | "close_current_terminal_tab"
  | "toggle_aux_panel"
  | "new_conversation"
  | "open_folder"
  | "open_settings"
  | "close_current_tab"
  | "reopen_last_closed_tab"
  | "close_all_file_tabs"
  | "close_window"
  | "next_tab"
  | "prev_tab"
  | "next_session"
  | "prev_session"
  | "tab_history_back"
  | "tab_history_forward"
  | "switch_tab_1"
  | "switch_tab_2"
  | "switch_tab_3"
  | "switch_tab_4"
  | "switch_tab_5"
  | "switch_tab_6"
  | "switch_tab_7"
  | "switch_tab_8"
  | "switch_tab_9"
  | "switch_space_1"
  | "switch_space_2"
  | "switch_space_3"
  | "switch_space_4"
  | "switch_space_5"
  | "switch_space_6"
  | "switch_space_7"
  | "switch_space_8"
  | "switch_space_9"
  | "next_space"
  | "prev_space"
  | "switch_assistant_1"
  | "switch_assistant_2"
  | "switch_assistant_3"
  | "switch_assistant_4"
  | "switch_assistant_5"
  | "switch_assistant_6"
  | "switch_assistant_7"
  | "switch_assistant_8"
  | "switch_assistant_9"
  | "prev_assistant"
  | "next_assistant"
  | "cycle_assistant"
  | "send_message"
  | "newline_in_message"
  | "save_to_prompts"
  | "translate_and_send"
  | "toggle_custom_style"
  | "zoom_in"
  | "zoom_out"
  | "zoom_reset"
  | "chat_text_zoom_in"
  | "chat_text_zoom_out"
  | "chat_text_zoom_reset"
  | "cycle_session_width"
  | "read_last_reply"
  | "search_settings"

/**
 * Where an action's key listener runs, which decides who else can hold the
 * same chord. Each one is read off the listener that dispatches it:
 *
 *   - `global`: `AppearanceProvider`, a capture listener on `window` in every
 *     window (the workspace, Settings, the rest). It never stops the event, so
 *     whatever else holds the chord runs too.
 *   - `workspace`: the workspace window's own shortcuts: the
 *     `WorkspaceChromeController` chain on `document`, the sidebar's session
 *     stepping and the transcript's read-aloud. They see a key wherever focus
 *     is in that window, the terminal and the message box included.
 *   - `terminal`: `TerminalProvider`, a capture listener on `window` that acts
 *     only while the terminal panel has focus (or the pointer) and then stops
 *     the event, so the workspace listeners on `document` never see it.
 *   - `composer`: the message box and the answer fields (`decideComposerKey`,
 *     the question and plan cards). They handle the key where it was typed and
 *     let it go on, so a workspace listener still sees it.
 *   - `settings`: the Settings window's own listeners.
 */
export type ShortcutContext =
  | "global"
  | "workspace"
  | "terminal"
  | "composer"
  | "settings"

export interface ShortcutDefinition {
  id: ShortcutActionId
}

export const SHORTCUT_DEFINITIONS: ShortcutDefinition[] = [
  {
    id: "toggle_search",
  },
  {
    id: "switch_session_in_tab",
  },
  {
    id: "split_tab",
  },
  {
    id: "focus_split_pane",
  },
  {
    id: "toggle_sidebar",
  },
  {
    id: "toggle_terminal",
  },
  {
    id: "new_terminal_tab",
  },
  {
    id: "close_current_terminal_tab",
  },
  {
    id: "toggle_aux_panel",
  },
  {
    id: "new_conversation",
  },
  {
    id: "open_folder",
  },
  {
    id: "open_settings",
  },
  {
    id: "close_current_tab",
  },
  {
    id: "reopen_last_closed_tab",
  },
  {
    id: "close_all_file_tabs",
  },
  {
    id: "close_window",
  },
  {
    id: "next_tab",
  },
  {
    id: "prev_tab",
  },
  {
    id: "next_session",
  },
  {
    id: "prev_session",
  },
  { id: "tab_history_back" },
  { id: "tab_history_forward" },
  { id: "switch_tab_1" },
  { id: "switch_tab_2" },
  { id: "switch_tab_3" },
  { id: "switch_tab_4" },
  { id: "switch_tab_5" },
  { id: "switch_tab_6" },
  { id: "switch_tab_7" },
  { id: "switch_tab_8" },
  { id: "switch_tab_9" },
  { id: "switch_space_1" },
  { id: "switch_space_2" },
  { id: "switch_space_3" },
  { id: "switch_space_4" },
  { id: "switch_space_5" },
  { id: "switch_space_6" },
  { id: "switch_space_7" },
  { id: "switch_space_8" },
  { id: "switch_space_9" },
  { id: "next_space" },
  { id: "prev_space" },
  { id: "switch_assistant_1" },
  { id: "switch_assistant_2" },
  { id: "switch_assistant_3" },
  { id: "switch_assistant_4" },
  { id: "switch_assistant_5" },
  { id: "switch_assistant_6" },
  { id: "switch_assistant_7" },
  { id: "switch_assistant_8" },
  { id: "switch_assistant_9" },
  { id: "prev_assistant" },
  { id: "next_assistant" },
  { id: "cycle_assistant" },
  {
    id: "send_message",
  },
  {
    id: "newline_in_message",
  },
  {
    id: "save_to_prompts",
  },
  {
    id: "translate_and_send",
  },
  {
    id: "toggle_custom_style",
  },
  {
    id: "zoom_in",
  },
  {
    id: "zoom_out",
  },
  {
    id: "zoom_reset",
  },
  {
    id: "chat_text_zoom_in",
  },
  {
    id: "chat_text_zoom_out",
  },
  {
    id: "chat_text_zoom_reset",
  },
  {
    id: "cycle_session_width",
  },
  {
    id: "read_last_reply",
  },
  {
    id: "search_settings",
  },
]

/** Each action's context, from the listener that dispatches it (see above). */
export const SHORTCUT_CONTEXTS: Record<ShortcutActionId, ShortcutContext> = {
  toggle_search: "workspace",
  switch_session_in_tab: "workspace",
  split_tab: "workspace",
  focus_split_pane: "workspace",
  toggle_sidebar: "workspace",
  toggle_terminal: "workspace",
  new_terminal_tab: "terminal",
  close_current_terminal_tab: "terminal",
  toggle_aux_panel: "workspace",
  new_conversation: "workspace",
  open_folder: "workspace",
  open_settings: "workspace",
  close_current_tab: "workspace",
  reopen_last_closed_tab: "workspace",
  close_all_file_tabs: "workspace",
  close_window: "workspace",
  next_tab: "workspace",
  prev_tab: "workspace",
  next_session: "workspace",
  prev_session: "workspace",
  tab_history_back: "workspace",
  tab_history_forward: "workspace",
  switch_tab_1: "workspace",
  switch_tab_2: "workspace",
  switch_tab_3: "workspace",
  switch_tab_4: "workspace",
  switch_tab_5: "workspace",
  switch_tab_6: "workspace",
  switch_tab_7: "workspace",
  switch_tab_8: "workspace",
  switch_tab_9: "workspace",
  switch_space_1: "workspace",
  switch_space_2: "workspace",
  switch_space_3: "workspace",
  switch_space_4: "workspace",
  switch_space_5: "workspace",
  switch_space_6: "workspace",
  switch_space_7: "workspace",
  switch_space_8: "workspace",
  switch_space_9: "workspace",
  next_space: "workspace",
  prev_space: "workspace",
  switch_assistant_1: "workspace",
  switch_assistant_2: "workspace",
  switch_assistant_3: "workspace",
  switch_assistant_4: "workspace",
  switch_assistant_5: "workspace",
  switch_assistant_6: "workspace",
  switch_assistant_7: "workspace",
  switch_assistant_8: "workspace",
  switch_assistant_9: "workspace",
  prev_assistant: "workspace",
  next_assistant: "workspace",
  cycle_assistant: "workspace",
  send_message: "composer",
  newline_in_message: "composer",
  save_to_prompts: "composer",
  translate_and_send: "composer",
  toggle_custom_style: "global",
  zoom_in: "global",
  zoom_out: "global",
  zoom_reset: "global",
  chat_text_zoom_in: "global",
  chat_text_zoom_out: "global",
  chat_text_zoom_reset: "global",
  cycle_session_width: "global",
  read_last_reply: "workspace",
  search_settings: "settings",
}

/** Actions that allow shortcuts without modifier keys (e.g. plain Enter). */
export const INPUT_SHORTCUT_IDS = new Set<ShortcutActionId>([
  "send_message",
  "newline_in_message",
])

/**
 * Where a key press can happen, as far as the listeners above can tell apart.
 * A context is active in some of them: the workspace's shortcuts hear a key
 * whether the terminal, the message box or anything else in that window has
 * focus; the terminal's only while the terminal has it.
 */
export type ShortcutFocus = "workspace" | "terminal" | "composer" | "settings"

/** The assistants page's own keys (10.9): they act only while that page is
 *  the current page. */
export const ASSISTANT_SHORTCUT_IDS = [
  "switch_assistant_1",
  "switch_assistant_2",
  "switch_assistant_3",
  "switch_assistant_4",
  "switch_assistant_5",
  "switch_assistant_6",
  "switch_assistant_7",
  "switch_assistant_8",
  "switch_assistant_9",
  "prev_assistant",
  "next_assistant",
  "cycle_assistant",
] as const satisfies readonly ShortcutActionId[]

/** The workspace's tab keys. Under the assistants page the tabs are not
 *  shown, and there the assistant keys win (the workspace's listener
 *  stands down), so any of these can share a chord with any assistant key:
 *  ⌘1–⌘9 switch tabs everywhere else and assistants there, and Ctrl+Tab —
 *  `mod+tab`, the next tab — cycles the assistants there. */
const TAB_NAVIGATION_IDS: ReadonlySet<ShortcutActionId> = new Set([
  "switch_tab_1",
  "switch_tab_2",
  "switch_tab_3",
  "switch_tab_4",
  "switch_tab_5",
  "switch_tab_6",
  "switch_tab_7",
  "switch_tab_8",
  "switch_tab_9",
  "next_tab",
  "prev_tab",
])
const ASSISTANT_SHORTCUTS: ReadonlySet<ShortcutActionId> = new Set(
  ASSISTANT_SHORTCUT_IDS
)

/** A tab key and an assistant key (see `TAB_NAVIGATION_IDS`). */
function pageExclusiveShortcuts(
  a: ShortcutActionId,
  b: ShortcutActionId
): boolean {
  return (
    (TAB_NAVIGATION_IDS.has(a) && ASSISTANT_SHORTCUTS.has(b)) ||
    (ASSISTANT_SHORTCUTS.has(a) && TAB_NAVIGATION_IDS.has(b))
  )
}

const ACTIVE_IN: Record<ShortcutContext, readonly ShortcutFocus[]> = {
  global: ["workspace", "terminal", "composer", "settings"],
  workspace: ["workspace", "terminal", "composer"],
  terminal: ["terminal"],
  composer: ["composer"],
  settings: ["settings"],
}

/**
 * Where an action is for: the focus the user presses it in and expects it to
 * work. A workspace action that loses its chord while the terminal has focus
 * still does its job everywhere else in the window; one that loses it in the
 * workspace itself is broken.
 */
const HOME_OF: Record<ShortcutContext, readonly ShortcutFocus[]> = {
  global: ["workspace", "terminal", "composer", "settings"],
  workspace: ["workspace"],
  terminal: ["terminal"],
  composer: ["composer"],
  settings: ["settings"],
}

export function shortcutContextOf(id: ShortcutActionId): ShortcutContext {
  return SHORTCUT_CONTEXTS[id] ?? "global"
}

/**
 * Which of two contexts takes a chord they share, with `focus` holding the
 * keyboard: `a`, `b`, or `both` when neither stops the other.
 *
 * Only one pair has a winner. The terminal's capture listener on `window`
 * stops the event once it acts, so the workspace's listeners on `document`
 * never hear it. Every other pair runs both: the global listeners never stop
 * an event, the message box lets the key go on to the workspace, and two
 * actions of one context share one listener, where the first match shadows
 * the rest.
 */
function precedence(
  a: ShortcutContext,
  b: ShortcutContext
): "a" | "b" | "both" {
  if (a === "terminal" && b === "workspace") return "a"
  if (a === "workspace" && b === "terminal") return "b"
  return "both"
}

/** One focus where an action keeps a shared chord and another loses it. */
export interface ShortcutShadow {
  focus: ShortcutFocus
  winner: ShortcutActionId
  loser: ShortcutActionId
}

export interface ShortcutPairing {
  /** Some press would run both, or take one where it is meant to work. */
  collides: boolean
  /** Where one of the two loses the chord without being broken by it. */
  shadows: ShortcutShadow[]
}

/**
 * What it means for actions `a` and `b` to hold one chord, from where each
 * listens. They collide when a focus both are active in would run both, or
 * would hand the chord to one where the other is meant to work. Otherwise each
 * loss is a shadow worth saying: while the terminal has focus, the workspace's
 * action on the terminal's chord does not run.
 */
export function pairShortcutActions(
  a: ShortcutActionId,
  b: ShortcutActionId
): ShortcutPairing {
  // The assistants page and the tab strip are never in front together: one
  // of these presses means one thing wherever it lands.
  if (pageExclusiveShortcuts(a, b)) return { collides: false, shadows: [] }
  const contextA = shortcutContextOf(a)
  const contextB = shortcutContextOf(b)
  const shared = ACTIVE_IN[contextA].filter((focus) =>
    ACTIVE_IN[contextB].includes(focus)
  )
  const shadows: ShortcutShadow[] = []
  for (const focus of shared) {
    const winner = precedence(contextA, contextB)
    if (winner === "both") return { collides: true, shadows: [] }
    const [kept, lost, lostContext] =
      winner === "a" ? [a, b, contextB] : [b, a, contextA]
    if (HOME_OF[lostContext].includes(focus)) {
      return { collides: true, shadows: [] }
    }
    shadows.push({ focus, winner: kept, loser: lost })
  }
  return { collides: false, shadows }
}

/** Two actions can hold one chord: no press runs both or breaks either. */
export function canShareShortcut(
  a: ShortcutActionId,
  b: ShortcutActionId
): boolean {
  return a !== b && !pairShortcutActions(a, b).collides
}

export interface ShortcutAssignment {
  /** Actions on the chord that cannot keep it if `actionId` takes it. */
  clashes: ShortcutActionId[]
  /** Where the chord would do something else, with both keeping it. */
  shadows: ShortcutShadow[]
}

/**
 * What binding `chord` to `actionId` would do to the other bindings in
 * `shortcuts`, by matcher semantics (`shortcutsConflict`) and context.
 */
export function analyzeShortcutAssignment(
  actionId: ShortcutActionId,
  chord: string,
  shortcuts: ShortcutSettings
): ShortcutAssignment {
  const clashes: ShortcutActionId[] = []
  const shadows: ShortcutShadow[] = []
  for (const definition of SHORTCUT_DEFINITIONS) {
    if (definition.id === actionId) continue
    if (!shortcutsConflict(shortcuts[definition.id], chord)) continue
    const pairing = pairShortcutActions(actionId, definition.id)
    if (pairing.collides) clashes.push(definition.id)
    else shadows.push(...pairing.shadows)
  }
  return { clashes, shadows }
}

/**
 * The shadows an existing binding lives with, for the settings row to say:
 * every other action on its chord that it shares a focus with.
 */
export function shortcutShadowsOf(
  actionId: ShortcutActionId,
  shortcuts: ShortcutSettings
): ShortcutShadow[] {
  const chord = shortcuts[actionId]
  if (!chord) return []
  return analyzeShortcutAssignment(actionId, chord, shortcuts).shadows
}

/**
 * `chord` on `actionId`, and the actions it takes the chord from unassigned,
 * so no press runs two of them.
 */
export function withShortcutTakenOver(
  shortcuts: ShortcutSettings,
  actionId: ShortcutActionId,
  chord: string,
  from: readonly ShortcutActionId[]
): ShortcutSettings {
  const next: ShortcutSettings = { ...shortcuts, [actionId]: chord }
  for (const id of from) {
    if (id !== actionId) next[id] = ""
  }
  return next
}

export type ShortcutSettings = Record<ShortcutActionId, string>

export const NUMBERED_SPACE_ACTION_IDS = [
  "switch_space_1",
  "switch_space_2",
  "switch_space_3",
  "switch_space_4",
  "switch_space_5",
  "switch_space_6",
  "switch_space_7",
  "switch_space_8",
  "switch_space_9",
] as const satisfies readonly ShortcutActionId[]

type NumberedSpaceActionId = (typeof NUMBERED_SPACE_ACTION_IDS)[number]

/** Back / forward in the tab in front, which depend on the platform. */
type TabHistoryActionId = "tab_history_back" | "tab_history_forward"

/** Every default but the space and the back / forward keys, which depend on
 *  the platform. */
type SharedDefaults = Omit<
  ShortcutSettings,
  NumberedSpaceActionId | TabHistoryActionId | "translate_and_send"
>

const SHARED_DEFAULT_SHORTCUTS: SharedDefaults = {
  toggle_search: "mod+k",
  // The same switcher, in its "switch this tab" mode: Enter loads the pick
  // into the tab in front. Search's own key with Shift, matched by position
  // like every letter binding, so ⌘⇧ + the Hebrew letter on K is this too.
  switch_session_in_tab: "mod+shift+k",
  // Split the tab in front: the same switcher picks the session for its
  // second pane. Backslash, the key editors split with; matched by position
  // (`event.code`), so every layout has it where a US keyboard does.
  split_tab: "mod+\\",
  // Across the divider of a split tab: "|", the divider, which is Shift +
  // that same key (a binding names the character the press types).
  focus_split_pane: "mod+shift+|",
  toggle_sidebar: "mod+b",
  toggle_terminal: "mod+j",
  new_terminal_tab: "mod+t",
  close_current_terminal_tab: "mod+w",
  toggle_aux_panel: "mod+e",
  new_conversation: "mod+t",
  open_folder: "mod+o",
  open_settings: "mod+,",
  // ⌘W closes one tab, and the window only once nothing but a New tab is left
  // in it (`empty-window-close.ts`); ⇧⌘W closes the window — the native menu
  // carries the same two (`app_menu.rs`). Closing every file tab takes ⌥⌘W,
  // the platform's "close all".
  close_current_tab: "mod+w",
  reopen_last_closed_tab: "mod+shift+t",
  close_all_file_tabs: "mod+alt+w",
  close_window: "mod+shift+w",
  next_tab: "mod+tab",
  prev_tab: "mod+shift+tab",
  // Step through the sidebar's sessions in the order they are listed. Inside a
  // text field this replaces the platform's "select to the start/end" chord.
  next_session: "mod+shift+arrowdown",
  prev_session: "mod+shift+arrowup",
  switch_tab_1: "mod+1",
  switch_tab_2: "mod+2",
  switch_tab_3: "mod+3",
  switch_tab_4: "mod+4",
  switch_tab_5: "mod+5",
  switch_tab_6: "mod+6",
  switch_tab_7: "mod+7",
  switch_tab_8: "mod+8",
  switch_tab_9: "mod+9",
  // The next / previous space of the space bar, as ⌘⌥→ / ⌘⌥← step through a
  // browser's tabs. Nothing in a text field, the message box, the code editor
  // or the terminal does anything with ⌘⌥ + an arrow (the terminal sends no
  // byte for a ⌘ arrow), so the chord is free wherever focus is. Elsewhere it
  // is Ctrl+Alt + an arrow, which some Linux desktops keep for themselves.
  next_space: "mod+alt+arrowright",
  prev_space: "mod+alt+arrowleft",
  // The assistants page's (10.9). The same chords as the tab keys, which
  // stand down there.
  switch_assistant_1: "mod+1",
  switch_assistant_2: "mod+2",
  switch_assistant_3: "mod+3",
  switch_assistant_4: "mod+4",
  switch_assistant_5: "mod+5",
  switch_assistant_6: "mod+6",
  switch_assistant_7: "mod+7",
  switch_assistant_8: "mod+8",
  switch_assistant_9: "mod+9",
  prev_assistant: "alt+arrowup",
  next_assistant: "alt+arrowdown",
  // Ctrl+Tab. `mod` is Ctrl or ⌘ alike (⌘Tab never reaches the page on
  // macOS), so this is the chord the next tab has.
  cycle_assistant: "mod+tab",
  send_message: "enter",
  newline_in_message: "shift+enter",
  // Put what the message box holds into the session's Prompts tab for later
  // and empty the box. Nothing else in the composer takes Option/Alt+Enter:
  // the editor binds Enter, Shift+Enter and Mod+Enter (Continue while the box
  // is empty), and Option never turns Enter into another character the way it
  // does a letter key, so the chord reads the same on every layout.
  save_to_prompts: "alt+enter",
  // 自定义样式的逃生舱：用户把界面改到不可用时，这一路必须仍然按得动，所以选一个
  // 三修饰键组合（不会与任何常用操作撞车），并在捕获阶段监听。
  toggle_custom_style: "mod+alt+shift+s",
  // Same rungs as Settings → Window zoom. `=` is what US keyboards fire for
  // Ctrl/+ without Shift; `+` is Shift+= and the numpad.
  zoom_in: "mod+=",
  zoom_out: "mod+-",
  zoom_reset: "mod+0",
  // The same three keys with Shift scale only the conversation text (Settings →
  // Appearance → Chat text size). Shift+= is how a US keyboard types "+", so
  // this is the "Cmd/Ctrl +" chord. A binding that names Shift outranks the
  // window zoom's surplus-Shift tolerance on these keys (`matchShortcutEvent`),
  // so one press never does both.
  chat_text_zoom_in: "mod+shift+=",
  chat_text_zoom_out: "mod+shift+-",
  chat_text_zoom_reset: "mod+shift+0",
  // Step the conversation column through Standard / Wide / Extra wide / Full
  // (Settings → Appearance → Session width). Unassigned: every natural chord
  // here is already some app's or the browser's, and the conversation ⋯ menu
  // switches the width without one.
  cycle_session_width: "",
  // Read the active conversation's newest reply aloud, or stop it. "L" for
  // listen: Cmd/Ctrl+Shift+R is the browsers' hard reload, which the web
  // build must leave alone.
  read_last_reply: "mod+shift+l",
  // Focus the Settings window's search box. Only that window listens, so it
  // takes the chord from no workspace binding; in the web build it stands in
  // for the browser's find on that page, which would only search the one page
  // on screen.
  search_settings: "mod+f",
}

/**
 * Jump to the Nth space of the space bar. On macOS that is ⌃1–9: ⌃ is a key
 * of its own there, and ⌘1–9 are the tabs. Elsewhere Ctrl is what `mod`
 * means, so Ctrl+1–9 are already the tabs and the spaces take Alt+1–9.
 */
function spaceDefaultShortcuts(
  mac: boolean
): Record<NumberedSpaceActionId, string> {
  const modifier = mac ? "ctrl" : "alt"
  return Object.fromEntries(
    NUMBERED_SPACE_ACTION_IDS.map((id, index) => [
      id,
      `${modifier}+${index + 1}`,
    ])
  ) as Record<NumberedSpaceActionId, string>
}

/**
 * Back / forward in the tab in front (the session it showed before, a
 * browser tab's previous page): ⌘[ / ⌘] on macOS, the back / forward of
 * Safari and Finder, and what mouse software (Logi Options+) sends for a
 * mouse's side buttons in an app it has no profile for. Nothing else in the
 * workspace takes them; the code editor's indent / outdent keeps them while it
 * has focus (it claims the key first). Elsewhere Ctrl+[ is Escape in a
 * terminal, so they are Alt+← / Alt+→, a browser's back and forward there;
 * pressed in the terminal they stay the shell's (`tabHistoryStepFromEvent`).
 */
function tabHistoryDefaultShortcuts(
  mac: boolean
): Record<TabHistoryActionId, string> {
  return mac
    ? { tab_history_back: "mod+[", tab_history_forward: "mod+]" }
    : {
        tab_history_back: "alt+arrowleft",
        tab_history_forward: "alt+arrowright",
      }
}

const MAC_DEFAULT_SHORTCUTS: ShortcutSettings = {
  ...SHARED_DEFAULT_SHORTCUTS,
  // Translate the message box, then send. ⌃ is a key of its own here, so ⌘↵
  // stays Continue.
  translate_and_send: "ctrl+enter",
  ...spaceDefaultShortcuts(true),
  ...tabHistoryDefaultShortcuts(true),
}

const OTHER_DEFAULT_SHORTCUTS: ShortcutSettings = {
  ...SHARED_DEFAULT_SHORTCUTS,
  // Unassigned: Ctrl+Enter is Continue in an empty message box here, and a
  // line break in one with text.
  translate_and_send: "",
  ...spaceDefaultShortcuts(false),
  ...tabHistoryDefaultShortcuts(false),
}

/** The defaults on macOS (`mac`) or on Windows and Linux. */
export function defaultShortcutsFor(mac: boolean): ShortcutSettings {
  return mac ? MAC_DEFAULT_SHORTCUTS : OTHER_DEFAULT_SHORTCUTS
}

/** The defaults of the platform chords are read for (`isMacShortcutPlatform`). */
function platformDefaultShortcuts(): ShortcutSettings {
  return defaultShortcutsFor(isMacShortcutPlatform())
}

/**
 * This platform's defaults, as detected when the module loaded. In the app
 * that never changes; a test that pins the platform afterwards reads
 * `defaultShortcutsFor` instead.
 */
export const DEFAULT_SHORTCUTS: ShortcutSettings = platformDefaultShortcuts()

export const SHORTCUTS_STORAGE_KEY = "settings:shortcuts:v1"
export const SHORTCUTS_UPDATED_EVENT = "codeg:shortcuts-updated"

const FUNCTION_KEY_PATTERN = /^f\d{1,2}$/
const DIGIT_KEY_PATTERN = /^[0-9]$/
const MODIFIER_KEY_SET = new Set(["shift", "meta", "control", "alt"])

const SPECIAL_KEY_ALIASES: Record<string, string> = {
  " ": "space",
  spacebar: "space",
  esc: "escape",
  return: "enter",
  up: "arrowup",
  down: "arrowdown",
  left: "arrowleft",
  right: "arrowright",
}

/**
 * `=`/`+` and `-`/`_` are the same physical key (unshifted vs shifted).
 * Bindings on one should also fire for the other; extra Shift is ignored
 * only for these pairs, because Shift is how you type the sibling.
 */
const PHYSICAL_KEY_SIBLINGS: Record<string, string> = {
  "=": "+",
  "+": "=",
  "-": "_",
  _: "-",
}

/**
 * `{` and `}` are Shift + the bracket keys. Shift travels as a modifier, so a
 * shortcut names the key by its unshifted bracket: `mod+shift+{` is
 * `mod+shift+[`, and a press that typed `{` is the `[` key with Shift held.
 * Unlike `=`/`+`, the Shift state stays exact: `mod+[` and `mod+shift+[` are
 * two different chords.
 */
const SHIFTED_BRACKET_KEYS: Record<string, string> = {
  "{": "[",
  "}": "]",
}

const BRACKET_CHARACTERS = new Set(["[", "]", "{", "}"])

/** What a US layout types, unshifted, on the punctuation keys `event.code` names. */
const US_PUNCTUATION_BY_CODE = new Map<string, string>([
  ["BracketLeft", "["],
  ["BracketRight", "]"],
  ["Semicolon", ";"],
  ["Quote", "'"],
  ["Comma", ","],
  ["Period", "."],
  ["Slash", "/"],
  ["Backslash", "\\"],
  ["Backquote", "`"],
  ["Minus", "-"],
  ["Equal", "="],
])

/**
 * One character of a script other than Latin: Hebrew, Cyrillic, Greek,
 * Arabic, Thai and so on. Latin letters with diacritics (é, ü, ß, å) and the
 * symbols every script shares (§, £, °, №) do not count, so AZERTY, QWERTZ and
 * the Nordic layouts keep the characters they type.
 */
const NON_LATIN_SCRIPT_CHARACTER =
  /^[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]$/u

export interface ParsedShortcut {
  /** ⌘ on macOS, Ctrl elsewhere. */
  mod: boolean
  /** The Ctrl key itself: ⌃ on macOS, the same key as `mod` elsewhere. */
  ctrl: boolean
  alt: boolean
  shift: boolean
  key: string
}

/**
 * Recording a shortcut in Settings and the global zoom listener are both
 * capture handlers on `window`. `stopPropagation()` does not stop a sibling
 * listener on the same target, so the recorder arms this flag instead.
 */
let shortcutRecorderArmed = false

export function setShortcutRecorderArmed(armed: boolean): void {
  shortcutRecorderArmed = armed
}

export function isShortcutRecorderArmed(): boolean {
  return shortcutRecorderArmed
}

const KEY_LABELS: Record<string, string> = {
  space: "Space",
  escape: "Esc",
  enter: "Enter",
  tab: "Tab",
  arrowup: "Up",
  arrowdown: "Down",
  arrowleft: "Left",
  arrowright: "Right",
  backspace: "Backspace",
  delete: "Delete",
}

function normalizeKeyToken(rawKey: string): string | null {
  const key = rawKey.toLowerCase()
  if (!key) return null

  if (key.length === 1) return SHIFTED_BRACKET_KEYS[key] ?? key
  if (FUNCTION_KEY_PATTERN.test(key)) return key

  const aliased = SPECIAL_KEY_ALIASES[key] ?? key
  if (aliased.length === 1 || FUNCTION_KEY_PATTERN.test(aliased)) return aliased

  if (
    aliased === "space" ||
    aliased === "escape" ||
    aliased === "enter" ||
    aliased === "tab" ||
    aliased === "backspace" ||
    aliased === "delete" ||
    aliased === "arrowup" ||
    aliased === "arrowdown" ||
    aliased === "arrowleft" ||
    aliased === "arrowright"
  ) {
    return aliased
  }

  return null
}

function normalizeSettings(input: unknown): ShortcutSettings {
  const next: ShortcutSettings = { ...platformDefaultShortcuts() }
  if (!input || typeof input !== "object") return next

  const record = input as Record<string, unknown>
  const stored = new Set<ShortcutActionId>()
  for (const definition of SHORTCUT_DEFINITIONS) {
    const rawValue = record[definition.id]
    if (typeof rawValue !== "string") continue

    // An empty string is a real state, not a missing key: it is what an action
    // holds once its default lost to a stored binding below. Reseeding the
    // default here would put the collision straight back on the next write.
    if (!rawValue.trim()) {
      next[definition.id] = ""
      stored.add(definition.id)
      continue
    }

    const normalized = normalizeShortcut(rawValue)
    if (!normalized) continue
    next[definition.id] = normalized
    stored.add(definition.id)
  }

  // A default added after this profile was written can land on a chord the user
  // already assigned. Both actions would then fire, with nothing on screen to
  // say so, so the stored binding keeps the chord and the new action arrives
  // unbound for the user to place.
  for (const definition of SHORTCUT_DEFINITIONS) {
    if (stored.has(definition.id)) continue

    const seeded = next[definition.id]
    if (!seeded) continue

    const taken = SHORTCUT_DEFINITIONS.some(
      (other) =>
        other.id !== definition.id &&
        stored.has(other.id) &&
        !canShareShortcut(other.id, definition.id) &&
        shortcutsConflict(next[other.id], seeded)
    )
    if (taken) next[definition.id] = ""
  }

  return next
}

/**
 * Split a shortcut string without treating a trailing `+` key as a delimiter.
 * `mod++` and `mod+shift++` are how Ctrl/Cmd+Shift+= serializes.
 */
export function parseShortcut(rawShortcut: string): ParsedShortcut | null {
  const lowered = rawShortcut.toLowerCase().trim()
  if (!lowered) return null

  let keyRaw: string
  let prefix: string
  if (lowered === "+" || lowered.endsWith("++")) {
    keyRaw = "+"
    prefix = lowered === "+" ? "" : lowered.slice(0, -2)
  } else {
    const lastPlus = lowered.lastIndexOf("+")
    if (lastPlus === -1) {
      keyRaw = lowered
      prefix = ""
    } else {
      keyRaw = lowered.slice(lastPlus + 1)
      prefix = lowered.slice(0, lastPlus)
    }
  }

  const keyToken = normalizeKeyToken(keyRaw.trim())
  if (!keyToken || MODIFIER_KEY_SET.has(keyToken)) return null

  let mod = false
  let ctrl = false
  let alt = false
  let shift = false
  if (prefix) {
    const parts = prefix
      .split("+")
      .map((part) => part.trim())
      .filter(Boolean)
    for (const part of parts) {
      // `cmd`, `command` and `meta` have always been other spellings of `mod`
      // and still are. `ctrl` and `control` were too, until Ctrl became a key
      // of its own: they now name Ctrl itself (⌃ on macOS). No stored binding
      // changes meaning by it, because `normalizeShortcut` has only ever
      // written `mod`, which is all `settings:shortcuts:v1` holds.
      if (
        part === "mod" ||
        part === "cmd" ||
        part === "command" ||
        part === "meta"
      ) {
        mod = true
        continue
      }
      if (part === "ctrl" || part === "control") {
        ctrl = true
        continue
      }
      if (part === "alt" || part === "option") {
        alt = true
        continue
      }
      if (part === "shift") {
        shift = true
        continue
      }
      return null
    }
  }

  return { mod, ctrl, alt, shift, key: keyToken }
}

/** One spelling per binding, modifiers in the order `mod+ctrl+alt+shift+key`. */
export function normalizeShortcut(rawShortcut: string): string | null {
  const parsed = parseShortcut(rawShortcut)
  if (!parsed) return null

  const normalizedParts: string[] = []
  if (parsed.mod) normalizedParts.push("mod")
  if (parsed.ctrl) normalizedParts.push("ctrl")
  if (parsed.alt) normalizedParts.push("alt")
  if (parsed.shift) normalizedParts.push("shift")
  normalizedParts.push(parsed.key)
  return normalizedParts.join("+")
}

/**
 * 键盘事件里我们真正读的那几个字段。`code` 是可选的，因为部分调用点（含测试）
 * 构造的是精简对象。
 */
type ShortcutEventLike = Pick<
  KeyboardEvent,
  "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"
> & { code?: string }

/**
 * Alt/Option 会改写 `event.key`：macOS 上 ⌥S 报的是 "ß" 而不是 "s"（其它布局同理）。
 * 按住 Alt 时改用与键盘布局无关的 `event.code`，否则**任何含 alt 的组合在 macOS 上
 * 都按不出来**，录制时记下的也会是那个变音字符。
 *
 * 只在 altKey 为真时改道，所以不含 alt 的既有快捷键行为完全不变。
 *
 * Two more cases read the key's position instead of the character it typed:
 *
 *   - The bracket keys. When `event.code` is BracketLeft/BracketRight and the
 *     key typed any bracket, the code decides: Hebrew mirrors the pair (the
 *     physical `[` key types `]`), so the character would point the wrong way.
 *     Other characters on those keys (QWERTZ `ü`/`+`, Dvorak `/`/`=`, AZERTY
 *     `^`/`$`) stay on `event.key`. The one layout this misreads is ABNT2,
 *     whose `[` really is on BracketRight; its `]` sits on Backslash.
 *   - Non-Latin layouts. A character from another script (Hebrew, Russian,
 *     Greek, Arabic…) can never spell a binding, so on a key with a US
 *     position it reads as what US types there: ⌘ + the Hebrew letter on the W
 *     key is ⌘W.
 *
 * Both yield one token per press, so no press reaches two bindings this way.
 * Latin layouts with no bracket typed are untouched.
 */
function eventKeyToken(event: ShortcutEventLike): string | null {
  const code = typeof event.code === "string" ? event.code : ""
  if (
    (code === "BracketLeft" || code === "BracketRight") &&
    BRACKET_CHARACTERS.has(event.key)
  ) {
    return code === "BracketLeft" ? "[" : "]"
  }
  if (event.altKey) {
    const letterOrDigit = usLetterOrDigitAtCode(code)
    if (letterOrDigit) return letterOrDigit
  }
  if (NON_LATIN_SCRIPT_CHARACTER.test(event.key)) {
    const usKey =
      usLetterOrDigitAtCode(code) ?? US_PUNCTUATION_BY_CODE.get(code) ?? null
    if (usKey) return usKey
  }
  return normalizeKeyToken(event.key)
}

/** The letter or digit a US layout types on the key `code` names, if any. */
function usLetterOrDigitAtCode(code: string): string | null {
  const letter = /^Key([A-Z])$/.exec(code)
  if (letter) return letter[1].toLowerCase()
  const digit = /^Digit([0-9])$/.exec(code)
  if (digit) return digit[1]
  return null
}

export function readShortcutSettings(): ShortcutSettings {
  if (typeof window === "undefined") return { ...platformDefaultShortcuts() }

  try {
    const raw = window.localStorage.getItem(SHORTCUTS_STORAGE_KEY)
    if (!raw) return { ...platformDefaultShortcuts() }
    const parsed: unknown = JSON.parse(raw)
    return normalizeSettings(parsed)
  } catch {
    return { ...platformDefaultShortcuts() }
  }
}

export function writeShortcutSettings(settings: ShortcutSettings): void {
  if (typeof window === "undefined") return

  const normalized = normalizeSettings(settings)

  try {
    window.localStorage.setItem(
      SHORTCUTS_STORAGE_KEY,
      JSON.stringify(normalized)
    )
    window.dispatchEvent(new Event(SHORTCUTS_UPDATED_EVENT))
  } catch {
    // Ignore storage failures so UI shortcuts still work in memory.
  }
}

export function shortcutFromKeyboardEvent(
  event: ShortcutEventLike,
  /** When true, allow shortcuts without modifier keys (e.g. plain Enter). */
  allowNoModifier = false
): string | null {
  const keyToken = eventKeyToken(event)
  if (!keyToken || MODIFIER_KEY_SET.has(keyToken)) return null

  if (!allowNoModifier && !event.metaKey && !event.ctrlKey && !event.altKey) {
    return null
  }

  const parts: string[] = []
  // On macOS ⌘ and ⌃ are two keys, and a chord says which it holds. Elsewhere
  // Ctrl is `mod`, the key every default is written with, and the
  // Windows/Super key stands in for it as before.
  if (isMacShortcutPlatform()) {
    if (event.metaKey) parts.push("mod")
    if (event.ctrlKey) parts.push("ctrl")
  } else if (event.metaKey || event.ctrlKey) {
    parts.push("mod")
  }
  if (event.altKey) parts.push("alt")
  if (event.shiftKey) parts.push("shift")
  parts.push(keyToken)

  return parts.join("+")
}

function siblingKeys(keyToken: string): Set<string> {
  const sibling = PHYSICAL_KEY_SIBLINGS[keyToken]
  return sibling ? new Set([keyToken, sibling]) : new Set([keyToken])
}

function matchesNumpadCode(
  event: ShortcutEventLike,
  boundKey: string
): boolean {
  if (boundKey === "=" || boundKey === "+") {
    return event.code === "NumpadAdd"
  }
  if (boundKey === "-" || boundKey === "_") {
    return event.code === "NumpadSubtract"
  }
  return false
}

/**
 * A digit binding must also fire from its own digit-row key on layouts that
 * shift that row. On AZERTY unshifted `Digit0` types `à` and the digit needs
 * Shift, so `mod+0` matches neither spelling on `event.key` alone.
 *
 * `Digit<N>` names one physical key, so this cannot mis-fire the way a bare
 * `Minus`/`Equal` fallback would.
 */
function matchesDigitRowCode(
  event: ShortcutEventLike,
  bound: ParsedShortcut
): boolean {
  if (!DIGIT_KEY_PATTERN.test(bound.key)) return false
  // A binding without Shift claims the position unshifted only: with Shift the
  // digit row yields a character that belongs to someone else — ")" on US, "="
  // on QWERTZ — and claiming it by position makes one press satisfy two
  // bindings. A binding that names Shift (`mod+shift+0`) means exactly that
  // shifted key, which on US reports ")" and is otherwise unreachable.
  if (event.shiftKey && !bound.shift) return false
  // Same reason, for the unshifted half: AZERTY puts `-` on Digit6 and `_` on
  // Digit8, so a bare positional match would let one `Ctrl+-` press satisfy
  // both `mod+-` (by key) and `mod+6` (by code) — and `shortcutsConflict`
  // cannot warn about it, because the recorder serialises from `key` while
  // this matches by `code`. The zoom listener preventDefaults but does not
  // stopPropagation, so both handlers really would run. Decline the position
  // whenever the key typed a character some binding owns by name; `mod+6` is
  // still reachable there as Shift + the digit row, which the surplus-Shift
  // tolerance for digits in `shortcutMatchStrength` already accepts. The same
  // holds shifted: QWERTZ Shift+Digit0 types "=", which `mod+shift+=` owns.
  const typed = eventKeyToken(event)
  if (typed !== null && typed in PHYSICAL_KEY_SIBLINGS) return false
  return event.code === `Digit${bound.key}`
}

export const NUMBERED_TAB_ACTION_IDS = [
  "switch_tab_1",
  "switch_tab_2",
  "switch_tab_3",
  "switch_tab_4",
  "switch_tab_5",
  "switch_tab_6",
  "switch_tab_7",
  "switch_tab_8",
  "switch_tab_9",
] as const satisfies readonly ShortcutActionId[]

/** 0-based index into the visible tab strip, or null when that tab does not exist. */
export function pickNumberedTabId(
  tabIds: readonly string[],
  index: number
): string | null {
  if (!Number.isInteger(index) || index < 0 || index >= tabIds.length) {
    return null
  }
  return tabIds[index] ?? null
}

export function numberedTabIndexFromEvent(
  event: ShortcutEventLike,
  shortcuts: ShortcutSettings
): number | null {
  for (let index = 0; index < NUMBERED_TAB_ACTION_IDS.length; index += 1) {
    const actionId = NUMBERED_TAB_ACTION_IDS[index]
    if (matchShortcutEvent(event, shortcuts[actionId])) {
      return index
    }
  }
  return null
}

/** 0-based index into the space bar of the `switch_space_N` the press fires. */
export function numberedSpaceIndexFromEvent(
  event: ShortcutEventLike,
  shortcuts: Pick<ShortcutSettings, NumberedSpaceActionId>
): number | null {
  for (let index = 0; index < NUMBERED_SPACE_ACTION_IDS.length; index += 1) {
    const binding = shortcuts[NUMBERED_SPACE_ACTION_IDS[index]]
    if (binding && matchShortcutEvent(event, binding)) return index
  }
  return null
}

/** An assistants page key (10.9) an event is. */
export type AssistantShortcut =
  /** The `index`th assistant in the roster's order (0: the primary). */
  | { kind: "switch"; index: number }
  | { kind: "prev" }
  | { kind: "next" }
  /** The assistants in the order they were last opened. */
  | { kind: "cycle" }

export function assistantShortcutFromEvent(
  event: ShortcutEventLike,
  shortcuts: ShortcutSettings
): AssistantShortcut | null {
  for (let index = 0; index < 9; index += 1) {
    const id = ASSISTANT_SHORTCUT_IDS[index]
    if (matchShortcutEvent(event, shortcuts[id])) {
      return { kind: "switch", index }
    }
  }
  if (matchShortcutEvent(event, shortcuts.prev_assistant)) {
    return { kind: "prev" }
  }
  if (matchShortcutEvent(event, shortcuts.next_assistant)) {
    return { kind: "next" }
  }
  if (matchShortcutEvent(event, shortcuts.cycle_assistant)) {
    return { kind: "cycle" }
  }
  return null
}

/**
 * The physical keys a binding's `mod` and `ctrl` ask a macOS press to hold.
 *
 * ⌘Tab and ⌘⇧Tab belong to the macOS app switcher and never reach a window,
 * so a `mod` binding on Tab (the next/previous tab defaults, and any ⌃Tab
 * recorded before `ctrl` existed) has always been pressed with ⌃ there, and
 * still is.
 */
function macModifierKeys(parsed: ParsedShortcut): {
  meta: boolean
  ctrl: boolean
} {
  if (parsed.mod && parsed.key === "tab") return { meta: false, ctrl: true }
  return { meta: parsed.mod, ctrl: parsed.ctrl }
}

/** Whether the press holds exactly the ⌘/Ctrl keys the binding asks for. */
function commandModifiersMatch(
  event: ShortcutEventLike,
  parsed: ParsedShortcut
): boolean {
  if (isMacShortcutPlatform()) {
    const keys = macModifierKeys(parsed)
    return event.metaKey === keys.meta && event.ctrlKey === keys.ctrl
  }
  // One key off macOS: `mod` and `ctrl` both ask for Ctrl. `ctrl` takes Ctrl
  // only; `mod` has always taken the Windows/Super key too.
  if (parsed.ctrl && !event.ctrlKey) return false
  return event.metaKey || event.ctrlKey
    ? parsed.mod || parsed.ctrl
    : !parsed.mod && !parsed.ctrl
}

/**
 * How literally a press spells a binding, or 0 when it does not match at all.
 *
 * The matcher has tolerances: a surplus Shift on `=`/`-` (Shift is how `=`
 * becomes `+`) and on digits (AZERTY needs Shift to type one), and positional
 * fallbacks on the digit row and the numpad. A tolerance lets one press reach a
 * binding that does not spell it, so two bindings can both accept the same
 * press: `mod+=` (through the surplus Shift) and `mod+shift+=` (exactly) both
 * accept Ctrl/Cmd+Shift+=. Ranking the matches lets the literal one win instead
 * of both firing:
 *
 *   - the Shift state is exactly the binding's   (+2)
 *   - the press typed the bound key itself        (+1, vs a digit-row or numpad
 *     position)
 *   - the binding names Ctrl, which the press holds (+4)
 *
 * so 4 is a press that spells a binding without `ctrl` outright, 8 one that
 * spells a `ctrl` binding outright, and 1 the loosest match. The Ctrl rung is
 * above all the others because off macOS `mod` is Ctrl too: `ctrl+1` and
 * `mod+1` both accept Ctrl+1 there, and the binding that names the key takes
 * it. On macOS they are ⌃1 and ⌘1, and only the Tab exception
 * (`macModifierKeys`) lets a `mod` binding see a ⌃ press at all.
 */
export function shortcutMatchStrength(
  event: ShortcutEventLike,
  shortcut: string
): number {
  const parsed = parseShortcut(shortcut)
  if (!parsed) return 0

  const keys = siblingKeys(parsed.key)
  const actualKey = eventKeyToken(event)
  const matchesKey = actualKey !== null && keys.has(actualKey)
  if (
    !matchesKey &&
    !matchesDigitRowCode(event, parsed) &&
    !matchesNumpadCode(event, parsed.key)
  ) {
    return 0
  }

  if (!commandModifiersMatch(event, parsed)) return 0
  if (event.altKey !== parsed.alt) return 0

  // Extra Shift is how `=` becomes `+` (and `-` becomes `_`), and on a shifted
  // digit row it is how you type the digit at all. Require Shift when the
  // binding asked for it; ignore a surplus Shift only in those cases.
  if (parsed.shift) {
    if (!event.shiftKey) return 0
  } else if (
    event.shiftKey &&
    keys.size === 1 &&
    !DIGIT_KEY_PATTERN.test(parsed.key)
  ) {
    return 0
  }

  return (
    1 +
    (event.shiftKey === parsed.shift ? 2 : 0) +
    (matchesKey ? 1 : 0) +
    (parsed.ctrl ? NAMED_CTRL_STRENGTH : 0)
  )
}

const EXACT_MATCH_STRENGTH = 4
const NAMED_CTRL_STRENGTH = 4

/** The most literally any binding can spell this press. */
function topMatchStrength(event: ShortcutEventLike): number {
  return EXACT_MATCH_STRENGTH + (event.ctrlKey ? NAMED_CTRL_STRENGTH : 0)
}

/**
 * The bindings in force, for `matchShortcutEvent` to weigh a tolerated match
 * against. Read through localStorage — one string compare per call, re-parsed
 * only when the stored profile changed — so every listener sees the same
 * profile without each call site threading it through.
 */
let activeBindingsCache: { raw: string | null; bindings: string[] } | null =
  null

function activeShortcutBindings(): string[] {
  let raw: string | null = null
  if (typeof window !== "undefined") {
    try {
      raw = window.localStorage.getItem(SHORTCUTS_STORAGE_KEY)
    } catch {
      raw = null
    }
  }
  if (activeBindingsCache && activeBindingsCache.raw === raw) {
    return activeBindingsCache.bindings
  }
  const bindings = Object.values(readShortcutSettings()).filter(Boolean)
  activeBindingsCache = { raw, bindings }
  return bindings
}

/**
 * Does this press fire `shortcut`?
 *
 * A press that spells the binding as literally as any binding can always
 * does. One that reaches it only through a tolerance (see
 * `shortcutMatchStrength`) does unless another binding in force spells that
 * press more literally; that binding takes it. This is how Ctrl/Cmd+Shift+=
 * enlarges the chat text while Ctrl/Cmd+= still zooms the window, and why
 * unbinding the chat chord hands Shift+= back to the window zoom. It is also
 * how `ctrl+1` takes Ctrl+1 from `mod+1` off macOS, where the two are one
 * chord: a `mod` binding reads Ctrl as itself, a `ctrl` binding names it.
 *
 * `rivals` defaults to the stored shortcut profile; tests pass their own.
 */
export function matchShortcutEvent(
  event: ShortcutEventLike,
  shortcut: string,
  rivals?: Iterable<string>
): boolean {
  const strength = shortcutMatchStrength(event, shortcut)
  if (strength === 0) return false
  if (strength >= topMatchStrength(event)) return true

  for (const rival of rivals ?? activeShortcutBindings()) {
    if (!rival || rival === shortcut) continue
    if (shortcutMatchStrength(event, rival) > strength) return false
  }
  return true
}

/**
 * Two bindings collide when some press fires both. String equality misses
 * that: `mod+=` and `mod++` are different strings for one chord. So probe each
 * side's canonical press through the real matcher, and weigh it the way the
 * matcher does: `mod+=` and `mod+shift+=` both accept Ctrl/Cmd+Shift+=, but
 * only the Shift binding fires on it, so the two coexist. A collision is a
 * binding's own press that the other accepts at least as literally: both
 * fire, or the other takes it. Off macOS `mod+1` and `ctrl+1` are such a pair
 * (Ctrl+1 goes to `ctrl+1`, and `mod+1` has no press left); on macOS they are
 * ⌘1 and ⌃1 and coexist.
 */
export function shortcutsConflict(a: string, b: string): boolean {
  const parsedA = parseShortcut(a)
  const parsedB = parseShortcut(b)
  if (!parsedA || !parsedB) return false

  const probes = [
    [a, b, parsedA],
    [b, a, parsedB],
  ] as const
  for (const [own, other, parsed] of probes) {
    const event = syntheticEvent(parsed)
    const otherStrength = shortcutMatchStrength(event, other)
    if (
      otherStrength > 0 &&
      otherStrength >= shortcutMatchStrength(event, own)
    ) {
      return true
    }
  }
  return false
}

/** The canonical event a binding describes, as the matcher would see it. */
function syntheticEvent(parsed: ParsedShortcut): ShortcutEventLike {
  const keys = isMacShortcutPlatform()
    ? macModifierKeys(parsed)
    : { meta: false, ctrl: parsed.mod || parsed.ctrl }
  return {
    key: parsed.key,
    metaKey: keys.meta,
    ctrlKey: keys.ctrl,
    altKey: parsed.alt,
    shiftKey: parsed.shift,
    // Carry the physical key for digits so the shifted-digit-row tolerance
    // above is visible to conflict checks too.
    ...(DIGIT_KEY_PATTERN.test(parsed.key)
      ? { code: `Digit${parsed.key}` }
      : {}),
  }
}

/**
 * A Ctrl chord typed into the terminal: Ctrl held without ⌘, with focus in the
 * terminal panel. It is the shell's (^C, ^D, and ^1… for programs that read
 * them), so workspace bindings that hold Ctrl stand aside for it (see
 * `withoutCtrlBindings`).
 */
export function isTerminalCtrlPress(
  event: Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "target">
): boolean {
  return (
    event.ctrlKey &&
    !event.metaKey &&
    event.target instanceof Element &&
    event.target.closest('[data-terminal-panel-region="true"]') !== null
  )
}

/**
 * The back (-1) or forward (1) step in the tab in front that a key press asks
 * for (`tab_history_back` / `tab_history_forward`), or null. Left alone when
 * something focused already took the press — the code editor's indent and
 * outdent on ⌘] / ⌘[ — and, for a chord that holds Alt or Ctrl, when it was
 * typed into the terminal: Alt+← and Ctrl+[ mean something to the shell.
 */
export function tabHistoryStepFromEvent(
  event: ShortcutEventLike & Pick<KeyboardEvent, "defaultPrevented" | "target">,
  shortcuts: Pick<ShortcutSettings, "tab_history_back" | "tab_history_forward">
): -1 | 1 | null {
  if (event.defaultPrevented) return null
  const direction = matchShortcutEvent(event, shortcuts.tab_history_back)
    ? -1
    : matchShortcutEvent(event, shortcuts.tab_history_forward)
      ? 1
      : null
  if (direction == null) return null
  if (
    (event.altKey || event.ctrlKey) &&
    event.target instanceof Element &&
    event.target.closest('[data-terminal-panel-region="true"]') !== null
  ) {
    return null
  }
  return direction
}

/**
 * Whether a press of `shortcut` holds Ctrl as a key of its own: a `ctrl`
 * binding, or on macOS a `mod` Tab binding (see `macModifierKeys`). Off macOS
 * a `mod` binding does not count: every app chord there is a Ctrl chord, and
 * Ctrl+J must still close the terminal it was pressed in.
 */
export function shortcutHoldsCtrl(shortcut: string): boolean {
  const parsed = parseShortcut(shortcut)
  if (!parsed) return false
  return isMacShortcutPlatform() ? macModifierKeys(parsed).ctrl : parsed.ctrl
}

/**
 * `shortcuts` with every binding that holds Ctrl unassigned: what a workspace
 * listener reads for a Ctrl press in the terminal (`isTerminalCtrlPress`).
 */
export function withoutCtrlBindings<T extends Partial<ShortcutSettings>>(
  shortcuts: T
): T {
  const next = { ...shortcuts }
  for (const id of Object.keys(next) as (keyof T)[]) {
    const binding = next[id]
    if (typeof binding === "string" && shortcutHoldsCtrl(binding)) {
      next[id] = "" as T[keyof T]
    }
  }
  return next
}

export type ZoomShortcutAction = "in" | "out" | "reset"

export function resolveWindowZoomAction(
  event: ShortcutEventLike,
  shortcuts: Pick<ShortcutSettings, "zoom_in" | "zoom_out" | "zoom_reset">,
  rivals?: Iterable<string>
): ZoomShortcutAction | null {
  if (matchShortcutEvent(event, shortcuts.zoom_in, rivals)) return "in"
  if (matchShortcutEvent(event, shortcuts.zoom_out, rivals)) return "out"
  if (matchShortcutEvent(event, shortcuts.zoom_reset, rivals)) return "reset"
  return null
}

/** Settings → Appearance → Chat text size, from the keyboard. */
export function resolveChatTextZoomAction(
  event: ShortcutEventLike,
  shortcuts: Pick<
    ShortcutSettings,
    "chat_text_zoom_in" | "chat_text_zoom_out" | "chat_text_zoom_reset"
  >,
  rivals?: Iterable<string>
): ZoomShortcutAction | null {
  if (matchShortcutEvent(event, shortcuts.chat_text_zoom_in, rivals)) {
    return "in"
  }
  if (matchShortcutEvent(event, shortcuts.chat_text_zoom_out, rivals)) {
    return "out"
  }
  if (matchShortcutEvent(event, shortcuts.chat_text_zoom_reset, rivals)) {
    return "reset"
  }
  return null
}

function toKeyLabel(keyToken: string): string {
  const common = KEY_LABELS[keyToken]
  if (common) return common

  if (keyToken.length === 1) return keyToken.toUpperCase()
  if (FUNCTION_KEY_PATTERN.test(keyToken)) return keyToken.toUpperCase()

  return keyToken
}

/**
 * The binding as the keyboard shows it. Modifiers come in the order the
 * binding is written (`mod+ctrl+alt+shift`), so on macOS ⌘⌃⌥⇧, not Apple's
 * ⌃⌥⇧⌘: labels across the app have always led with ⌘. Off macOS `mod` and
 * `ctrl` are one key and show as one "Ctrl".
 */
export function formatShortcutLabel(shortcut: string, isMac: boolean): string {
  const parsed = parseShortcut(shortcut)
  if (!parsed) return shortcut

  const modifiers: string[] = []
  if (isMac) {
    const keys = macModifierKeys(parsed)
    if (keys.meta) modifiers.push("⌘")
    if (keys.ctrl) modifiers.push("⌃")
  } else if (parsed.mod || parsed.ctrl) {
    modifiers.push("Ctrl")
  }
  if (parsed.alt) modifiers.push(isMac ? "⌥" : "Alt")
  if (parsed.shift) modifiers.push(isMac ? "⇧" : "Shift")

  const keyLabel = toKeyLabel(parsed.key)

  if (isMac) {
    return `${modifiers.join("")}${keyLabel}`
  }

  if (modifiers.length === 0) return keyLabel
  return `${modifiers.join("+")}+${keyLabel}`
}
