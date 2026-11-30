/**
 * Save for later (`save_to_prompts`, ⌥↵ by default): the composer's text goes
 * to the session's Prompts tab instead of the agent, the composer empties —
 * its stored draft and the draft shared with other devices too — and Undo
 * brings it back. The faint hint beside the send button shows while there is
 * text to save.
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
import {
  serializeDocToDisplayText,
  serializeDocToText,
} from "./composer/to-prompt-blocks"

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
  getDraft: vi.fn(),
  setDraft: vi.fn(),
  create: vi.fn(),
  remove: vi.fn(),
}))
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  quickMessagesList: vi.fn(async () => []),
  getConversationDraft: api.getDraft,
  setConversationDraft: api.setDraft,
  createPreparedPrompt: api.create,
  deletePreparedPrompt: api.remove,
}))
vi.mock("@/lib/turn-busy", () => ({
  isNoActiveTurnRejection: vi.fn(() => false),
}))
const toastMock = vi.hoisted(() =>
  Object.assign(
    vi.fn<(...args: unknown[]) => string>(() => "save-toast"),
    {
      error: vi.fn(),
      info: vi.fn(),
      success: vi.fn(),
      dismiss: vi.fn(),
    }
  )
)
vi.mock("sonner", () => ({ toast: toastMock }))
// The real attachments hook, with images staged by a test: the paste and
// drop pipelines that normally add them need real files.
type ComposerAttachmentsApi = ReturnType<
  typeof import("./composer/use-composer-attachments").useComposerAttachments
>
const attachmentsOverride = vi.hoisted(() => ({
  current: null as Partial<ComposerAttachmentsApi> | null,
}))
vi.mock("./composer/use-composer-attachments", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./composer/use-composer-attachments")>()
  return {
    ...actual,
    useComposerAttachments: (
      ...args: Parameters<typeof actual.useComposerAttachments>
    ) => {
      const real = actual.useComposerAttachments(...args)
      const override = attachmentsOverride.current
      return override ? { ...real, ...override } : real
    },
  }
})

import enMessages from "@/i18n/messages/en.json"
import {
  clearMessageInputDraftV2,
  loadMessageInputDraftV2,
} from "@/lib/message-input-draft"
import type { PreparedPrompt, PromptCapabilitiesInfo } from "@/lib/types"
import { MessageInput } from "./message-input"

const CAPS: PromptCapabilitiesInfo = {
  image: true,
  audio: false,
  embedded_context: true,
}

const DEFAULT_KEYS = {
  send_message: "enter",
  newline_in_message: "shift+enter",
  save_to_prompts: "alt+enter",
}

function preparedPrompt(id: number, content: string): PreparedPrompt {
  return {
    id,
    conversationId: 5,
    content,
    sortOrder: id,
    lastSentAt: null,
    createdAt: "2026-11-30T10:00:00Z",
    updatedAt: "2026-11-30T10:00:00Z",
  }
}

function renderInput(props: Partial<ComponentProps<typeof MessageInput>>) {
  return (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <MessageInput
        onSend={vi.fn()}
        onEnqueue={vi.fn()}
        promptCapabilities={CAPS}
        draftStorageKey="conv:5"
        {...props}
      />
    </NextIntlClientProvider>
  )
}

async function mount(props: Partial<ComponentProps<typeof MessageInput>> = {}) {
  const onSend = vi.fn()
  const view = render(renderInput({ onSend, ...props }))
  await waitFor(
    () => expect(composerHandle.current?.getEditor()).toBeTruthy(),
    { timeout: 5000 }
  )
  const editor = composerHandle.current?.getEditor()
  if (!editor) throw new Error("composer editor not mounted")
  return { onSend, editor, view }
}

function text(editor: Editor): string {
  return serializeDocToText(editor.state.doc)
}

function typeInto(editor: Editor, content: string) {
  act(() => {
    fireEvent.focus(editor.view.dom)
    editor.commands.focus("end")
    editor.commands.insertContent(content)
  })
}

function pressSave(editor: Editor, init: KeyboardEventInit = {}) {
  act(() => {
    fireEvent.keyDown(editor.view.dom, { key: "Enter", altKey: true, ...init })
  })
}

/** The options of the last "Saved to Prompts" toast. */
function savedToast(): {
  description?: string
  action: { label: string; onClick: () => void }
} {
  const calls = toastMock.mock.calls
  const call = calls[calls.length - 1]
  if (!call) throw new Error("no toast")
  expect(call[0]).toBe("Saved to Prompts")
  return call[1] as never
}

beforeEach(() => {
  shortcuts.current = { ...DEFAULT_KEYS }
  clearMessageInputDraftV2("conv:5")
  clearMessageInputDraftV2("conv:6")
  clearMessageInputDraftV2("draft:tab-1")
  localStorage.clear()
  api.getDraft.mockResolvedValue(null)
  api.setDraft.mockImplementation(
    async (params: {
      conversationId: number
      text: string
      baseRev: number
    }) => ({
      status: "saved",
      draft: {
        conversationId: params.conversationId,
        text: params.text,
        doc: null,
        rev: params.baseRev + 1,
        updatedAt: "2026-11-30T10:00:00Z",
        clientId: "this-window",
        deviceId: null,
        deviceName: null,
        deviceKind: "web",
      },
    })
  )
  api.create.mockImplementation(async (_id: number, content: string) =>
    preparedPrompt(41, content)
  )
  api.remove.mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
  composerHandle.current = null
  attachmentsOverride.current = null
  vi.clearAllMocks()
})

