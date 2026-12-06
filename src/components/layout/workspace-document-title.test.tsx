/**
 * The workspace's page title (10.10): the space, the tab in front, the folder
 * and the server, and on the web — where there is no dock to badge — how many
 * assistants have something unread.
 */
import { cleanup, render } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  desktop: false,
  folder: null as { name: string } | null,
  unread: 0,
}))
vi.mock("@/lib/platform", () => ({ isDesktop: () => h.desktop }))
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: h.folder }),
}))
vi.mock("@/contexts/personal-agent-context", () => ({
  usePrimaryAgent: () => ({ snapshot: null, needsOwner: false }),
}))
vi.mock("@/components/layout/sidebar", () => ({
  useAssistantsBadge: () => ({ unreadBots: h.unread, needsOwner: false }),
}))
vi.mock("@/contexts/remote-connection-context", () => ({
  useRemoteConnection: () => null,
}))

import { WorkspaceDocumentTitle } from "./workspace-document-title"

afterEach(() => {
  cleanup()
  h.desktop = false
  h.folder = null
  h.unread = 0
})

describe("the workspace's title", () => {
  it("names the folder, and on the web counts the assistants with unread", () => {
    h.folder = { name: "codeg" }
    const { rerender } = render(<WorkspaceDocumentTitle />)
    expect(document.title).toBe("codeg")
    h.unread = 2
    rerender(<WorkspaceDocumentTitle />)
    expect(document.title).toBe("(2) codeg")
    h.unread = 0
    rerender(<WorkspaceDocumentTitle />)
    expect(document.title).toBe("codeg")
  })

  it("leaves the count to the dock on the desktop", () => {
    h.desktop = true
    h.unread = 3
    render(<WorkspaceDocumentTitle />)
    expect(document.title).toBe("codeg")
  })
})
