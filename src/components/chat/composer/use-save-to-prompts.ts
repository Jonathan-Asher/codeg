"use client"

import { useCallback, useEffect, useRef, type RefObject } from "react"
import type { Editor, JSONContent } from "@tiptap/core"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { createPreparedPrompt, deletePreparedPrompt } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"

import { prepareOwnLineInsert } from "./composer-commands"
import { isEmbeddedReferenceUri } from "./reference-uri"
import type { RichComposerHandle } from "./rich-composer"

/**
 * What a saved prompt can't hold and the composer keeps after a save: the
 * badges of pasted files that have no path (their bytes live only in this
 * composer's memory), gathered into a document of their own. `null` when
 * there are none.
 */
export function pastedFilesDoc(editor: Editor): {
  doc: JSONContent | null
  count: number
} {
  const badges: JSONContent[] = []
  editor.state.doc.descendants((node) => {
    if (
      node.type.name === "reference" &&
      typeof node.attrs?.uri === "string" &&
      isEmbeddedReferenceUri(node.attrs.uri)
    ) {
      badges.push(node.toJSON() as JSONContent)
    }
    return true
  })
  if (badges.length === 0) return { doc: null, count: 0 }
  const content: JSONContent[] = []
  badges.forEach((badge, index) => {
    if (index > 0) content.push({ type: "text", text: " " })
    content.push(badge)
  })
  return {
    doc: { type: "doc", content: [{ type: "paragraph", content }] },
    count: badges.length,
  }
}

const sameDoc = (a: JSONContent, b: JSONContent) =>
  JSON.stringify(a) === JSON.stringify(b)

export interface SaveToPromptsOptions {
  editorRef: RefObject<RichComposerHandle | null>
  /**
   * The conversation whose Prompts tab takes the text. Null for a chat that
   * has none yet (its first message is not sent): prompts belong to a saved
   * session, so there is nowhere to save to.
   */
  conversationId: number | null
  /** False while the composer holds something other than the user's own
   *  draft (a queued message being edited). */
  enabled: boolean
  /** Images attached to the message. A saved prompt is text only, so they
   *  stay in the composer. */
  imageCount: number
  /**
   * Empty the composer after a save the way a send does — its stored draft
   * and the draft shared with the user's other devices too — keeping `keep`
   * in it (see {@link pastedFilesDoc}).
   */
  clearSaved: (keep: JSONContent | null) => void
}

export interface SaveToPrompts {
  /** The composer can save to the Prompts tab at all (the hint shows only
   *  then, and only with text to save). */
  available: boolean
  /**
   * Save the composer's text as a new prompt at the end of the session's
   * Prompts tab, then empty the composer and confirm with an Undo. True when
   * the key was used (a save started, or one is already on its way); false
   * when there was nothing to save.
   */
  save: () => boolean
}

interface SavedEntry {
  promptId: number
  conversationId: number
  text: string
  /** The composer before the save, and what the save left in it; null when
   *  the composer had changed by the time the save landed and was kept. */
  restore: { before: JSONContent; left: JSONContent } | null
}

/**
 * The chat composer's "save for later" (`save_to_prompts`, ⌥↵ by default):
 * the message being written becomes a prepared prompt of this session — the
 * right-hand panel's Prompts tab, kept on the session's server — instead of
 * being sent, and the composer empties for the next one.
 *
 * The save goes to the server first and the composer empties only once it is
 * stored, and only if nothing was typed meanwhile, so a failed save never
 * costs the text. Images and path-less pasted files stay in the composer: a
 * saved prompt holds text, and the toast says what stayed. Undo puts the text
 * back (in place when the composer is as the save left it, else on a line of
 * its own after what is there now) and deletes the prompt. The toast goes
 * away when the composer stops showing the conversation, so Undo never lands
 * in another session's composer.
 */
export function useSaveToPrompts({
  editorRef,
  conversationId,
  enabled,
  imageCount,
  clearSaved,
}: SaveToPromptsOptions): SaveToPrompts {
  const t = useTranslations("Folder.chat.messageInput")
  const tPrompts = useTranslations("Folder.preparedPrompts")
  const available = enabled && conversationId != null

  // Read when a save lands, which may be after a re-render.
  const conversationRef = useRef(conversationId)
  const clearSavedRef = useRef(clearSaved)
  const imageCountRef = useRef(imageCount)
  useEffect(() => {
    conversationRef.current = conversationId
    clearSavedRef.current = clearSaved
    imageCountRef.current = imageCount
  })

  // Holding the chord repeats the key while the first save is on its way.
  const savingRef = useRef(false)

  // Undo toasts this composer put up, taken down with the conversation.
  const toastsRef = useRef(new Set<string | number>())
  useEffect(() => {
    const toasts = toastsRef.current
    return () => {
      for (const id of toasts) toast.dismiss(id)
      toasts.clear()
    }
  }, [conversationId])

  const undo = useCallback(
    (entry: SavedEntry) => {
      const handle = editorRef.current
      const editor = handle?.getEditor()
      if (
        entry.restore &&
        handle &&
        editor &&
        conversationRef.current === entry.conversationId
      ) {
        if (sameDoc(handle.getJSON(), entry.restore.left)) {
          handle.setDoc(entry.restore.before)
        } else {
          // Written in since: the text comes back after it, kept whole.
          editor.commands.setTextSelection(editor.state.doc.content.size)
          handle.insertTextAtCursor(prepareOwnLineInsert(editor, entry.text))
        }
        handle.focus()
      }
      deletePreparedPrompt(entry.promptId).catch((err: unknown) => {
        toast.error(tPrompts("deleteFailed"), {
          description: toErrorMessage(err),
        })
      })
    },
    [editorRef, tPrompts]
  )

  const save = useCallback((): boolean => {
    if (!available || conversationId == null) return false
    const handle = editorRef.current
    const editor = handle?.getEditor()
    if (!handle || !editor) return false
    const text = handle.getText().trim()
    if (!text) return false
    if (savingRef.current) return true
    savingRef.current = true
    const forConversation = conversationId
    const before = handle.getJSON()
    createPreparedPrompt(forConversation, text).then(
      (created) => {
        savingRef.current = false
        const current = editorRef.current
        const unchanged =
          conversationRef.current === forConversation &&
          current?.getEditor() === editor &&
          sameDoc(current.getJSON(), before)
        let restore: SavedEntry["restore"] = null
        let kept = imageCountRef.current
        if (unchanged && current) {
          const pasted = pastedFilesDoc(editor)
          kept += pasted.count
          clearSavedRef.current(pasted.doc)
          restore = { before, left: current.getJSON() }
        }
        const entry: SavedEntry = {
          promptId: created.id,
          conversationId: forConversation,
          text,
          restore,
        }
        const id = toast(t("savedToPrompts"), {
          description:
            restore && kept > 0
              ? t("savedToPromptsKept", { count: kept })
              : undefined,
          action: {
            label: tPrompts("undo"),
            onClick: () => undo(entry),
          },
          onDismiss: () => toastsRef.current.delete(id),
          onAutoClose: () => toastsRef.current.delete(id),
        })
        toastsRef.current.add(id)
      },
      (err: unknown) => {
        savingRef.current = false
        toast.error(t("saveToPromptsFailed"), {
          description: toErrorMessage(err),
        })
      }
    )
    return true
  }, [available, conversationId, editorRef, t, tPrompts, undo])

  return { available, save }
}
