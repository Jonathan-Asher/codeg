import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { SetConversationDraftParams } from "./api"
import {
  asConversationDraft,
  DRAFT_SYNC_DEBOUNCE_MS,
  DraftSyncController,
  type DraftSyncNotice,
} from "./draft-sync"
import type { ConversationDraft, ConversationDraftSaveResult } from "./types"

const CONV = 7

/** The last item, without `Array.prototype.at` (the project targets ES2020). */
function last<T>(items: readonly T[]): T | undefined {
  return items[items.length - 1]
}

/** A server that keeps the draft the way `conversation_draft_service` does. */
function fakeServer(initial: Partial<ConversationDraft> | null = null) {
  let draft: ConversationDraft | null = initial
    ? {
        conversationId: CONV,
        text: "",
        doc: null,
        rev: 1,
        updatedAt: "2026-11-29T10:00:00Z",
        clientId: "phone.1",
        deviceId: "phone",
        deviceName: "iPhone",
        deviceKind: "ios",
        ...initial,
      }
    : null
  const saves: SetConversationDraftParams[] = []
  const empty = (): ConversationDraft => ({
    conversationId: CONV,
    text: "",
    doc: null,
    rev: 0,
    updatedAt: "",
    clientId: null,
    deviceId: null,
    deviceName: null,
    deviceKind: null,
  })
  return {
    saves,
    get draft() {
      return draft
    },
    load: vi.fn(async () => (draft ? { ...draft } : null)),
    save: vi.fn(
      async (
        params: SetConversationDraftParams
      ): Promise<ConversationDraftSaveResult> => {
        saves.push(params)
        const shown = draft ?? empty()
        if (shown.text === params.text) {
          return { status: "unchanged", draft: { ...shown } }
        }
        if (!params.force && params.baseRev !== shown.rev) {
          return { status: "conflict", draft: { ...shown } }
        }
        draft = {
          conversationId: CONV,
          text: params.text,
          doc: params.doc,
          rev: shown.rev + 1,
          updatedAt: "2026-11-29T10:00:01Z",
          clientId: params.clientId,
          deviceId: params.deviceId,
          deviceName: params.deviceName,
          deviceKind: params.deviceKind,
        }
        return { status: "saved", draft: { ...draft } }
      }
    ),
    /** Another device saves, as its own client would. */
    otherDeviceSaves(text: string, who: Partial<ConversationDraft> = {}) {
      const shown = draft ?? empty()
      draft = {
        ...shown,
        clientId: "phone.1",
        deviceId: "phone",
        deviceName: "iPhone",
        deviceKind: "ios",
        ...who,
        text,
        doc: null,
        rev: shown.rev + 1,
      }
      return { ...draft }
    },
  }
}

function setup(
  server: ReturnType<typeof fakeServer>,
  localText = "",
  deviceId = "desk"
) {
  const composer = { text: localText, ready: true }
  const notices: (DraftSyncNotice | null)[] = []
  const controller = new DraftSyncController({
    conversationId: CONV,
    identity: () => ({
      clientId: "desk.1",
      deviceId,
      deviceName: "Studio",
      deviceKind: "desktop",
    }),
    load: server.load,
    save: server.save,
    readLocal: () =>
      composer.ready
        ? {
            text: composer.text,
            doc: composer.text ? { type: "doc" } : null,
          }
        : null,
    applyRemote: (draft) => {
      composer.text = draft.text
    },
    onNotice: (notice) => notices.push(notice),
  })
  const type = (text: string) => {
    composer.text = text
    controller.localChanged()
  }
  return { composer, controller, notices, type }
}

