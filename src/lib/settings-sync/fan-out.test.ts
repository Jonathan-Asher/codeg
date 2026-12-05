import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { RemoteWorkspaceConnection } from "@/lib/types"

const h = vi.hoisted(() => ({
  applyLocally: vi.fn(),
  push: vi.fn(),
  listConnections: vi.fn(),
}))
vi.mock("./api", () => ({
  applySyncedSettingsLocally: h.applyLocally,
  pushSyncedSettings: h.push,
}))
vi.mock("@/lib/remote-workspace", () => ({
  listRemoteWorkspaceConnections: h.listConnections,
}))

import type { SyncPushOutcome } from "./api"
import {
  fanOutSave,
  localSectionsFor,
  pushKeyAction,
  retryPendingSyncs,
  type SyncServer,
} from "./fan-out"
import { markPending, readSyncState, setGroupSynced } from "./store"

const KEY = "gsk_typed_in_the_box_window"
const BOX: SyncServer = { id: 7, name: "Box" }
const LAB: SyncServer = { id: 8, name: "Lab" }

function outcome(
  status: SyncPushOutcome["status"],
  extra: Partial<SyncPushOutcome> = {}
): SyncPushOutcome {
  return {
    status,
    applied: [],
    unsupported: [],
    failed: [],
    legacy: false,
    message: null,
    ...extra,
  }
}

function connection(server: SyncServer): RemoteWorkspaceConnection {
  return {
    id: server.id,
    name: server.name,
    base_url: `http://${server.name}.example`,
    token: "secret",
    headers: [],
    sort_order: server.id,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
  }
}

beforeEach(() => {
  h.applyLocally.mockReset().mockImplementation(async (sections: object) => ({
    version: 1,
    applied: Object.keys(sections),
    unsupported: [],
    failed: [],
  }))
  h.push.mockReset().mockResolvedValue(outcome("ok"))
  h.listConnections
    .mockReset()
    .mockResolvedValue([connection(BOX), connection(LAB)])
})

afterEach(() => window.localStorage.clear())

describe("pushKeyAction", () => {
  it("sends the key when the save set it, or when this machine saved", () => {
    expect(pushKeyAction(true, undefined)).toBe("copy")
    expect(pushKeyAction(false, undefined)).toBe("skip")
    expect(pushKeyAction(false, { action: "set", apiKey: KEY })).toBe("copy")
    expect(pushKeyAction(true, { action: "remove" })).toBe("remove")
    expect(pushKeyAction(false, { action: "remove" })).toBe("remove")
  })
})

describe("localSectionsFor", () => {
  it("adds a typed key, or its removal, to the dictation values", () => {
    const values = { dictation: { provider: "groq", refine: true } }
    expect(
      localSectionsFor({
        sections: ["dictation"],
        values,
        dictationKey: { action: "set", apiKey: KEY },
      })
    ).toEqual({ dictation: { provider: "groq", refine: true, apiKey: KEY } })
    expect(
      localSectionsFor({
        sections: ["dictation"],
        values,
        dictationKey: { action: "remove" },
      })
    ).toEqual({ dictation: { provider: "groq", refine: true, apiKey: "" } })
    expect(localSectionsFor({ sections: ["dictation"], values })).toEqual(
      values
    )
  })
})

