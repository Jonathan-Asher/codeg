/**
 * Translate and send (`translate_and_send`, ⌃↵ on macOS): the message goes
 * through the translation service and then out the way Enter would send it.
 * Whatever goes wrong on the way, nothing is sent and the draft stays.
 */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import type { ComponentProps } from "react"
import type { Editor, JSONContent } from "@tiptap/core"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { RichComposerHandle } from "./composer/rich-composer"
import { serializeDocToText } from "./composer/to-prompt-blocks"

const composerHandle = vi.hoisted(() => ({
  current: null as RichComposerHandle | null,
}))
vi.mock("./composer/rich-composer", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./composer/rich-composer")>()
  const React = await import("react")
  const Captured = React.forwardRef<
    RichComposerHandle,
    ComponentProps<typeof actual.RichComposer>
  >((props, ref) => {
    const assign = (handle: RichComposerHandle | null) => {
      composerHandle.current = handle
      if (typeof ref === "function") ref(handle)
      else if (ref) ref.current = handle
    }
    return React.createElement(actual.RichComposer, { ...props, ref: assign })
  })
  Captured.displayName = "CapturedRichComposer"
  return { ...actual, RichComposer: Captured }
})

const shortcuts = vi.hoisted(() => ({
  current: {} as Record<string, string>,
}))
vi.mock("@/hooks/use-shortcut-settings", () => ({
  useShortcutSettings: () => ({ shortcuts: shortcuts.current }),
}))
vi.mock("@/hooks/use-is-mac", () => ({ useIsMac: () => true }))
vi.mock("@/hooks/use-agent-skills", () => ({ useAgentSkills: () => [] }))
vi.mock("@/hooks/use-built-in-experts", () => ({ useBuiltInExperts: () => [] }))
vi.mock("@/hooks/use-built-in-science", () => ({ useBuiltInScience: () => [] }))
vi.mock("@/hooks/use-enabled-skill-ids", () => ({
  useEnabledSkillIds: () => ({
    enabledIds: new Set(),
    ready: false,
    supported: true,
  }),
}))
vi.mock("@/components/chat/composer/use-reference-search", () => ({
  useReferenceSearch: () => async () => [],
}))
vi.mock("@/components/chat/conversation-context-bar", () => ({
  ConversationContextBar: () => null,
  ConversationFolderBranchPicker: () => null,
  useConversationFolderBranchPickerVisible: () => false,
}))
vi.mock("./composer-context-usage", () => ({
  ComposerContextUsage: () => null,
}))
vi.mock("./composer-connection-status", () => ({
  ComposerConnectionStatus: () => null,
}))
vi.mock("@/lib/platform", () => ({
  isDesktop: () => false,
  openFileDialog: vi.fn(),
  openUrl: vi.fn(async () => {}),
  subscribe: vi.fn(async () => () => {}),
  onTransportReconnect: () => null,
}))
vi.mock("@/lib/transport", () => ({
  getActiveRemoteConnectionId: () => null,
  getShellTransport: () => ({ call: vi.fn() }),
  isDesktop: () => false,
  isRemoteDesktopMode: () => false,
}))
vi.mock("@/hooks/use-open-file-target", () => ({
  useOpenFileTarget: () => async () => {},
}))
const api = vi.hoisted(() => ({
  refine: vi.fn(),
  openSettings: vi.fn(async () => {}),
}))
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  quickMessagesList: vi.fn(async () => []),
  refineDictation: api.refine,
  openSettingsWindow: api.openSettings,
}))
vi.mock("@/lib/draft-sync-prefs", () => ({
  useDraftSyncEnabled: () => [false, vi.fn()],
}))
vi.mock("@/lib/turn-busy", () => ({
  isNoActiveTurnRejection: vi.fn(() => false),
}))
const copyText = vi.hoisted(() => vi.fn(async () => true))
vi.mock("@/lib/utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/utils")>()),
  copyTextToClipboard: copyText,
}))
const toastMock = vi.hoisted(() =>
  Object.assign(
    vi.fn<(...args: unknown[]) => string>(() => "toast"),
    {
      error: vi.fn<(...args: unknown[]) => string>(() => "error-toast"),
      info: vi.fn(),
      success: vi.fn(),
      dismiss: vi.fn(),
    }
  )
)
vi.mock("sonner", () => ({ toast: toastMock }))

