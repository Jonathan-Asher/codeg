"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import { getConversationDraft, setConversationDraft } from "@/lib/api"
import {
  asConversationDraft,
  DraftSyncController,
  type DraftSyncContent,
  type DraftSyncNotice,
} from "@/lib/draft-sync"
import {
  draftSyncIdentity,
  newDraftSyncClientId,
} from "@/lib/draft-sync-identity"
import { onTransportReconnect, subscribe } from "@/lib/platform"
import {
  CONVERSATION_DRAFT_CHANGED_EVENT,
  type ConversationDraft,
} from "@/lib/types"

/** The conversation id a composer's draft key names (`conv:<id>`), or null
 *  for a draft that has no conversation yet (`draft:<tab>`, canvas cards). */
export function conversationIdFromDraftKey(
  key: string | null | undefined
): number | null {
  const match = key ? /^conv:(\d+)$/.exec(key) : null
  if (!match) return null
  const id = Number(match[1])
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

export interface ConversationDraftSyncOptions {
  /** The conversation whose draft this composer writes; null: none. */
  conversationId: number | null
  /** This client takes part (the "Sync drafts across devices" setting). */
  enabled: boolean
  /** The composer is mounted and its own saved draft is in. */
  ready: boolean
  /** The composer shows something other than the draft (a queued message
   *  being edited). */
  paused: boolean
  readLocal: () => DraftSyncContent | null
  applyRemote: (draft: ConversationDraft) => void
}

export interface ConversationDraftSync {
  /** "Draft changed on <device>", while another device's draft waits. */
  notice: DraftSyncNotice | null
  /** The user edited the composer. */
  localChanged: () => void
  /** The composer's content went (sent, queued, delivered). */
  sent: () => void
  takeRemote: () => void
  keepLocal: () => void
}

/**
 * Bind one composer to draft sync (`lib/draft-sync.ts`) while it shows an
 * existing conversation and the setting is on. Reads the server's draft once
 * the composer is ready (after its own saved draft went in), follows
 * `conversation-draft://changed`, and reads again after a reconnect.
 */
export function useConversationDraftSync(
  options: ConversationDraftSyncOptions
): ConversationDraftSync {
  const { conversationId, enabled, ready, paused } = options
  const readLocalRef = useRef(options.readLocal)
  const applyRemoteRef = useRef(options.applyRemote)
  useEffect(() => {
    readLocalRef.current = options.readLocal
    applyRemoteRef.current = options.applyRemote
  })
  const pausedRef = useRef(paused)
  const controllerRef = useRef<DraftSyncController | null>(null)
  const [notice, setNotice] = useState<{
    conversationId: number
    notice: DraftSyncNotice
  } | null>(null)

  const active = enabled && ready && conversationId != null
  useEffect(() => {
    if (!active || conversationId == null) return
    const clientId = newDraftSyncClientId()
    const controller = new DraftSyncController({
      conversationId,
      identity: () => draftSyncIdentity(clientId),
      load: getConversationDraft,
      save: setConversationDraft,
      readLocal: () => readLocalRef.current(),
      applyRemote: (draft) => applyRemoteRef.current(draft),
      onNotice: (next) =>
        setNotice(next ? { conversationId, notice: next } : null),
    })
    controller.setPaused(pausedRef.current)
    controllerRef.current = controller

    let disposed = false
    let unlisten: (() => void) | undefined
    // A transport that can't do either (a test double, a backend that went
    // away) leaves the composer as it is: sync is a nicety, never a failure.
    let subscription: Promise<() => void>
    try {
      subscription = subscribe<unknown>(
        CONVERSATION_DRAFT_CHANGED_EVENT,
        (payload) => {
          const draft = asConversationDraft(payload)
          if (draft) controller.receive(draft)
        }
      )
    } catch (err) {
      subscription = Promise.reject(err)
    }
    subscription
      .then((dispose) => {
        if (disposed) dispose()
        else unlisten = dispose
      })
      .catch((err: unknown) => {
        console.warn("[draft-sync] subscribe failed:", err)
      })
    let offReconnect: (() => void) | null = null
    try {
      offReconnect = onTransportReconnect(() => controller.attach())
    } catch {
      // No reconnect hook: nothing to catch up after.
    }
    // After the composer's own restore, which lands on the next frame (the
    // hydration effect runs before this one and defers its write to a
    // frame queued first), so the server's draft is weighed against it.
    const raf = requestAnimationFrame(() => {
      if (!disposed) void controller.attach()
    })
    return () => {
      disposed = true
      cancelAnimationFrame(raf)
      unlisten?.()
      offReconnect?.()
      controller.dispose()
      if (controllerRef.current === controller) controllerRef.current = null
      setNotice(null)
    }
  }, [active, conversationId])

  useEffect(() => {
    pausedRef.current = paused
    controllerRef.current?.setPaused(paused)
  }, [paused])

  const localChanged = useCallback(() => {
    controllerRef.current?.localChanged()
  }, [])
  const sent = useCallback(() => {
    controllerRef.current?.sent()
  }, [])
  const takeRemote = useCallback(() => {
    controllerRef.current?.takeRemote()
  }, [])
  const keepLocal = useCallback(() => {
    controllerRef.current?.keepLocal()
  }, [])

  return {
    notice:
      notice && active && notice.conversationId === conversationId
        ? notice.notice
        : null,
    localChanged,
    sent,
    takeRemote,
    keepLocal,
  }
}
