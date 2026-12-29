import type { Editor } from "@tiptap/core"
import { closeHistory } from "@tiptap/pm/history"
import { Fragment, type Node } from "@tiptap/pm/model"
import { Selection, TextSelection } from "@tiptap/pm/state"

import type { DbConversationSummary } from "@/lib/types"

import { editorHasReference } from "./attachment-files"
import { sessionToSuggestion } from "./suggestion/adapters"
import type { ReferenceAttrs } from "./types"

/** Where session badges go in the composer's text. */
export interface SessionReferencePlacement {
  /** Dropped here (window coordinates). Used when it is over the text; a drop
   *  on the rest of the chat goes where the caret is. */
  point?: { x: number; y: number }
  /** Without a point in the text: the end of the message rather than the
   *  caret, for a composer whose caret nobody has placed yet. */
  atEnd?: boolean
}

/**
 * Insert a badge for each of `conversations`, in that order: the same badge the
 * `@` panel's Sessions group inserts. Sessions the message already mentions are
 * left out, nothing selected in the text is replaced, and all of it is one undo
 * step of its own. The composer takes the focus either way, so the user sees
 * where the badges are. Returns how many went in.
 */
export function insertSessionReferences(
  editor: Editor,
  conversations: readonly DbConversationSummary[],
  placement: SessionReferencePlacement = {}
): number {
  const seen = new Set<string>()
  const references = conversations
    .map((conversation) => sessionToSuggestion(conversation).reference)
    .filter(({ uri, id }) => {
      const key = uri ?? id
      if (seen.has(key)) return false
      seen.add(key)
      return !uri || !editorHasReference(editor, "session", uri)
    })
  if (references.length > 0) {
    insertBadges(editor, references, insertPosition(editor, placement))
  }
  editor.commands.focus()
  return references.length
}

function insertPosition(
  editor: Editor,
  { point, atEnd }: SessionReferencePlacement
): number {
  const { doc, selection } = editor.state
  const dropped = point ? textPositionAt(editor, point) : null
  if (dropped != null) return dropped
  return atEnd ? Selection.atEnd(doc).to : selection.to
}

/** The place in the text under `point`; null when it is over anything else. */
function textPositionAt(
  editor: Editor,
  point: { x: number; y: number }
): number | null {
  const { view, state } = editor
  const under = document.elementFromPoint?.(point.x, point.y) ?? null
  if (!under || !view.dom.contains(under)) return null
  const hit = view.posAtCoords({ left: point.x, top: point.y })
  if (!hit) return null
  const $pos = state.doc.resolve(hit.pos)
  return $pos.parent.inlineContent ? hit.pos : Selection.near($pos).from
}

function insertBadges(
  editor: Editor,
  references: readonly ReferenceAttrs[],
  pos: number
): void {
  const { schema, doc, tr } = editor.state
  const $pos = doc.resolve(pos)
  const nodes: Node[] = []
  // Words stay words when dropped on, and badges are a space apart.
  if (endsInText($pos.nodeBefore)) nodes.push(schema.text(" "))
  references.forEach((attrs, index) => {
    if (index > 0) nodes.push(schema.text(" "))
    nodes.push(schema.nodes.reference.create(attrs))
  })
  const spaceFollows = /^\s/.test($pos.nodeAfter?.text ?? "")
  if (!spaceFollows) nodes.push(schema.text(" "))
  const content = Fragment.fromArray(nodes)
  tr.insert(pos, content)
  // Past the space either way, ready to type on.
  const caret = pos + content.size + (spaceFollows ? 1 : 0)
  tr.setSelection(TextSelection.create(tr.doc, caret))
  editor.view.dispatch(closeHistory(tr).scrollIntoView())
}

/** Whether a badge put after `node` would touch a word, or another badge. */
function endsInText(node: Node | null): boolean {
  if (!node || node.type.name === "hardBreak") return false
  return !node.isText || !/\s$/.test(node.text ?? "")
}
