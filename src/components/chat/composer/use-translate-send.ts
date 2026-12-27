"use client"

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react"
import type { JSONContent } from "@tiptap/core"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { openSettingsWindow, refineDictation } from "@/lib/api"
import { extractAppCommandError, toErrorMessage } from "@/lib/app-error"
import { copyTextToClipboard } from "@/lib/utils"

import type { RichComposerHandle } from "./rich-composer"
import {
  hasProse,
  translateSource,
  translationSource,
  UnusableTranslationError,
} from "./translate-message"

/** A failure offers a choice; it stays long enough to make it. */
const FAILURE_TOAST_MS = 12_000

export interface TranslateSendOptions {
  editorRef: RefObject<RichComposerHandle | null>
  /** The message the composer is on: its draft and the queued message open in
   *  it. A translation only goes out while the composer is still on the one it
   *  was asked for. */
  message: string
  /** True while a translation runs. The host's own ways to send stand still
   *  meanwhile. */
  busyRef: RefObject<boolean>
  /** Enter would send nothing right now. */
  sendRefused: () => boolean
  /** What Enter does: send what the composer holds, by today's route, or say
   *  why not. */
  send: () => void
}

export interface TranslateSend {
  translating: boolean
  /**
   * Translate the message, then send it the way Enter would by then. True when
   * the key was used; false when the composer holds nothing to send.
   */
  start: () => boolean
  /** Give up the running translation, the message left as it is. False when
   *  none runs. */
  cancel: () => boolean
}

/**
 * The chat composer's "translate and send" (`translate_and_send`, ⌃↵ on
 * macOS). The text goes through the translation service of Settings › General
 * and replaces the draft only at the moment it is sent, so whatever goes wrong
 * leaves the message as written, says so, and sends nothing. A message edited
 * meanwhile stays too.
 */
export function useTranslateSend(options: TranslateSendOptions): TranslateSend {
  const { editorRef, message, busyRef } = options
  const t = useTranslations("Folder.chat.messageInput")
  const [translating, setTranslating] = useState(false)
  const runRef = useRef<object | null>(null)
  const failureToastRef = useRef<string | number | null>(null)
  // Read when a translation lands, renders later.
  const latestRef = useRef(options)
  useLayoutEffect(() => {
    latestRef.current = options
  })

  const settle = useCallback(() => {
    runRef.current = null
    busyRef.current = false
    setTranslating(false)
  }, [busyRef])
  const dismissFailure = useCallback(() => {
    if (failureToastRef.current != null) toast.dismiss(failureToastRef.current)
    failureToastRef.current = null
  }, [])

  // Another message, or the composer is gone: nothing asked for this one may
  // reach that one.
  useEffect(
    () => () => {
      if (runRef.current) settle()
      dismissFailure()
    },
    [message, settle, dismissFailure]
  )

  const cancel = useCallback((): boolean => {
    if (!runRef.current) return false
    settle()
    return true
  }, [settle])

  const start = useCallback((): boolean => {
    const handle = editorRef.current
    const editor = handle?.getEditor()
    if (!handle || !editor) return false
    if (runRef.current) return true
    dismissFailure()
    const before = handle.getJSON()
    const source = translationSource(before)
    const { sendRefused, send } = latestRef.current
    // Nothing to translate, or nothing Enter would send: what Enter does.
    if (!hasProse(source) || sendRefused()) {
      const hadContent = !handle.isEmpty()
      send()
      return hadContent
    }
    const original = handle.getText().trim()
    const run = {}
    runRef.current = run
    busyRef.current = true
    setTranslating(true)

    const land = (translated: JSONContent | null) => {
      if (runRef.current !== run) return
      settle()
      const current = editorRef.current
      if (
        current?.getEditor() !== editor ||
        JSON.stringify(current.getJSON()) !== JSON.stringify(before)
      ) {
        toast.info(t("translateEdited"))
        return
      }
      const latest = latestRef.current
      if (!translated || latest.sendRefused()) {
        latest.send()
        return
      }
      current.setDoc(translated)
      latest.send()
      toast(t("translatedMessage"), {
        action: {
          label: t("copyOriginal"),
          onClick: () => void copyTextToClipboard(original),
        },
      })
    }

    const fail = (error: unknown) => {
      if (runRef.current !== run) return
      settle()
      const sendAsWritten = {
        label: t("sendAsWritten"),
        onClick: () => latestRef.current.send(),
      }
      const unconfigured =
        extractAppCommandError(error)?.code === "configuration_missing"
      failureToastRef.current = toast.error(t("translateFailed"), {
        description:
          error instanceof UnusableTranslationError
            ? t("translateUnusable")
            : toErrorMessage(error),
        duration: FAILURE_TOAST_MS,
        ...(unconfigured
          ? {
              action: {
                label: t("translateSettings"),
                onClick: () =>
                  void openSettingsWindow("general").catch((err: unknown) => {
                    toast.error(toErrorMessage(err))
                  }),
              },
              cancel: sendAsWritten,
            }
          : { action: sendAsWritten }),
      })
    }

    translateSource(source, async (text) => {
      // Given up: the rest of a long message is not asked for.
      if (runRef.current !== run) throw new Error("cancelled")
      return refineDictation({ text, translate: true, refine: false })
    }).then(land, fail)
    return true
  }, [editorRef, busyRef, settle, dismissFailure, t])

  return { translating, start, cancel }
}