describe("fanOutSave", () => {
  it("from this machine: copies to every saved server, with this machine's key", async () => {
    const results = await fanOutSave({
      sourceId: null,
      sections: ["feedback", "dictation"],
      values: { feedback: { enabled: true }, dictation: { provider: "groq" } },
      servers: [BOX, LAB],
      localName: "This Mac",
    })

    expect(h.applyLocally).not.toHaveBeenCalled()
    expect(h.push).toHaveBeenCalledTimes(2)
    expect(h.push).toHaveBeenCalledWith(7, ["feedback", "dictation"], "copy")
    expect(h.push).toHaveBeenCalledWith(8, ["feedback", "dictation"], "copy")
    expect(results.map((r) => [r.name, r.status])).toEqual([
      ["Box", "ok"],
      ["Lab", "ok"],
    ])
  })

  it("from a server's window: writes here first, then the others, never back to the source", async () => {
    markPending(7, ["dictation"], "copy")

    const results = await fanOutSave({
      sourceId: 7,
      sections: ["dictation"],
      values: { dictation: { provider: "openai", model: "" } },
      dictationKey: { action: "set", apiKey: KEY },
      servers: [BOX, LAB],
      localName: "This Mac",
    })

    expect(h.applyLocally).toHaveBeenCalledWith({
      dictation: { provider: "openai", model: "", apiKey: KEY },
    })
    // The key reached this machine's backend; the push reads it from there.
    expect(h.push).toHaveBeenCalledTimes(1)
    expect(h.push).toHaveBeenCalledWith(8, ["dictation"], "copy")
    expect(JSON.stringify(h.push.mock.calls)).not.toContain(KEY)
    expect(results.map((r) => [r.serverId, r.status])).toEqual([
      ["local", "ok"],
      [8, "ok"],
    ])
    // The source holds the newest values: nothing is owed to it any more.
    expect(readSyncState().pending["7"]).toBeUndefined()
  })

  it("from a server's window without a typed key: leaves the others' keys alone", async () => {
    await fanOutSave({
      sourceId: 7,
      sections: ["dictation"],
      values: { dictation: { provider: "groq" } },
      servers: [BOX, LAB],
      localName: "This Mac",
    })
    expect(h.applyLocally).toHaveBeenCalledWith({
      dictation: { provider: "groq" },
    })
    expect(h.push).toHaveBeenCalledWith(8, ["dictation"], "skip")
  })

  it("does not copy on when the copy on this machine failed", async () => {
    h.applyLocally.mockRejectedValue(new Error("disk full"))

    const results = await fanOutSave({
      sourceId: 7,
      sections: ["talk"],
      values: { talk: { language: "he", address: "auto" } },
      servers: [BOX, LAB],
      localName: "This Mac",
    })

    expect(h.push).not.toHaveBeenCalled()
    expect(results).toEqual([
      expect.objectContaining({ serverId: "local", status: "failed" }),
      expect.objectContaining({ serverId: 8, status: "skipped" }),
    ])
  })

  it("queues what an offline, outdated or refusing server missed, and not a server error", async () => {
    h.push.mockImplementation(async (id: number) =>
      id === 7
        ? outcome("unreachable", { message: "connection refused" })
        : outcome("failed", { message: "database is locked" })
    )

    const results = await fanOutSave({
      sourceId: null,
      sections: ["dictation"],
      values: { dictation: { provider: "groq" } },
      dictationKey: { action: "remove" },
      servers: [BOX, LAB],
      localName: "This Mac",
    })

    expect(results.map((r) => r.status)).toEqual(["unreachable", "failed"])
    expect(readSyncState().pending).toEqual({
      "7": { sections: ["dictation"], dictationKey: "remove" },
    })
  })

  it("keeps only the sections an older server lacked", async () => {
    markPending(7, ["feedback"], "skip")
    h.push.mockResolvedValue(
      outcome("partial", {
        applied: ["feedback", "question"],
        unsupported: ["session_info"],
        legacy: true,
      })
    )

    await fanOutSave({
      sourceId: null,
      sections: ["feedback", "question", "session_info"],
      values: {},
      servers: [BOX],
      localName: "This Mac",
    })

    expect(readSyncState().pending).toEqual({
      "7": { sections: ["session_info"] },
    })
  })

  it("reports a push the backend could not even start", async () => {
    h.push.mockRejectedValue({
      code: "not_found",
      message: "Remote connection 7 not found",
    })
    const [result] = await fanOutSave({
      sourceId: null,
      sections: ["talk"],
      values: {},
      servers: [BOX],
      localName: "This Mac",
    })
    expect(result).toMatchObject({ serverId: 7, status: "failed" })
    expect(result.message).toContain("not found")
  })
})

describe("retryPendingSyncs", () => {
  it("copies what each server missed, with the key change it owes", async () => {
    setGroupSynced("dictation", true)
    setGroupSynced("talk", true)
    markPending(7, ["dictation", "talk"], "copy")

    const results = await retryPendingSyncs()

    expect(h.push).toHaveBeenCalledWith(7, ["dictation", "talk"], "copy")
    expect(results).toEqual([
      expect.objectContaining({ serverId: 7, status: "ok" }),
    ])
    expect(readSyncState().pending).toEqual({})
  })

  it("drops what is no longer synced, and servers that are no longer saved", async () => {
    setGroupSynced("talk", true)
    markPending(7, ["talk", "feedback"], "skip")
    markPending(99, ["talk"], "skip")

    await retryPendingSyncs()

    expect(h.push).toHaveBeenCalledTimes(1)
    expect(h.push).toHaveBeenCalledWith(7, ["talk"], "skip")
    expect(readSyncState().pending).toEqual({})
  })

  it("keeps the entry while the server is still away", async () => {
    setGroupSynced("talk", true)
    markPending(7, ["talk"], "skip")
    h.push.mockResolvedValue(outcome("unreachable"))

    await retryPendingSyncs({ only: 7 })

    expect(readSyncState().pending["7"]).toEqual({ sections: ["talk"] })
  })

  it("tries only the server asked for, or all but the one excluded", async () => {
    setGroupSynced("talk", true)
    markPending(7, ["talk"], "skip")
    markPending(8, ["talk"], "skip")

    await retryPendingSyncs({ exclude: 7 })
    expect(h.push.mock.calls.map((c) => c[0])).toEqual([8])

    h.push.mockClear()
    await retryPendingSyncs({ only: 7 })
    expect(h.push.mock.calls.map((c) => c[0])).toEqual([7])
  })

  it("asks nothing of anyone when nothing is pending", async () => {
    expect(await retryPendingSyncs()).toEqual([])
    expect(h.listConnections).not.toHaveBeenCalled()
    expect(h.push).not.toHaveBeenCalled()
  })
})
