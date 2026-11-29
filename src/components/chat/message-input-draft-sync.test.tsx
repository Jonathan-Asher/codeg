/**
 * The composer's part in draft sync (`lib/draft-sync.ts`): an existing
 * conversation's draft comes from its server and goes to it, another device's
 * draft lands live or is asked about, and a send clears it everywhere.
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
import type { Editor } from "@tiptap/core"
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

vi.mock("@/hooks/use-shortcut-settings", () => ({
  useShortcutSettings: () => ({
    shortcuts: { send_message: "enter", newline_in_message: "shift+enter" },
  }),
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
const events = vi.hoisted(() => ({
  handlers: new Map<string, (payload: unknown) => void>(),
}))
vi.mock("@/lib/platform", () => ({
  isDesktop: () => false,
  openFileDialog: vi.fn(),
  openUrl: vi.fn(async () => {}),
  subscribe: vi.fn(async (event: string, handler: (p: unknown) => void) => {
    events.handlers.set(event, handler)
    return () => events.handlers.delete(event)
  }),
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
const drafts = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
}))
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  quickMessagesList: vi.fn(async () => []),
  getConversationDraft: drafts.get,
  setConversationDraft: drafts.set,
}))
vi.mock("@/lib/turn-busy", () => ({
  isNoActiveTurnRejection: vi.fn(() => false),
}))
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn(), dismiss: vi.fn() },
}))

import enMessages from "@/i18n/messages/en.json"
import { saveDraftSyncEnabled } from "@/lib/draft-sync-prefs"
import { clearMessageInputDraftV2 } from "@/lib/message-input-draft"
import {
  CONVERSATION_DRAFT_CHANGED_EVENT,
  type ConversationDraft,
  type PromptCapabilitiesInfo,
} from "@/lib/types"
import { MessageInput } from "./message-input"

const CAPS: PromptCapabilitiesInfo = {
  image: true,
  audio: false,
  embedded_context: true,
}

function serverDraft(
  text: string,
  rev: number,
  extra: Partial<ConversationDraft> = {}
): ConversationDraft {
  return {
    conversationId: 5,
    text,
    doc: null,
    rev,
    updatedAt: "2026-11-29T10:00:00Z",
    clientId: "ios-1",
    deviceId: "phone",
    deviceName: "iPhone",
    deviceKind: "ios",
    ...extra,
  }
}

async function mount(props: Partial<ComponentProps<typeof MessageInput>> = {}) {
  const onSend = vi.fn()
  const onEnqueue = vi.fn()
  const view = render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <MessageInput
        onSend={onSend}
        onEnqueue={onEnqueue}
        promptCapabilities={CAPS}
        draftStorageKey="conv:5"
        {...props}
      />
    </NextIntlClientProvider>
  )
  await waitFor(
    () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
    { timeout: 5000 }
  )
  const editor = composerHandle.current?.getEditor()
  if (!editor) throw new Error("composer editor not mounted")
  return { onSend, onEnqueue, editor, view }
}

function text(editor: Editor): string {
  return serializeDocToText(editor.state.doc)
}

function typeInto(editor: Editor, content: string) {
  act(() => {
    fireEvent.focus(editor.view.dom)
    editor.commands.insertContent(content)
  })
}

function emit(draft: ConversationDraft) {
  act(() => {
    events.handlers.get(CONVERSATION_DRAFT_CHANGED_EVENT)?.(draft)
  })
}

beforeEach(() => {
  // The composer's own saved drafts are cached in memory too.
  clearMessageInputDraftV2("conv:5")
  clearMessageInputDraftV2("draft:tab-1")
  localStorage.clear()
  drafts.get.mockResolvedValue(null)
  drafts.set.mockImplementation(
    async (params: { text: string; baseRev: number }) => ({
      status: "saved",
      draft: serverDraft(params.text, params.baseRev + 1, {
        clientId: "this-window",
      }),
    })
  )
})

afterEach(() => {
  cleanup()
  composerHandle.current = null
  events.handlers.clear()
  vi.clearAllMocks()
})

describe("draft sync in the composer", () => {
  it("opens with the draft written on another device", async () => {
    drafts.get.mockResolvedValue(serverDraft("from the phone", 3))
    const { editor } = await mount()
    await waitFor(() => expect(text(editor)).toBe("from the phone"))
    expect(drafts.get).toHaveBeenCalledWith(5)
  })

  it("saves what is typed once typing pauses", async () => {
    const { editor } = await mount()
    await waitFor(() => expect(drafts.get).toHaveBeenCalled())
    typeInto(editor, "refactor the parser")
    await waitFor(
      () =>
        expect(drafts.set).toHaveBeenCalledWith(
          expect.objectContaining({
            conversationId: 5,
            text: "refactor the parser",
            baseRev: 0,
            force: false,
            deviceKind: "web",
          })
        ),
      { timeout: 3000 }
    )
    const doc = drafts.set.mock.calls[0][0].doc as { type?: string }
    expect(doc.type).toBe("doc")
  })

  it("takes another device's change live while nothing here is unsaved", async () => {
    drafts.get.mockResolvedValue(serverDraft("check the", 1))
    const { editor } = await mount()
    await waitFor(() => expect(text(editor)).toBe("check the"))
    await waitFor(() =>
      expect(events.handlers.has(CONVERSATION_DRAFT_CHANGED_EVENT)).toBe(true)
    )
    emit(serverDraft("check the logs", 2))
    expect(text(editor)).toBe("check the logs")
    expect(screen.queryByTestId("composer-draft-sync-notice")).toBeNull()
    // Not saved back: it came from the server.
    await new Promise((r) => setTimeout(r, 700))
    expect(drafts.set).not.toHaveBeenCalled()
  })

  it("asks before replacing edits the server has not seen", async () => {
    drafts.get.mockResolvedValue(serverDraft("check the", 1))
    const { editor } = await mount()
    await waitFor(() => expect(text(editor)).toBe("check the"))
    await waitFor(() =>
      expect(events.handlers.has(CONVERSATION_DRAFT_CHANGED_EVENT)).toBe(true)
    )
    act(() => {
      editor.commands.focus("end")
      editor.commands.insertContent(" build")
    })
    emit(serverDraft("check the logs", 2))
    expect(text(editor)).toBe("check the build")
    const notice = screen.getByTestId("composer-draft-sync-notice")
    expect(notice).toHaveTextContent("Draft changed on iPhone")
    fireEvent.click(screen.getByTestId("composer-draft-sync-take"))
    expect(text(editor)).toBe("check the logs")
    expect(screen.queryByTestId("composer-draft-sync-notice")).toBeNull()
  })

  it("Keep mine saves this composer's text over the other device's", async () => {
    drafts.get.mockResolvedValue(serverDraft("check the", 1))
    const { editor } = await mount()
    await waitFor(() => expect(text(editor)).toBe("check the"))
    await waitFor(() =>
      expect(events.handlers.has(CONVERSATION_DRAFT_CHANGED_EVENT)).toBe(true)
    )
    act(() => {
      editor.commands.focus("end")
      editor.commands.insertContent(" build")
    })
    emit(serverDraft("check the logs", 2))
    fireEvent.click(screen.getByTestId("composer-draft-sync-keep"))
    await waitFor(() =>
      expect(drafts.set).toHaveBeenCalledWith(
        expect.objectContaining({ text: "check the build", baseRev: 2 })
      )
    )
    expect(text(editor)).toBe("check the build")
  })

  it("clears the draft everywhere on a send", async () => {
    const { editor, onSend } = await mount()
    await waitFor(() => expect(drafts.get).toHaveBeenCalled())
    typeInto(editor, "ship it")
    act(() => {
      fireEvent.keyDown(editor.view.dom, { key: "Enter" })
    })
    expect(onSend).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(drafts.set).toHaveBeenCalledWith(
        expect.objectContaining({ text: "", doc: null, force: true })
      )
    )
  })

  it("a message queued while the agent works clears it too", async () => {
    const { editor, onEnqueue } = await mount({ isPrompting: true })
    await waitFor(() => expect(drafts.get).toHaveBeenCalled())
    typeInto(editor, "and then this")
    act(() => {
      fireEvent.keyDown(editor.view.dom, { key: "Enter" })
    })
    expect(onEnqueue).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(drafts.set).toHaveBeenCalledWith(
        expect.objectContaining({ text: "", force: true })
      )
    )
  })

  it("leaves a session without a conversation, and a client with sync off, alone", async () => {
    const first = await mount({ draftStorageKey: "draft:tab-1" })
    typeInto(first.editor, "new session")
    await new Promise((r) => setTimeout(r, 700))
    first.view.unmount()

    saveDraftSyncEnabled(false)
    const second = await mount()
    typeInto(second.editor, "kept here")
    await new Promise((r) => setTimeout(r, 700))
    expect(drafts.get).not.toHaveBeenCalled()
    expect(drafts.set).not.toHaveBeenCalled()
    expect(events.handlers.size).toBe(0)
  })
})