describe("the hint", () => {
  it("shows only while the composer has text", async () => {
    const { editor } = await mount()
    expect(screen.queryByTestId("composer-save-hint")).toBeNull()

    typeInto(editor, "rename the flag")
    const hint = screen.getByTestId("composer-save-hint")
    expect(hint).toHaveTextContent("⌥↵")
    expect(hint).toHaveTextContent("Save for later")
    // Faint: the muted ink at reduced strength, beside the send button.
    expect(hint.innerHTML).toContain("text-muted-foreground/60")

    act(() => {
      composerHandle.current?.clear()
    })
    expect(screen.queryByTestId("composer-save-hint")).toBeNull()
  })

  it("follows the configured binding, and goes when it is unassigned", async () => {
    shortcuts.current = { ...DEFAULT_KEYS, save_to_prompts: "mod+shift+enter" }
    const first = await mount()
    typeInto(first.editor, "later")
    expect(screen.getByTestId("composer-save-hint")).toHaveTextContent("⌘⇧↵")
    first.view.unmount()

    shortcuts.current = { ...DEFAULT_KEYS, save_to_prompts: "" }
    const second = await mount()
    typeInto(second.editor, "later")
    expect(screen.queryByTestId("composer-save-hint")).toBeNull()
  })

  it("stays hidden for a new chat, which has no Prompts tab yet", async () => {
    const { editor } = await mount({ draftStorageKey: "draft:tab-1" })
    typeInto(editor, "first message")
    expect(screen.queryByTestId("composer-save-hint")).toBeNull()
    pressSave(editor)
    expect(api.create).not.toHaveBeenCalled()
    expect(text(editor)).toBe("first message")
  })

  it("stays hidden while a queued message is being edited", async () => {
    const { editor } = await mount({
      isEditingQueueItem: true,
      editingItemId: "q-1",
      editingDraftText: "queued text",
      onSaveQueueEdit: vi.fn(),
      onCancelQueueEdit: vi.fn(),
    })
    await waitFor(() => expect(text(editor)).toBe("queued text"))
    expect(screen.queryByTestId("composer-save-hint")).toBeNull()
    pressSave(editor)
    expect(api.create).not.toHaveBeenCalled()
    expect(text(editor)).toBe("queued text")
  })
})

describe("saving", () => {
  it("saves the text, empties the composer and clears the draft everywhere", async () => {
    const { editor, onSend } = await mount()
    await waitFor(() => expect(api.getDraft).toHaveBeenCalled())
    typeInto(editor, "check the retry logic")
    // The local draft is written once typing pauses.
    await waitFor(() =>
      expect(loadMessageInputDraftV2("conv:5")).not.toBeNull()
    )

    pressSave(editor)
    expect(api.create).toHaveBeenCalledWith(5, "check the retry logic")
    await waitFor(() => expect(text(editor)).toBe(""))
    expect(onSend).not.toHaveBeenCalled()
    expect(screen.queryByTestId("composer-save-hint")).toBeNull()

    // Nothing of it lingers: not in this device's draft, not in the shared one.
    await new Promise((r) => setTimeout(r, 400))
    expect(loadMessageInputDraftV2("conv:5")).toBeNull()
    await waitFor(() =>
      expect(api.setDraft).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: 5, text: "", force: true })
      )
    )
    const shared = api.setDraft.mock.calls
    const lastShared = shared[shared.length - 1][0] as { text: string }
    expect(lastShared.text).toBe("")

    const options = savedToast()
    expect(options.action.label).toBe("Undo")
    expect(options.description).toBeUndefined()
  })

  it("does nothing on an empty composer", async () => {
    const { editor } = await mount()
    pressSave(editor)
    act(() => {
      editor.commands.insertContent("   ")
    })
    pressSave(editor)
    expect(api.create).not.toHaveBeenCalled()
    expect(toastMock).not.toHaveBeenCalled()
  })

  it.each([
    ["isComposing", { isComposing: true }],
    ["keyCode 229", { keyCode: 229 }],
  ])("never fires mid-IME-composition (%s)", async (_name, init) => {
    const { editor } = await mount()
    typeInto(editor, "日本語")
    pressSave(editor, init)
    expect(api.create).not.toHaveBeenCalled()
    expect(text(editor)).toBe("日本語")
  })

  it("keeps the text when the save fails", async () => {
    api.create.mockRejectedValue(new Error("server unreachable"))
    const { editor } = await mount()
    typeInto(editor, "keep me")
    pressSave(editor)
    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith("Couldn't save to Prompts", {
        description: "server unreachable",
      })
    )
    expect(text(editor)).toBe("keep me")
    expect(toastMock).not.toHaveBeenCalled()
  })

  it("saves once while a save is on its way", async () => {
    let finish: (prompt: PreparedPrompt) => void = () => {}
    api.create.mockImplementation(
      () => new Promise<PreparedPrompt>((resolve) => (finish = resolve))
    )
    const { editor } = await mount()
    typeInto(editor, "only once")
    pressSave(editor)
    pressSave(editor)
    expect(api.create).toHaveBeenCalledTimes(1)
    await act(async () => finish(preparedPrompt(7, "only once")))
    await waitFor(() => expect(text(editor)).toBe(""))
  })

  it("leaves the composer alone when it changed while the save was on its way", async () => {
    let finish: (prompt: PreparedPrompt) => void = () => {}
    api.create.mockImplementation(
      () => new Promise<PreparedPrompt>((resolve) => (finish = resolve))
    )
    const { editor } = await mount()
    typeInto(editor, "first part")
    pressSave(editor)
    typeInto(editor, " and more")
    await act(async () => finish(preparedPrompt(8, "first part")))
    expect(text(editor)).toBe("first part and more")
    // Undo then only takes the prompt back out.
    act(() => savedToast().action.onClick())
    expect(api.remove).toHaveBeenCalledWith(8)
    expect(text(editor)).toBe("first part and more")
  })
})

