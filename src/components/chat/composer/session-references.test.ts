import { Editor } from "@tiptap/core"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { DbConversationSummary } from "@/lib/types"

import { buildComposerExtensions } from "./editor-config"
import { insertSessionReferences } from "./session-references"

const session = (id: number) =>
  ({
    id,
    title: `S${id}`,
    agent_type: "codex",
    status: "completed",
    git_branch: null,
  }) as DbConversationSummary

describe("insertSessionReferences", () => {
  let editor: Editor

  beforeEach(() => {
    editor = new Editor({ extensions: buildComposerExtensions() })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    editor.destroy()
  })

  /** The text with each badge as [label], `|` where the caret is. */
  function text(): string {
    const { doc, selection } = editor.state
    let out = ""
    doc.descendants((node, pos) => {
      if (node.isText) {
        const at = selection.to - pos
        const value = node.text ?? ""
        out +=
          at > 0 && at <= value.length
            ? `${value.slice(0, at)}|${value.slice(at)}`
            : value
      } else if (node.type.name === "reference") {
        out += `[${node.attrs.label}]`
      }
    })
    return out
  }
  function write(value: string, caret?: number) {
    editor.commands.setContent(value)
    editor.commands.setTextSelection(caret ?? value.length + 1)
  }

  it("inserts a badge each, in the order given, ready to type on", () => {
    expect(insertSessionReferences(editor, [3, 1, 2].map(session))).toBe(3)
    expect(text()).toBe("[S3] [S1] [S2] |")
  })

  it("goes where the caret is, words kept apart from it", () => {
    write("compare these", 8)
    insertSessionReferences(editor, [1, 2].map(session))
    expect(text()).toBe("compare [S1] [S2] |these")

    write("onetwo", 4)
    insertSessionReferences(editor, [session(3)])
    expect(text()).toBe("one [S3] |two")
  })

  it("goes to the end while nobody has placed a caret", () => {
    write("a saved draft", 1)
    insertSessionReferences(editor, [session(1)], { atEnd: true })
    expect(text()).toBe("a saved draft [S1] |")
  })

  it("replaces nothing that is selected", () => {
    write("keep this text")
    editor.commands.setTextSelection({ from: 6, to: 10 })
    insertSessionReferences(editor, [session(1)])
    expect(text()).toBe("keep this [S1] |text")
  })

  it("leaves out sessions the message mentions, and doubles", () => {
    insertSessionReferences(editor, [1, 2].map(session))
    expect(insertSessionReferences(editor, [2, 3, 3, 1].map(session))).toBe(1)
    expect(text()).toBe("[S1] [S2] [S3] |")
    expect(insertSessionReferences(editor, [2, 3].map(session))).toBe(0)
    expect(text()).toBe("[S1] [S2] [S3] |")
  })

  it("is one undo step, apart from what was typed just before", () => {
    editor.commands.insertContent("see ")
    insertSessionReferences(editor, [1, 2, 3].map(session))
    expect(text()).toBe("see [S1] [S2] [S3] |")
    editor.commands.undo()
    expect(text()).toBe("see |")
    editor.commands.redo()
    expect(text()).toContain("[S1] [S2] [S3]")
  })

  it("goes where it is dropped, when that is in the text", () => {
    write("first second")
    // jsdom has no layout: the point maps to just before "second".
    vi.spyOn(editor.view, "posAtCoords").mockReturnValue({ pos: 7, inside: 0 })
    document.elementFromPoint = () => editor.view.dom
    const point = { x: 40, y: 10 }
    insertSessionReferences(editor, [1, 2].map(session), { point })
    expect(text()).toBe("first [S1] [S2] |second")

    // Anywhere else in the chat: the caret, or the end.
    document.elementFromPoint = () => document.body
    insertSessionReferences(editor, [session(3)], { point })
    expect(text()).toBe("first [S1] [S2] [S3] |second")
    insertSessionReferences(editor, [session(4)], { point, atEnd: true })
    expect(text()).toBe("first [S1] [S2] [S3] second [S4] |")
  })
})
