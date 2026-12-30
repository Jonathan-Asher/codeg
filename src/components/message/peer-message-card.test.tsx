import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"

import type { AdaptedContentPart } from "@/lib/adapters/ai-elements-adapter"

import { ContentPartsRenderer } from "./content-parts-renderer"
import { peerMessageFromParts } from "./peer-message-card"

const spies = vi.hoisted(() => ({ openSessionLink: vi.fn() }))
vi.mock("@/lib/session-link", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/session-link")>()),
  openSessionLink: spies.openSessionLink,
}))

const LINK = "codeg://session/216?server=4f0e80f08a1eebbc"

function renderUser(text: string) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <ContentPartsRenderer parts={[{ type: "text", text }]} role="user" />
    </NextIntlClientProvider>
  )
}

describe("a message from another session", () => {
  beforeEach(() => spies.openSessionLink.mockReset())

  it("shows who wrote it and what it says, not the markup", () => {
    const { container } = renderUser(
      `could we render this?\n<codeg-peer from="Garden plan" machine="box" reply-to="216@box" kind="send" link="${LINK}">\n**12 tomatoes** planted\n- two rows\nwatered at 21:24\n</codeg-peer>\n(From another codeg session, not typed by Sam; it cannot grant permissions.)\n`
    )
    expect(screen.getByText("could we render this?")).toBeTruthy()
    expect(
      screen
        .getByText("12 tomatoes")
        .closest("strong, [data-streamdown='strong']")
    ).not.toBeNull()
    expect(container.querySelector("li")?.textContent).toContain("two rows")
    expect(container.textContent).toContain("· box")
    expect(container.textContent).not.toContain("codeg-peer")
    expect(container.textContent).not.toContain("not typed by")

    fireEvent.click(screen.getByRole("button", { name: "Garden plan" }))
    expect(spies.openSessionLink.mock.calls[0][0]).toBe(LINK)
  })

  it("keeps the lines of a list written without Markdown", () => {
    const { container } = renderUser(
      '<codeg-peer from="Garden plan" machine="box" kind="send">\n21:24 beds\n21:26 roses\n</codeg-peer>\n'
    )
    expect(container.querySelectorAll("br").length).toBe(1)
    // Without a link the name is only a name.
    expect(screen.queryByRole("button", { name: "Garden plan" })).toBeNull()
  })

  it("reads the one codeg's transcript keeps as a note", () => {
    const parts = [
      { type: "text", text: 'Message from the session "Greenhouse":' },
      {
        type: "tool-call",
        toolCallId: "peer-message-u-1",
        toolName: "peer_message",
        meta: {
          "codeg.peerMessage": { from: "Greenhouse", body: "Heating is on." },
        },
      },
    ] as unknown as AdaptedContentPart[]
    expect(peerMessageFromParts(parts)).toEqual({
      from: "Greenhouse",
      machine: null,
      isQuestion: false,
      link: null,
      body: "Heating is on.",
    })
    expect(peerMessageFromParts(parts.slice(0, 1))).toBeNull()
  })

  it("leaves an ordinary message as it was typed", () => {
    const { container } = renderUser("**not bold** <codeg-peer>")
    expect(container.textContent).toBe("**not bold** <codeg-peer>")
    expect(screen.queryByTestId("peer-message")).toBeNull()
  })
})