/** Let timers fire and every save's promise settle. */
async function settle(ms = DRAFT_SYNC_DEBOUNCE_MS) {
  await vi.advanceTimersByTimeAsync(ms)
  await vi.advanceTimersByTimeAsync(0)
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("opening a conversation", () => {
  it("saves a draft this device has when the server has none", async () => {
    const server = fakeServer()
    const { controller } = setup(server, "half a thought")
    await controller.attach()
    await settle(0)
    expect(server.saves).toHaveLength(1)
    expect(server.saves[0]).toMatchObject({
      conversationId: CONV,
      text: "half a thought",
      doc: { type: "doc" },
      baseRev: 0,
      force: false,
      clientId: "desk.1",
      deviceId: "desk",
      deviceName: "Studio",
      deviceKind: "desktop",
    })
    expect(server.draft?.rev).toBe(1)
  })

  it("puts the server's draft into an empty composer", async () => {
    const server = fakeServer({ text: "from the phone", rev: 4 })
    const { controller, composer, notices } = setup(server)
    await controller.attach()
    expect(composer.text).toBe("from the phone")
    expect(notices).toEqual([])
    // Nothing to save back.
    await settle()
    expect(server.saves).toHaveLength(0)
  })

  it("keeps a composer that already says what the server says", async () => {
    const server = fakeServer({ text: "same", rev: 3 })
    const { controller, composer } = setup(server, "same")
    await controller.attach()
    await settle()
    expect(composer.text).toBe("same")
    expect(server.saves).toHaveLength(0)
  })

  it("asks when another device's draft differs from this one's", async () => {
    const server = fakeServer({ text: "phone's", rev: 2 })
    const { controller, composer, notices } = setup(server, "desk's")
    await controller.attach()
    await settle()
    expect(composer.text).toBe("desk's")
    expect(server.saves).toHaveLength(0)
    expect(last(notices)).toEqual({
      deviceName: "iPhone",
      deviceKind: "ios",
      cleared: false,
      rev: 2,
    })
  })

  it("prefers its own draft over an older copy this device saved", async () => {
    const server = fakeServer({ text: "fix th", rev: 5, deviceId: "desk" })
    const { controller, notices } = setup(server, "fix the build")
    await controller.attach()
    await settle(0)
    expect(notices).toEqual([])
    expect(last(server.saves)).toMatchObject({
      text: "fix the build",
      baseRev: 5,
    })
    expect(server.draft?.text).toBe("fix the build")
  })

  it("waits for the composer before weighing the server's draft", async () => {
    const server = fakeServer({ text: "from the phone", rev: 4 })
    const { controller, composer } = setup(server)
    composer.ready = false
    await controller.attach()
    expect(composer.text).toBe("")
    composer.ready = true
    // The next event (or reconnect) settles it.
    controller.receive(server.otherDeviceSaves("from the phone, more"))
    expect(composer.text).toBe("from the phone, more")
  })
})

describe("typing", () => {
  it("saves once typing pauses, with the latest text", async () => {
    const server = fakeServer()
    const { controller, type } = setup(server)
    await controller.attach()
    type("r")
    type("re")
    type("ref")
    await vi.advanceTimersByTimeAsync(DRAFT_SYNC_DEBOUNCE_MS - 1)
    expect(server.saves).toHaveLength(0)
    await settle(1)
    expect(server.saves.map((s) => s.text)).toEqual(["ref"])
    type("refactor")
    await settle()
    expect(server.saves.map((s) => [s.text, s.baseRev])).toEqual([
      ["ref", 0],
      ["refactor", 1],
    ])
  })

  it("saves again after a save that was on its way when typing went on", async () => {
    const server = fakeServer()
    const gate: { release?: () => void } = {}
    const slow = server.save.getMockImplementation()!
    server.save.mockImplementationOnce(
      (params) =>
        new Promise((resolve) => {
          gate.release = () => resolve(slow(params))
        })
    )
    const { controller, type } = setup(server)
    await controller.attach()
    type("one")
    await settle()
    expect(server.saves).toHaveLength(0) // the slow save has not landed yet
    type("one two")
    await settle()
    gate.release?.()
    await settle(0)
    await settle(0)
    expect(server.draft?.text).toBe("one two")
    expect(server.draft?.rev).toBe(2)
  })
})

describe("another device's draft", () => {
  it("applies live while this composer holds what was last in sync", async () => {
    const server = fakeServer()
    const { controller, composer, type, notices } = setup(server)
    await controller.attach()
    type("check the")
    await settle()
    controller.receive(server.otherDeviceSaves("check the logs"))
    expect(composer.text).toBe("check the logs")
    expect(notices).toEqual([])
  })

  it("never overwrites unsaved edits: it asks, and saves nothing meanwhile", async () => {
    const server = fakeServer()
    const { controller, composer, type, notices } = setup(server)
    await controller.attach()
    type("check the")
    await settle()
    type("check the build") // not saved yet
    controller.receive(server.otherDeviceSaves("check the logs"))
    expect(composer.text).toBe("check the build")
    expect(last(notices)?.deviceName).toBe("iPhone")
    type("check the build now")
    await settle()
    expect(server.saves.map((s) => s.text)).toEqual(["check the"])
  })

  it("Use it takes the other device's draft", async () => {
    const server = fakeServer()
    const { controller, composer, type, notices } = setup(server)
    await controller.attach()
    type("mine")
    controller.receive(server.otherDeviceSaves("theirs"))
    controller.takeRemote()
    expect(composer.text).toBe("theirs")
    expect(last(notices)).toBeNull()
    // In sync now: the next remote change applies live.
    controller.receive(server.otherDeviceSaves("theirs, again"))
    expect(composer.text).toBe("theirs, again")
  })

  it("Keep mine saves this composer over it", async () => {
    const server = fakeServer()
    const { controller, composer, type, notices } = setup(server)
    await controller.attach()
    type("mine")
    const theirs = server.otherDeviceSaves("theirs")
    controller.receive(theirs)
    controller.keepLocal()
    await settle(0)
    expect(last(notices)).toBeNull()
    expect(composer.text).toBe("mine")
    expect(last(server.saves)).toMatchObject({
      text: "mine",
      baseRev: theirs.rev,
    })
    expect(server.draft?.text).toBe("mine")
  })

  it("a refused save asks about the newer draft", async () => {
    const server = fakeServer()
    const { controller, type, notices } = setup(server)
    await controller.attach()
    type("desk")
    // The phone saved while the desk's debounce ran, and its event was
    // missed (the desk learns from the refusal).
    server.otherDeviceSaves("phone")
    await settle()
    expect(last(server.saves)?.text).toBe("desk")
    expect(server.draft?.text).toBe("phone")
    expect(last(notices)).toMatchObject({ deviceName: "iPhone", rev: 1 })
  })

  it("ignores its own echo and anything older than what it knows", async () => {
    const server = fakeServer()
    const { controller, composer, type } = setup(server)
    await controller.attach()
    type("mine")
    await settle()
    const own = server.draft!
    controller.receive({ ...own, text: "something else" })
    expect(composer.text).toBe("mine")
    controller.receive({ ...own, clientId: "phone.1", text: "old", rev: 0 })
    expect(composer.text).toBe("mine")
    controller.receive({ ...own, conversationId: CONV + 1, rev: 99 })
    expect(composer.text).toBe("mine")
  })

  it("a send elsewhere empties a composer that was in sync", async () => {
    const server = fakeServer({ text: "ship it", rev: 1 })
    const { controller, composer, notices } = setup(server)
    await controller.attach()
    expect(composer.text).toBe("ship it")
    controller.receive(server.otherDeviceSaves(""))
    expect(composer.text).toBe("")
    expect(notices).toEqual([])
  })

  it("a send elsewhere asks before emptying unsaved edits", async () => {
    const server = fakeServer({ text: "ship it", rev: 1 })
    const { controller, composer, type, notices } = setup(server)
    await controller.attach()
    type("ship it now")
    controller.receive(server.otherDeviceSaves(""))
    expect(composer.text).toBe("ship it now")
    expect(last(notices)).toMatchObject({ cleared: true })
  })
})

describe("sending", () => {
  it("clears the draft everywhere, whatever the revision", async () => {
    const server = fakeServer()
    const { controller, composer, type, notices } = setup(server)
    await controller.attach()
    type("go")
    await settle()
    // The phone changed it, the desk was asked, and sent anyway.
    type("go now")
    controller.receive(server.otherDeviceSaves("go later"))
    composer.text = ""
    controller.sent()
    await settle(0)
    expect(last(notices)).toBeNull()
    expect(last(server.saves)).toMatchObject({
      text: "",
      doc: null,
      force: true,
    })
    expect(server.draft?.text).toBe("")
    // The next message starts a new draft on top of the clear.
    type("next")
    await settle()
    expect(server.draft).toMatchObject({ text: "next", rev: 4 })
  })

  it("clears after a save that was on its way", async () => {
    const server = fakeServer()
    const gate: { release?: () => void } = {}
    const real = server.save.getMockImplementation()!
    server.save.mockImplementationOnce(
      (params) =>
        new Promise((resolve) => {
          gate.release = () => resolve(real(params))
        })
    )
    const { controller, composer, type } = setup(server)
    await controller.attach()
    type("almost")
    await settle()
    composer.text = ""
    controller.sent()
    gate.release?.()
    await settle(0)
    await settle(0)
    expect(server.saves.map((s) => [s.text, s.force])).toEqual([
      ["almost", false],
      ["", true],
    ])
    expect(server.draft?.text).toBe("")
  })
})

describe("paused (a queued message is being edited)", () => {
  it("saves, applies and clears nothing until it resumes", async () => {
    const server = fakeServer()
    const { controller, composer, type } = setup(server)
    await controller.attach()
    controller.setPaused(true)
    type("queued item text")
    controller.sent()
    const theirs = server.otherDeviceSaves("theirs")
    controller.receive(theirs)
    await settle()
    expect(server.saves).toHaveLength(0)
    expect(composer.text).toBe("queued item text")
    composer.text = ""
    controller.setPaused(false)
    expect(composer.text).toBe("theirs")
  })

  it("puts a question away while paused and asks again after", async () => {
    const server = fakeServer()
    const { controller, composer, type, notices } = setup(server)
    await controller.attach()
    type("mine")
    controller.receive(server.otherDeviceSaves("theirs"))
    expect(last(notices)).not.toBeNull()
    controller.setPaused(true)
    expect(last(notices)).toBeNull()
    controller.setPaused(false)
    expect(composer.text).toBe("mine")
    expect(last(notices)).toMatchObject({ deviceName: "iPhone" })
  })
})

describe("after a reconnect", () => {
  it("catches up with a draft saved while it was away", async () => {
    const server = fakeServer()
    const { controller, composer, type } = setup(server)
    await controller.attach()
    type("before")
    await settle()
    server.otherDeviceSaves("while away")
    await controller.attach()
    expect(composer.text).toBe("while away")
  })

  it("saves what was typed while the server could not be reached", async () => {
    const server = fakeServer()
    const { controller, type } = setup(server)
    await controller.attach()
    type("before")
    await settle()
    server.save.mockRejectedValueOnce(new Error("offline"))
    type("before and during")
    await settle()
    expect(server.draft?.text).toBe("before")
    await controller.attach()
    await settle(0)
    expect(server.draft?.text).toBe("before and during")
  })
})

describe("asConversationDraft", () => {
  it("takes a draft event's payload and refuses anything else", () => {
    expect(
      asConversationDraft({
        conversationId: 3,
        text: "hi",
        doc: null,
        rev: 2,
        updatedAt: "2026-11-29T10:00:00Z",
        clientId: "a",
        deviceId: null,
        deviceName: "Studio",
        deviceKind: "desktop",
      })
    ).toMatchObject({ conversationId: 3, text: "hi", rev: 2, deviceId: null })
    expect(asConversationDraft(null)).toBeNull()
    expect(asConversationDraft({ conversationId: "3", text: "", rev: 1 })).toBe(
      null
    )
    expect(asConversationDraft({ conversationId: 3, rev: 1 })).toBeNull()
  })
})
