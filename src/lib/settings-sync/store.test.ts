import { afterEach, describe, expect, it } from "vitest"

import {
  SYNC_STATE_KEY,
  clearPending,
  isGroupSynced,
  isSectionSynced,
  markPending,
  parseSyncState,
  readSyncState,
  setGroupSynced,
  subscribeSyncState,
} from "./store"
import { SYNC_GROUPS, SYNC_GROUP_SECTIONS, SYNC_SECTIONS } from "./sections"

afterEach(() => window.localStorage.clear())

describe("sync sections", () => {
  it("puts every section in exactly one group", () => {
    for (const section of SYNC_SECTIONS) {
      const groups = SYNC_GROUPS.filter((g) =>
        SYNC_GROUP_SECTIONS[g].includes(section)
      )
      expect(groups, section).toHaveLength(1)
    }
  })
})

describe("settings sync store", () => {
  it("reads a damaged value as nothing", () => {
    window.localStorage.setItem(SYNC_STATE_KEY, "{not json")
    expect(readSyncState()).toEqual({ synced: {}, pending: {} })
    expect(
      parseSyncState({
        synced: { agentTools: true, nope: true, talk: "yes" },
        pending: {
          "7": { sections: ["talk", "github_accounts", "talk"] },
          box: { sections: ["talk"] },
          "8": { sections: [] },
          "9": { sections: ["dictation"], dictationKey: "leak" },
        },
      })
    ).toEqual({
      synced: { agentTools: true },
      pending: {
        "7": { sections: ["talk"] },
        "9": { sections: ["dictation"] },
      },
    })
  })

  it("turns groups on and off, and forgets what an off group still owed", () => {
    setGroupSynced("agentTools", true)
    setGroupSynced("talk", true)
    markPending(7, ["feedback", "talk"], "skip")
    expect(isGroupSynced("agentTools")).toBe(true)
    expect(isSectionSynced("question")).toBe(true)
    expect(isSectionSynced("dictation")).toBe(false)

    setGroupSynced("agentTools", false)

    expect(isGroupSynced("agentTools")).toBe(false)
    expect(readSyncState().pending).toEqual({ "7": { sections: ["talk"] } })
  })

  it("keeps the key change a missed save made until another one replaces it", () => {
    markPending(7, ["dictation"], "copy")
    // A later save that did not touch the key still owes the earlier one.
    markPending(7, ["dictation", "talk"], "skip")
    expect(readSyncState().pending["7"]).toEqual({
      sections: ["dictation", "talk"],
      dictationKey: "copy",
    })
    markPending(7, ["dictation"], "remove")
    expect(readSyncState().pending["7"].dictationKey).toBe("remove")
  })

  it("clears what reached a server, and the server once nothing is left", () => {
    markPending(7, ["dictation", "talk"], "copy")
    markPending(8, ["talk"], "skip")

    clearPending(7, ["dictation"])
    expect(readSyncState().pending["7"]).toEqual({ sections: ["talk"] })

    clearPending(7, ["talk"])
    expect(readSyncState().pending["7"]).toBeUndefined()
    // Another server's entry is its own.
    expect(readSyncState().pending["8"]).toEqual({ sections: ["talk"] })
  })

  it("never stores a value, only section names", () => {
    markPending(7, ["dictation"], "copy")
    const raw = window.localStorage.getItem(SYNC_STATE_KEY) ?? ""
    expect(raw).not.toMatch(/apiKey|gsk_/)
  })

  it("tells this window's subscribers about a change", () => {
    let calls = 0
    const unsubscribe = subscribeSyncState(() => {
      calls += 1
    })
    setGroupSynced("talk", true)
    unsubscribe()
    setGroupSynced("talk", false)
    expect(calls).toBe(1)
  })
})