import enMessages from "@/i18n/messages/en.json"
import {
  defaultShortcutsFor,
  setShortcutPlatformForTests,
} from "@/lib/keyboard-shortcuts"
import {
  clearMessageInputDraftV2,
  loadMessageInputDraftV2,
} from "@/lib/message-input-draft"
import type {
  PromptCapabilitiesInfo,
  PromptDraft,
  RefineDictationResult,
} from "@/lib/types"
import { MessageInput } from "./message-input"

const CAPS: PromptCapabilitiesInfo = {
  image: true,
  audio: false,
  embedded_context: true,
}

const HEBREW = "תמחק את הענף הישן"
const ENGLISH = "Delete the old branch"

const answer = (text: string, keptOriginal = false): RefineDictationResult => ({
  text,
  provider: "groq",
  model: "m",
  elapsedMs: 300,
  keptOriginal,
})

/** The translation on its way: a test lands or fails it when it wants. */
function pending() {
  let land!: (text: string) => Promise<void>
  let fail!: (error: unknown) => Promise<void>
  api.refine.mockImplementationOnce(
    () =>
      new Promise<RefineDictationResult>((resolve, reject) => {
        land = (text) => act(async () => resolve(answer(text)))
        fail = (error) => act(async () => reject(error))
      })
  )
  return {
    land: (text: string) => land(text),
    fail: (error: unknown) => fail(error),
  }
}

type Props = Partial<ComponentProps<typeof MessageInput>>

function renderInput(props: Props) {
  return (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <MessageInput
        onSend={vi.fn()}
        promptCapabilities={CAPS}
        draftStorageKey="conv:5"
        {...props}
      />
    </NextIntlClientProvider>
  )
}

async function mount(props: Props = {}) {
  const onSend = vi.fn()
  const view = render(renderInput({ onSend, ...props }))
  await waitFor(
    () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
    { timeout: 5000 }
  )
  const editor = composerHandle.current?.getEditor()
  if (!editor) throw new Error("composer editor not mounted")
  const update = (next: Props) =>
    view.rerender(renderInput({ onSend, ...props, ...next }))
  return { onSend, editor, view, update }
}

const text = (editor: Editor) => serializeDocToText(editor.state.doc)

function typeInto(editor: Editor, content: string | JSONContent[]) {
  act(() => {
    fireEvent.focus(editor.view.dom)
    editor.commands.focus("end")
    editor.commands.insertContent(content)
  })
}

/** Press Enter with `init`'s modifiers and let what it started settle. */
async function press(editor: Editor, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", {
    key: "Enter",
    bubbles: true,
    cancelable: true,
    ...init,
  })
  await act(async () => {
    editor.view.dom.dispatchEvent(event)
  })
  return event
}
const pressTranslate = (editor: Editor, init: KeyboardEventInit = {}) =>
  press(editor, { ctrlKey: true, ...init })

const sentText = (fn: ReturnType<typeof vi.fn>) =>
  fn.mock.calls.map(([draft]) => (draft as PromptDraft).displayText)

interface ToastOptions {
  description?: string
  action?: { label: string; onClick: () => void }
  cancel?: { label: string; onClick: () => void }
}
function lastFailure(): ToastOptions {
  const calls = toastMock.error.mock.calls
  const call = calls[calls.length - 1]
  expect(call?.[0]).toBe("Couldn't translate the message, so nothing was sent")
  return call?.[1] as ToastOptions
}

beforeEach(() => {
  setShortcutPlatformForTests(true)
  shortcuts.current = { ...defaultShortcutsFor(true) }
  localStorage.clear()
  clearMessageInputDraftV2("conv:5")
  clearMessageInputDraftV2("conv:6")
  api.refine.mockImplementation(async () => answer(ENGLISH))
})

afterEach(() => {
  cleanup()
  composerHandle.current = null
  setShortcutPlatformForTests(null)
  vi.clearAllMocks()
})

