import { describe, expect, it } from "vitest"

import {
  AUTO_MODE_DENIAL_PREFIX,
  autoModeBlockReason,
  autoModeBlockTarget,
  parseAutoModeBlockRequest,
  parseAutoModeDenialText,
} from "./auto-mode-block"
import {
  isTurnAnswerPart,
  liftAutoModeBlocks,
  type AdaptedContentPart,
  type AdaptedToolCallPart,
} from "@/lib/adapters/ai-elements-adapter"

/** Claude Code 2.1.333's denial, as the Legalix transcript recorded it. */
const DENIAL =
  "Permission for this action was denied by the Claude Code auto mode classifier. Reason: [Destructive or Unwanted Actions]. If you have other tasks that don't depend on this action, continue working on those. IMPORTANT: You *may* attempt to accomplish this action using other tools that might naturally be used to accomplish this goal, e.g. using head instead of cat. But you *should not* attempt to work around this denial in malicious ways, e.g. do not use your ability to run tests to execute non-test actions. You should only try to work around this restriction in reasonable ways that do not attempt to bypass the intent behind this denial. If you believe this capability is essential to complete the user's request, first try a safer method. Get as much of the rest of the task done as you can, then STOP and explain to the user what you were trying to do and why you need this permission. Let the user decide how to proceed. To allow this type of action in the future, the user can add a permission rule for Edit to their settings."

function toolCall(
  overrides: Partial<AdaptedToolCallPart> = {}
): AdaptedToolCallPart {
  return {
    type: "tool-call",
    toolCallId: "toolu_blocked",
    toolName: "Write",
    input: JSON.stringify({
      file_path: "/Users/someone/orch/dispatch/notes.txt",
      content: "notes",
    }),
    state: "output-error",
    errorText: DENIAL,
    output: DENIAL,
    meta: null,
    ...overrides,
  }
}

describe("parseAutoModeDenialText", () => {
  it("reads the reason from Claude Code's exact denial", () => {
    expect(parseAutoModeDenialText(DENIAL)).toBe(
      "[Destructive or Unwanted Actions]"
    )
    // As claude-agent-acp forwards the tool result live: one code block.
    expect(parseAutoModeDenialText("```\n" + DENIAL + "\n```")).toBe(
      "[Destructive or Unwanted Actions]"
    )
    // The transcript's `toolUseResult` spelling.
    expect(parseAutoModeDenialText(`Error: ${DENIAL}`)).toBe(
      "[Destructive or Unwanted Actions]"
    )
    expect(
      parseAutoModeDenialText(
        DENIAL.replace(
          "[Destructive or Unwanted Actions]",
          "[Unauthorized Access]"
        )
      )
    ).toBe("[Unauthorized Access]")
  })

  it("never guesses from text that only looks like a denial", () => {
    expect(parseAutoModeDenialText(null)).toBeNull()
    expect(parseAutoModeDenialText("")).toBeNull()
    // Lower case, reworded, or quoted in the middle of other output.
    expect(parseAutoModeDenialText(DENIAL.toLowerCase())).toBeNull()
    expect(
      parseAutoModeDenialText(
        DENIAL.replace("auto mode classifier", "auto-mode classifier")
      )
    ).toBeNull()
    expect(parseAutoModeDenialText(`grep output: ${DENIAL}`)).toBeNull()
    // The fixed continuation must follow the reason.
    expect(parseAutoModeDenialText(`${AUTO_MODE_DENIAL_PREFIX}[X].`)).toBeNull()
    expect(
      parseAutoModeDenialText(
        "Permission for this action has been denied. Reason: [X]. If you have other tasks"
      )
    ).toBeNull()
  })
})

describe("autoModeBlockReason", () => {
  it("recognizes a transcript's blocked call", () => {
    expect(autoModeBlockReason(toolCall())).toBe(
      "[Destructive or Unwanted Actions]"
    )
  })

  it("recognizes the adapter's live denial report only with its classifier marker", () => {
    const live = {
      errorText: "Permission denied: [Unauthorized Access]",
      meta: {
        claudeCode: {
          toolName: "Bash",
          toolResponse: { decisionReasonType: "classifier" },
        },
      },
    }
    expect(autoModeBlockReason(live)).toBe("[Unauthorized Access]")
    // The same words after a deny rule or dontAsk mode are not a block.
    expect(
      autoModeBlockReason({
        ...live,
        meta: {
          claudeCode: { toolResponse: { decisionReasonType: "rule" } },
        },
      })
    ).toBeNull()
    expect(autoModeBlockReason({ errorText: live.errorText })).toBeNull()
    // The report's message, when it carries Claude Code's own text.
    expect(
      autoModeBlockReason({
        errorText: "Permission denied",
        meta: {
          claudeCode: {
            toolResponse: { decisionReasonType: "classifier", message: DENIAL },
          },
        },
      })
    ).toBe("[Destructive or Unwanted Actions]")
  })

  it("ignores ordinary tool errors", () => {
    expect(
      autoModeBlockReason({ errorText: "ENOENT: no such file", meta: null })
    ).toBeNull()
  })
})