describe("undo", () => {
  it("puts the text back and removes the saved prompt", async () => {
    const { editor } = await mount()
    typeInto(editor, "draft the release notes")
    pressSave(editor)
    await waitFor(() => expect(text(editor)).toBe(""))

    act(() => savedToast().action.onClick())
    expect(text(editor)).toBe("draft the release notes")
    expect(api.remove).toHaveBeenCalledWith(41)
    expect(screen.getByTestId("composer-save-hint")).toBeInTheDocument()
  })

  it("keeps what was typed since and adds the saved text after it", async () => {
    const { editor } = await mount()
    typeInto(editor, "saved one")
    pressSave(editor)
    await waitFor(() => expect(text(editor)).toBe(""))
    typeInto(editor, "new one")

    act(() => savedToast().action.onClick())
    expect(text(editor)).toBe("new one\nsaved one")
    expect(api.remove).toHaveBeenCalledWith(41)
  })

  it("says so when the prompt could not be removed", async () => {
    api.remove.mockRejectedValue(new Error("gone away"))
    const { editor } = await mount()
    typeInto(editor, "two places")
    pressSave(editor)
    await waitFor(() => expect(text(editor)).toBe(""))
    act(() => savedToast().action.onClick())
    expect(text(editor)).toBe("two places")
    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith(
        "Couldn't delete the prompt",
        { description: "gone away" }
      )
    )
  })

  it("is withdrawn once the composer shows another conversation", async () => {
    const { editor, view } = await mount()
    typeInto(editor, "for session five")
    pressSave(editor)
    await waitFor(() => expect(text(editor)).toBe(""))
    expect(toastMock.dismiss).not.toHaveBeenCalled()

    view.rerender(renderInput({ draftStorageKey: "conv:6" }))
    expect(toastMock.dismiss).toHaveBeenCalledWith("save-toast")
  })
})

describe("attachments", () => {
  const stagedImage = {
    id: "att-1",
    type: "image" as const,
    data: "aGk=",
    uri: null,
    name: "mock.png",
    mimeType: "image/png",
  }

  it("leaves attached images in the composer and says so", async () => {
    const clearAttachments = vi.fn()
    attachmentsOverride.current = {
      attachments: [stagedImage],
      clearAttachments,
    }
    const { editor } = await mount()
    typeInto(editor, "match this mock")
    pressSave(editor)
    expect(api.create).toHaveBeenCalledWith(5, "match this mock")
    await waitFor(() => expect(text(editor)).toBe(""))
    expect(clearAttachments).not.toHaveBeenCalled()
    expect(savedToast().description).toBe(
      "1 attachment stays in the message box"
    )
  })

  it("keeps a pasted file with no path in the composer, and Undo puts the text around it again", async () => {
    const { editor } = await mount()
    typeInto(editor, "read this ")
    act(() => {
      editor.commands.insertContent({
        type: "reference",
        attrs: {
          refType: "file",
          id: "notes.md",
          label: "notes.md",
          uri: "codeg://embedded/abc123",
          meta: null,
        },
      })
    })
    typeInto(editor, " and summarize")
    const before = serializeDocToDisplayText(editor.state.doc)

    pressSave(editor)
    // The badge's bytes live only here, so the saved text leaves it out.
    expect(api.create).toHaveBeenCalledWith(5, "read this  and summarize")
    await waitFor(() => expect(text(editor)).toBe(""))
    expect(serializeDocToDisplayText(editor.state.doc)).toMatch(
      /^\[notes\.md]\(codeg:\/\/embedded\/abc123\)$/
    )
    expect(savedToast().description).toBe(
      "1 attachment stays in the message box"
    )

    act(() => savedToast().action.onClick())
    expect(serializeDocToDisplayText(editor.state.doc)).toBe(before)
  })
})
