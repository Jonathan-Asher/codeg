import { beforeEach, describe, expect, it, vi } from "vitest"

// The calls draft sync makes: the command names and argument shapes the
// desktop commands (`commands/conversation_drafts`) take, and the JSON bodies
// the web handlers read, which is how a remote window or a browser reaches
// its server (the iPhone sends the same bodies).
const call = vi.hoisted(() => vi.fn())
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call }),
  getShellTransport: () => ({ call }),
  getServerBaseUrl: () => "http://localhost",
  isDesktop: () => true,
  isRemoteDesktopMode: () => false,
  getActiveRemoteConnectionId: () => null,
  notifyRemoteDesktopUnauthorized: vi.fn(),
}))

import { getConversationDraft, setConversationDraft } from "./api"

beforeEach(() => {
  call.mockReset()
  call.mockResolvedValue(undefined)
})

describe("conversation draft API", () => {
  it("reads a conversation's draft", async () => {
    const draft = { conversationId: 7, text: "half", rev: 2 }
    call.mockResolvedValueOnce(draft)
    await expect(getConversationDraft(7)).resolves.toBe(draft)
    expect(call).toHaveBeenCalledWith("get_conversation_draft", {
      conversationId: 7,
    })
  })

  it("saves against the revision last seen", async () => {
    await setConversationDraft({
      conversationId: 7,
      text: "half a thought",
      doc: { type: "doc" },
      baseRev: 2,
      clientId: "page.1",
      deviceId: "dev",
      deviceName: "Studio",
      deviceKind: "desktop",
    })
    expect(call).toHaveBeenCalledWith("set_conversation_draft", {
      conversationId: 7,
      text: "half a thought",
      doc: { type: "doc" },
      baseRev: 2,
      force: false,
      clientId: "page.1",
      deviceId: "dev",
      deviceName: "Studio",
      deviceKind: "desktop",
    })
  })

  it("clears with force", async () => {
    await setConversationDraft({
      conversationId: 7,
      text: "",
      doc: null,
      baseRev: 0,
      force: true,
      clientId: "page.1",
      deviceId: "dev",
      deviceName: null,
      deviceKind: "web",
    })
    expect(call).toHaveBeenCalledWith(
      "set_conversation_draft",
      expect.objectContaining({ text: "", doc: null, force: true })
    )
  })
})