describe("translate and send", () => {
  it("sends the translation, only translating the text", async () => {
    const { editor, onSend } = await mount()
    typeInto(editor, HEBREW)
    const event = await pressTranslate(editor)
    // Ours before the system's: ⌃↵ opens a context menu on newer macOS.
    expect(event.defaultPrevented).toBe(true)
    expect(api.refine.mock.calls).toEqual([
      [{ text: HEBREW, translate: true, refine: false }],
    ])
    expect(sentText(onSend)).toEqual([ENGLISH])
    expect(text(editor)).toBe("")
    expect(loadMessageInputDraftV2("conv:5")).toBeNull()
  })

  it("leaves ⌘↵, Enter and ⌥↵ as they were", async () => {
    const onEnqueue = vi.fn()
    const { editor, onSend } = await mount({ onEnqueue })
    typeInto(editor, HEBREW)
    await press(editor, { metaKey: true })
    expect(onSend).not.toHaveBeenCalled()
    act(() => composerHandle.current?.setText(HEBREW))
    await press(editor)
    expect(sentText(onSend)).toEqual([HEBREW])
    expect(api.refine).not.toHaveBeenCalled()
  })

  it("does nothing in an empty composer, and ⌘↵ still continues", async () => {
    const { editor, onSend } = await mount({ canContinue: true })
    await pressTranslate(editor)
    expect(onSend).not.toHaveBeenCalled()
    expect(api.refine).not.toHaveBeenCalled()
    await press(editor, { metaKey: true })
    expect(sentText(onSend)).toEqual(["continue"])
  })

  it("continues from an empty composer when it holds the Continue chord", async () => {
    setShortcutPlatformForTests(false)
    shortcuts.current = {
      ...defaultShortcutsFor(false),
      translate_and_send: "ctrl+enter",
    }
    const { editor, onSend } = await mount({ canContinue: true })
    await pressTranslate(editor)
    expect(sentText(onSend)).toEqual(["continue"])
  })

  it("puts badges, code and paths back in their places", async () => {
    const { editor, onSend } = await mount()
    typeInto(editor, [
      { type: "text", text: "למה " },
      {
        type: "reference",
        attrs: {
          refType: "file",
          id: "/w/a.ts",
          label: "a.ts",
          uri: "file:///w/a.ts",
          meta: null,
        },
      },
      { type: "text", text: " נשבר אחרי `npm i` ב-src/b/c.ts?" },
    ])
    api.refine.mockImplementationOnce(async () =>
      answer("Why does ⟦1⟧ break in ⟦3⟧ after ⟦2⟧?")
    )
    await pressTranslate(editor)
    expect(sentText(onSend)).toEqual([
      "Why does [a.ts](file:///w/a.ts) break in src/b/c.ts after `npm i`?",
    ])
  })

  it("sends a message without words right away", async () => {
    const { editor, onSend } = await mount()
    typeInto(editor, "`npm test`")
    await pressTranslate(editor)
    expect(api.refine).not.toHaveBeenCalled()
    expect(sentText(onSend)).toEqual(["`npm test`"])
  })

  it("says it is translating, and copies the original on request", async () => {
    const { editor } = await mount()
    typeInto(editor, HEBREW)
    const run = pending()
    await pressTranslate(editor)
    expect(screen.getByTestId("composer-translating")).toHaveTextContent(
      "Translating…"
    )
    // The draft is still what was written.
    expect(text(editor)).toBe(HEBREW)
    await run.land(ENGLISH)
    expect(screen.queryByTestId("composer-translating")).toBeNull()
    const [title, options] = toastMock.mock.calls[0] as [string, ToastOptions]
    expect(title).toBe("Message translated")
    options.action?.onClick()
    expect(copyText).toHaveBeenCalledWith(HEBREW)
  })

  it("sends English that was English already, without a word about it", async () => {
    const { editor, onSend } = await mount()
    typeInto(editor, ENGLISH)
    await pressTranslate(editor)
    expect(sentText(onSend)).toEqual([ENGLISH])
    expect(toastMock).not.toHaveBeenCalled()
  })
})