describe("autoModeBlockTarget", () => {
  it("names the command, the file or the URL", () => {
    expect(
      autoModeBlockTarget(JSON.stringify({ command: "rm -rf build" }))
    ).toBe("rm -rf build")
    expect(
      autoModeBlockTarget(
        JSON.stringify({ file_path: "/a/b.txt", content: "x" })
      )
    ).toBe("/a/b.txt")
    expect(
      autoModeBlockTarget(JSON.stringify({ url: "https://example.com/x" }))
    ).toBe("https://example.com/x")
    expect(autoModeBlockTarget(JSON.stringify({ prompt: "x" }))).toBeNull()
    expect(autoModeBlockTarget("not json")).toBeNull()
    expect(autoModeBlockTarget(null)).toBeNull()
  })

  it("keeps a long command to one short line", () => {
    const target = autoModeBlockTarget(
      JSON.stringify({ command: `echo ${"x".repeat(400)}\nls` })
    )
    expect(target).toHaveLength(160)
    expect(target).not.toContain("\n")
  })
})

describe("liftAutoModeBlocks", () => {
  it("puts a notice right after the blocked call and leaves the rest alone", () => {
    const before: AdaptedContentPart = { type: "text", text: "Writing notes" }
    const blocked = toolCall()
    const after = toolCall({
      toolCallId: "toolu_next",
      state: "output-available",
      errorText: undefined,
      output: "ok",
    })
    const parts = liftAutoModeBlocks([before, blocked, after])
    expect(parts).toEqual([
      before,
      blocked,
      {
        type: "auto-mode-block",
        toolCallId: "toolu_blocked",
        toolName: "Write",
        target: "/Users/someone/orch/dispatch/notes.txt",
        reason: "[Destructive or Unwanted Actions]",
      },
      after,
    ])
  })

  it("returns the same array when nothing was blocked", () => {
    const parts: AdaptedContentPart[] = [{ type: "text", text: "hi" }]
    expect(liftAutoModeBlocks(parts)).toBe(parts)
  })

  it("makes the notice an answer part, which a fold keeps in view", () => {
    const [, notice] = liftAutoModeBlocks([toolCall()])
    expect(notice?.type).toBe("auto-mode-block")
    expect(isTurnAnswerPart(notice!)).toBe(true)
  })
})

describe("parseAutoModeBlockRequest", () => {
  const toolCallWith = (autoModeBlock: unknown) => ({
    toolCallId: "toolu_blocked",
    _meta: {
      permission: {
        version: 1,
        title: "Auto mode blocked: Bash",
        autoModeBlock,
      },
    },
  })

  it("reads the record the adapter put on the card", () => {
    expect(
      parseAutoModeBlockRequest(
        toolCallWith({
          version: 1,
          toolName: "Bash",
          reason: "[Unauthorized Access]",
          rule: {
            kind: "command",
            command: "git push",
            label: "the command `git push`",
            scope: "session",
          },
        })
      )
    ).toEqual({
      toolName: "Bash",
      reason: "[Unauthorized Access]",
      rule: { kind: "command", command: "git push" },
      project: null,
    })
  })

  it("reads the project option, only together with a rule", () => {
    const project = {
      file: "/repo/.claude/settings.local.json",
      rule: "Bash(git push)",
    }
    expect(
      parseAutoModeBlockRequest(
        toolCallWith({
          version: 1,
          toolName: "Bash",
          reason: "[X]",
          rule: { kind: "command", command: "git push" },
          project,
        })
      )?.project
    ).toEqual(project)
    expect(
      parseAutoModeBlockRequest(
        toolCallWith({ version: 1, toolName: "Bash", reason: "[X]", project })
      )?.project
    ).toBeNull()
    expect(
      parseAutoModeBlockRequest(
        toolCallWith({
          version: 1,
          toolName: "Bash",
          reason: "[X]",
          rule: { kind: "command", command: "git push" },
          project: { file: "/repo/.claude/settings.local.json" },
        })
      )?.project
    ).toBeNull()
  })

  it("is null for any other request or a reshaped record", () => {
    expect(parseAutoModeBlockRequest({ title: "ls" })).toBeNull()
    expect(parseAutoModeBlockRequest(null)).toBeNull()
    expect(
      parseAutoModeBlockRequest(
        toolCallWith({ version: 2, toolName: "Bash", reason: "[X]" })
      )
    ).toBeNull()
    expect(
      parseAutoModeBlockRequest(toolCallWith({ version: 1, toolName: "Bash" }))
    ).toBeNull()
    // An unknown rule kind drops the rule, not the request.
    expect(
      parseAutoModeBlockRequest(
        toolCallWith({
          version: 1,
          toolName: "Bash",
          reason: "[X]",
          rule: { kind: "everything" },
        })
      )?.rule
    ).toBeNull()
  })
})