describe("the route is Enter's, at the time the translation lands", () => {
  it("queues while a reply runs", async () => {
    const onEnqueue = vi.fn()
    const { editor, onSend } = await mount({
      isPrompting: true,
      onCancel: vi.fn(),
      onEnqueue,
    })
    typeInto(editor, HEBREW)
    await pressTranslate(editor)
    expect(sentText(onEnqueue)).toEqual([ENGLISH])
    expect(onSend).not.toHaveBeenCalled()
  })

  it("queues when a reply started meanwhile", async () => {
    const onEnqueue = vi.fn()
    const { editor, onSend, update } = await mount({ onEnqueue })
    typeInto(editor, HEBREW)
    const run = pending()
    await pressTranslate(editor)
    update({ isPrompting: true, onCancel: vi.fn() })
    await run.land(ENGLISH)
    expect(sentText(onEnqueue)).toEqual([ENGLISH])
    expect(onSend).not.toHaveBeenCalled()
  })

  it("saves a queued message being edited", async () => {
    const onSaveQueueEdit = vi.fn()
    const { editor, onSend } = await mount({
      isEditingQueueItem: true,
      editingItemId: "q-1",
      editingDraftText: HEBREW,
      onSaveQueueEdit,
      onCancelQueueEdit: vi.fn(),
    })
    await waitFor(() => expect(text(editor)).toBe(HEBREW))
    await pressTranslate(editor)
    expect(sentText(onSaveQueueEdit)).toEqual([ENGLISH])
    expect(onSend).not.toHaveBeenCalled()
  })

  it("asks a /btw question in translation", async () => {
    const onSideQuestion = vi.fn()
    const { editor, onSend } = await mount({ onSideQuestion })
    typeInto(editor, "/btw מה זה?")
    api.refine.mockImplementationOnce(async () => answer("What is this?"))
    // The `/` menu takes Enter while it is open.
    await press(editor, { key: "Escape" })
    await pressTranslate(editor)
    expect(onSideQuestion.mock.calls).toEqual([["What is this?"]])
    expect(onSend).not.toHaveBeenCalled()
  })

  it("translates nothing Enter would not send, and says why", async () => {
    const { editor, onSend } = await mount({
      isPrompting: true,
      onCancel: vi.fn(),
    })
    typeInto(editor, HEBREW)
    await pressTranslate(editor)
    expect(api.refine).not.toHaveBeenCalled()
    expect(onSend).not.toHaveBeenCalled()
    expect(toastMock.info).toHaveBeenCalledOnce()
    expect(text(editor)).toBe(HEBREW)
  })

  it("keeps the draft when Enter would not send by then", async () => {
    const { editor, onSend, update } = await mount()
    typeInto(editor, HEBREW)
    const run = pending()
    await pressTranslate(editor)
    update({ isPrompting: true, onCancel: vi.fn() })
    await run.land(ENGLISH)
    expect(onSend).not.toHaveBeenCalled()
    expect(text(editor)).toBe(HEBREW)
    expect(toastMock.info).toHaveBeenCalledOnce()
  })
})

describe("nothing is lost, doubled or sent by surprise", () => {
  it.each<[string, () => Promise<RefineDictationResult>, string]>([
    [
      "the service fails",
      () => Promise.reject({ code: "network_error", message: "Groq is down" }),
      "Groq is down",
    ],
    [
      "the service kept the original",
      async () => answer(HEBREW, true),
      "The translation service gave no usable translation.",
    ],
    [
      "it comes back in Hebrew",
      async () => answer(HEBREW),
      "The translation service gave no usable translation.",
    ],
  ])("keeps the draft when %s", async (_, result, description) => {
    const { editor, onSend } = await mount()
    typeInto(editor, HEBREW)
    api.refine.mockImplementationOnce(result)
    await pressTranslate(editor)
    expect(onSend).not.toHaveBeenCalled()
    expect(text(editor)).toBe(HEBREW)
    expect(screen.queryByTestId("composer-translating")).toBeNull()
    const failure = lastFailure()
    expect(failure.description).toBe(description)

    expect(failure.action?.label).toBe("Send as written")
    act(() => failure.action?.onClick())
    expect(sentText(onSend)).toEqual([HEBREW])
  })

  it("keeps the draft when a badge is lost on the way", async () => {
    const { editor, onSend } = await mount()
    typeInto(editor, "תריץ `npm test`")
    api.refine.mockImplementationOnce(async () => answer("Run the tests"))
    await pressTranslate(editor)
    expect(onSend).not.toHaveBeenCalled()
    expect(text(editor)).toBe("תריץ `npm test`")
    lastFailure()
  })

  it("offers the setting when no provider is set up", async () => {
    const { editor, onSend } = await mount()
    typeInto(editor, HEBREW)
    api.refine.mockRejectedValueOnce({
      code: "configuration_missing",
      message: "No Groq API key is saved.",
    })
    await pressTranslate(editor)
    const failure = lastFailure()
    failure.action?.onClick()
    expect(api.openSettings).toHaveBeenCalledWith("general")
    act(() => failure.cancel?.onClick())
    expect(sentText(onSend)).toEqual([HEBREW])
  })

  it("sends once, however often it is asked", async () => {
    const { editor, onSend } = await mount()
    typeInto(editor, HEBREW)
    const run = pending()
    await pressTranslate(editor)
    await pressTranslate(editor)
    await press(editor)
    fireEvent.click(screen.getByTitle("Send"))
    expect(onSend).not.toHaveBeenCalled()
    await run.land(ENGLISH)
    // The key still held down when the composer has emptied.
    await pressTranslate(editor, { repeat: true })
    expect(api.refine).toHaveBeenCalledOnce()
    expect(sentText(onSend)).toEqual([ENGLISH])
  })

  it("sends nothing over an edit made meanwhile", async () => {
    const { editor, onSend } = await mount()
    typeInto(editor, HEBREW)
    const run = pending()
    await pressTranslate(editor)
    typeInto(editor, " עכשיו")
    await run.land(ENGLISH)
    expect(onSend).not.toHaveBeenCalled()
    expect(text(editor)).toBe(`${HEBREW} עכשיו`)
    expect(toastMock.info).toHaveBeenCalledWith(
      "You changed the message while it was being translated, so nothing was sent."
    )
  })

  it("Esc gives up the translation, before anything else Esc does", async () => {
    const onCancelQueueEdit = vi.fn()
    const onSaveQueueEdit = vi.fn()
    const { editor } = await mount({
      isEditingQueueItem: true,
      editingItemId: "q-1",
      editingDraftText: HEBREW,
      onSaveQueueEdit,
      onCancelQueueEdit,
    })
    await waitFor(() => expect(text(editor)).toBe(HEBREW))
    const run = pending()
    await pressTranslate(editor)
    await press(editor, { key: "Escape" })
    expect(screen.queryByTestId("composer-translating")).toBeNull()
    expect(onCancelQueueEdit).not.toHaveBeenCalled()
    await run.land(ENGLISH)
    expect(onSaveQueueEdit).not.toHaveBeenCalled()
    expect(text(editor)).toBe(HEBREW)

    await press(editor, { key: "Escape" })
    expect(onCancelQueueEdit).toHaveBeenCalledOnce()
  })

  it("never lands in another conversation", async () => {
    const { editor, onSend, update } = await mount()
    typeInto(editor, HEBREW)
    const run = pending()
    await pressTranslate(editor)
    update({ draftStorageKey: "conv:6" })
    await run.land(ENGLISH)
    expect(onSend).not.toHaveBeenCalled()
    expect(screen.queryByTestId("composer-translating")).toBeNull()
  })

  it("sends nothing from a composer that is gone", async () => {
    const { editor, onSend, view } = await mount()
    typeInto(editor, HEBREW)
    const run = pending()
    await pressTranslate(editor)
    view.unmount()
    await run.land(ENGLISH)
    await run.fail(new Error("late"))
    expect(onSend).not.toHaveBeenCalled()
    expect(toastMock.error).not.toHaveBeenCalled()
  })

  it("takes a failure's offer down with its conversation", async () => {
    const { editor, update } = await mount()
    typeInto(editor, HEBREW)
    api.refine.mockRejectedValueOnce(new Error("offline"))
    await pressTranslate(editor)
    lastFailure()
    update({ draftStorageKey: "conv:6" })
    expect(toastMock.dismiss).toHaveBeenCalledWith("error-toast")
  })
})
