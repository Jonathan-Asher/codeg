"use client"

import { useCallback, useEffect, useRef } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useTabStore, useTabActions } from "@/contexts/tab-context"
<<<<<<< HEAD
import { setConversationFocusHandler } from "@/lib/conversation-focus"
import {
  resolveSessionLink,
  takePendingDeepLink,
  takePendingHarnessLink,
  type PendingDeepLink,
} from "@/lib/deep-link"
=======
import { useOptionalWorkbenchRoute } from "@/contexts/workbench-route-context"
import { takePendingDeepLink, takePendingHarnessLink } from "@/lib/deep-link"
>>>>>>> upstream/main
import { queueHarnessLink } from "@/lib/harness-link"
import {
  onQuickAskFocusPending,
  takePendingQuickAskFocus,
} from "@/lib/quick-ask/desktop"
import {
  loadInstanceIdentity,
  setSessionLinkNotifier,
} from "@/lib/session-link"
import { isDesktop } from "@/lib/transport"
import { SPACE_PARAM, WINDOW_ID_PARAM } from "@/lib/workspace-window"
import {
  openSessionInItsSpace,
  SPACES_LIST_WAIT_MS,
} from "@/lib/open-session-in-space"
import type { AgentType } from "@/lib/types"

/**
 * Handles `/workspace?folderId=X&conversationId=Y&agent=Z` URLs. Runs once,
 * after the workspace has loaded everything the link is checked against.
 *
 * On Windows and Linux this is also where a cold-start `codeg://session/<id>`
 * arrives: the URL comes in on argv, so the backend can resolve it and point
 * the window straight at this query string before the webview exists. (macOS
 * learns about the link too late for that and uses {@link PetFocusBridge}'s
 * parked-target drain instead.)
 *
 * The conversations are shown for it: the tab it opens may be the one already
 * active under the view the window opened on (the assistants page, say),
 * which an activation alone would leave hidden.
 */
export function DeepLinkBootstrap() {
  const foldersHydrated = useAppWorkspaceStore((s) => s.foldersHydrated)
  const tabsHydrated = useTabStore((s) => s.tabsHydrated)
  // The conversation check below is the only thing that can reject a link, and
  // `conversations` loads on its own request, fired in parallel with the folder
  // one (see `AppWorkspaceProvider`). Waiting for folders and tabs alone would
  // let that request lose the race and turn a perfectly good link into a
  // permanent "not found" — the URL is cleared on the way out, so there is no
  // second chance. `conversationsLoading` starts true, so this also covers the
  // very first load, not just refreshes.
  const conversationsLoading = useAppWorkspaceStore(
    (s) => s.conversationsLoading
  )
  const { openTab } = useTabActions()
<<<<<<< HEAD
  const tSpaces = useTranslations("Spaces")
=======
  const openConversations = useOptionalWorkbenchRoute()?.openConversations
>>>>>>> upstream/main
  const ranRef = useRef(false)

  useEffect(() => {
    if (ranRef.current) return
    if (!foldersHydrated || !tabsHydrated || conversationsLoading) return
    ranRef.current = true

    if (typeof window === "undefined") return

    const params = new URLSearchParams(window.location.search)
    const rawFolderId = params.get("folderId")
    const rawConversationId = params.get("conversationId")
    const rawAgent = params.get("agent") as AgentType | null

    if (!rawFolderId && !rawConversationId) return

    const clearUrl = () => {
      try {
        // An extra window keeps the parameter that names it, and any window
        // the one naming the space it shows: a reload must come back as the
        // same window, on the same tab set.
        const kept = new URLSearchParams()
        const win = params.get(WINDOW_ID_PARAM)
        if (win) kept.set(WINDOW_ID_PARAM, win)
        const space = new URLSearchParams(window.location.search).get(
          SPACE_PARAM
        )
        if (space) kept.set(SPACE_PARAM, space)
        const query = kept.toString()
        window.history.replaceState(
          {},
          "",
          query ? `/workspace?${query}` : "/workspace"
        )
      } catch {
        /* ignore */
      }
    }

    void (async () => {
      try {
        const folderId = rawFolderId ? Number(rawFolderId) : null
        const conversationId = rawConversationId
          ? Number(rawConversationId)
          : null

        if (folderId == null || !Number.isFinite(folderId)) return
        if (conversationId == null || !Number.isFinite(conversationId)) return
        if (!rawAgent) return

        // Read at run time: this effect fires once when hydration completes,
        // and getState() sees exactly the lists as of that moment.
        const { folders, addFolderToWorkspaceById } =
          useAppWorkspaceStore.getState()

        let folder = folders.find((f) => f.id === folderId)
        if (!folder) {
          try {
            folder = await addFolderToWorkspaceById(folderId)
          } catch (err) {
            console.error("[DeepLinkBootstrap] open folder failed:", err)
            toast.error("Unable to open linked folder")
            return
          }
        }

        // Re-read after the await: opening a folder refreshes the workspace,
        // and a snapshot taken before it is stale by definition.
        const hasConv = useAppWorkspaceStore
          .getState()
          .conversations.some(
            (c) =>
              c.id === conversationId &&
              c.folder_id === folderId &&
              c.agent_type === rawAgent
          )
        if (!hasConv) {
          toast.error("Linked conversation not found")
          return
        }

<<<<<<< HEAD
        // In its space: the window goes there, or the window showing it
        // brings it forward.
        await openSessionInItsSpace(
          { folderId, conversationId, agentType: rawAgent },
          () => openTab(folderId, conversationId, rawAgent, true),
          {
            waitForSpacesMs: SPACES_LIST_WAIT_MS,
            onElsewhere: (space) =>
              toast(tSpaces("openElsewhere", { name: space.name })),
          }
        )
=======
        openConversations?.()
        openTab(folderId, conversationId, rawAgent, true)
>>>>>>> upstream/main
      } finally {
        clearUrl()
      }
    })()
<<<<<<< HEAD
  }, [foldersHydrated, tabsHydrated, conversationsLoading, openTab, tSpaces])
=======
  }, [
    foldersHydrated,
    tabsHydrated,
    conversationsLoading,
    openTab,
    openConversations,
  ])
>>>>>>> upstream/main

  return null
}

type FocusRequest = {
  folderId: number
  conversationId: number
  agent: AgentType
  /** A `codeg://` link: the session opens in its space
   *  (`open-session-in-space.ts`). The other requests open in the set on
   *  screen, as they always have. */
  inItsSpace?: boolean
}

/**
 * Live counterpart to {@link DeepLinkBootstrap}: listens for the pet panel's
 * `workspace://focus-conversation` request (emitted by the `focus_conversation`
 * command after bringing the main window forward) and opens the conversation
 * via `openTab` — no URL reload, so in-memory tab/session state survives.
 *
 * Also where an OS `codeg://session/<id>` deep link lands. That one does NOT
 * travel in an event payload: Tauri delivers an event only to webviews that
 * already registered a listener, so the emit for a cold-start link is dropped
 * on the floor. The backend parks the resolved target and sends a payload-less
 * `workspace://deep-link-pending` nudge instead; `takePendingDeepLink` is an
 * atomic take, so the mount drain and every nudge-driven drain compete for one
 * slot and exactly one of them opens the tab. Nothing can be replayed onto a
 * later mount, and nothing opens twice.
 *
 * A `codeg://harness/install?ref=…` link travels the same way, in a slot of
 * its own, behind the same nudge: every drain here takes both slots. What the
 * Harness slot gives is an item's address, handed on to `HarnessLinkBootstrap`
 * (which may mount after this, or not at all on this route), which opens it
 * once the workspace is ready.
 *
 * A link can name the codeg server its session lives on
 * (`codeg://session/<id>?server=…`). One for a saved remote connection is
 * handed to THAT connection's workspace window, in its own slot, as a session
 * ref: the local backend cannot see the remote server's sessions, so this
 * bridge, in the remote window, looks it up on its own server
 * (`resolveSessionLink`) and opens it, or says it is not there. A link that
 * opens nothing — no such session, a server nobody saved — arrives as a
 * notice for the local window, which says why. The slot is claimed through
 * the local shell in either window, as is its nudge.
 *
 * The window's transcript badges (`SessionReferenceLink`) open sessions
 * through here too: this registers the focus handler and the notifier they
 * use, and asks the window's server who it is, so the links this window
 * writes can name it.
 *
 * Latest workspace state is held in a ref so the single subscription always
 * sees fresh state without re-subscribing on every change. A request that
 * arrives before folders/tabs hydrate is queued and replayed.
 */
export function PetFocusBridge() {
  const foldersHydrated = useAppWorkspaceStore((s) => s.foldersHydrated)
  const tabsHydrated = useTabStore((s) => s.tabsHydrated)
  const { openTab } = useTabActions()
<<<<<<< HEAD
  const t = useTranslations("DeepLink")
  const tSpaces = useTranslations("Spaces")
  // Read when a link is handled, without re-subscribing on a locale change.
  const tRef = useRef(t)
  const tSpacesRef = useRef(tSpaces)
  useEffect(() => {
    tRef.current = t
    tSpacesRef.current = tSpaces
  }, [t, tSpaces])
=======
  // Shown for each conversation it opens, as DeepLinkBootstrap does.
  const openConversations = useOptionalWorkbenchRoute()?.openConversations
>>>>>>> upstream/main

  // Workspace state is read via getState() at attempt time; only the tab
  // half (and the route) still needs a ref mirror (they live in contexts,
  // not stores).
  const stateRef = useRef({ tabsHydrated, openTab, openConversations })
  useEffect(() => {
    stateRef.current = { tabsHydrated, openTab, openConversations }
  }, [tabsHydrated, openTab, openConversations])

  // Focus requests waiting for the workspace to hydrate. Both producers are
  // one-shot — a pet-panel click is an event with no replay, and a drained
  // deep link has already been taken out of the backend slot — so a single
  // slot here would let whichever arrives second erase the first with no way
  // to get it back. Queue them; the last one still ends up focused.
  const pendingRef = useRef<FocusRequest[]>([])

  // Tail of the batches already running. Opening a tab can await a folder
  // load, so without this a request that arrives during that await would be
  // opened by its own batch first and leave the *earlier* conversation
  // focused. Chaining keeps batches strictly first-in-first-out.
  const runningRef = useRef<Promise<void>>(Promise.resolve())

  const attempt = useCallback(() => {
    if (pendingRef.current.length === 0) return
    if (
      !useAppWorkspaceStore.getState().foldersHydrated ||
      !stateRef.current.tabsHydrated
    ) {
      return // wait for hydration
    }
    // Take the whole queue before the async work (mirrors DeepLinkBootstrap)
    // so a later state change can't replay what is already being opened.
    const requests = pendingRef.current
    pendingRef.current = []
    runningRef.current = runningRef.current
      .then(async () => {
        for (const req of requests) {
          // Ensure the folder is in the workspace so the tab has a home. Read
          // the store per request: an earlier one may have just added it.
          const workspace = useAppWorkspaceStore.getState()
          if (!workspace.folders.some((f) => f.id === req.folderId)) {
            try {
              await workspace.addFolderToWorkspaceById(req.folderId)
            } catch (err) {
              console.error("[PetFocusBridge] open folder failed:", err)
              continue
            }
          }
          // Both producers name a live session, so the conversation exists;
          // open the tab directly and let its title/content hydrate. We do NOT
          // gate on the conversations list — it loads independently of folders,
          // and waiting on it (without a ready flag) would drop the request.
<<<<<<< HEAD
          const open = () =>
            stateRef.current.openTab(
              req.folderId,
              req.conversationId,
              req.agent,
              true
            )
          if (!req.inItsSpace) {
            open()
            continue
          }
          await openSessionInItsSpace(
            {
              folderId: req.folderId,
              conversationId: req.conversationId,
              agentType: req.agent,
            },
            open,
            {
              waitForSpacesMs: SPACES_LIST_WAIT_MS,
              onElsewhere: (space) =>
                toast(
                  tSpacesRef.current("openElsewhere", { name: space.name })
                ),
            }
=======
          stateRef.current.openConversations?.()
          stateRef.current.openTab(
            req.folderId,
            req.conversationId,
            req.agent,
            true
>>>>>>> upstream/main
          )
        }
      })
      // Never leave the chain rejected: every later batch hangs off it.
      .catch((err) => {
        console.error("[PetFocusBridge] focus batch failed:", err)
      })
  }, [])

  // Replay queued requests once hydration flips ready.
  useEffect(() => {
    attempt()
  }, [foldersHydrated, tabsHydrated, attempt])

  // Transcript badges open sessions here, and say here what went wrong.
  useEffect(() => {
    const offFocus = setConversationFocusHandler((request) => {
      pendingRef.current.push(request)
      attempt()
    })
    const offNotice = setSessionLinkNotifier((notice) => {
      toast.info(tRef.current(notice.key, notice.values))
    })
    // Who this window's server is: the links it writes name it.
    void loadInstanceIdentity()
    return () => {
      offFocus()
      offNotice()
    }
  }, [attempt])

  useEffect(() => {
    const disposers: Array<() => void> = []
    let cancelled = false

    // Conversations Quick Ask's "Open in codeg" parked for THIS window (the
    // backend keys them by window label). Same park-and-poke shape as the deep
    // link: the event only says "something is waiting", so a window that was
    // still loading picks it up on this mount-time drain instead.
    const drainQuickAsk = async () => {
      try {
        if (!isDesktop()) return
        const parked: FocusRequest[] = (await takePendingQuickAskFocus()).map(
          (req) => ({
            folderId: req.folderId,
            conversationId: req.conversationId,
            agent: req.agent as AgentType,
          })
        )
        if (cancelled || parked.length === 0) return
        pendingRef.current.push(...parked)
        attempt()
      } catch (err) {
        console.warn("[PetFocusBridge] quick ask handoff failed:", err)
      }
    }

    // Claim the parked deep link, if this call is the one that gets it.
    const drainDeepLink = async () => {
      const parked = await takePendingDeepLink()
      // Nothing to re-park on unmount: the workspace is tearing down, so
      // there is no tab left to open. Dropping it beats resurrecting it.
      if (cancelled || !parked) return
      const target = await openableTarget(parked, tRef.current)
      if (cancelled || !target) return
      pendingRef.current.push({ ...target, inItsSpace: true })
      attempt()
    }

    // Unlike a conversation target, the address is handed on even when this
    // bridge has gone in the meantime: it waits outside React for whichever
    // workspace opens it, and the backend has let go of it already — so a
    // StrictMode remount, or any other remount, does not lose it.
    const drainHarnessLink = async () => {
      const ref = await takePendingHarnessLink()
      if (ref) queueHarnessLink(ref)
    }

    void (async () => {
      try {
        const { getShellTransport, getTransport } =
          await import("@/lib/transport")
        const transport = getTransport()

        const offFocus = await transport.subscribe<{
          folderId?: number
          conversationId?: number
          agent?: string
        }>("workspace://focus-conversation", (payload) => {
          const folderId = Number(payload?.folderId)
          const conversationId = Number(payload?.conversationId)
          const agent = payload?.agent as AgentType | undefined
          if (
            !Number.isFinite(folderId) ||
            !Number.isFinite(conversationId) ||
            !agent
          ) {
            return
          }
          pendingRef.current.push({ folderId, conversationId, agent })
          attempt()
        })
        if (cancelled) offFocus()
        else disposers.push(offFocus)

        // The local shell's, in a remote workspace window too: the desktop
        // app parks the link and sends the nudge, not the window's server.
        const offPending = await getShellTransport().subscribe(
          "workspace://deep-link-pending",
          () => {
            void drainDeepLink()
            void drainHarnessLink()
          }
        )
        if (cancelled) offPending()
        else disposers.push(offPending)

        // Local desktop events, whichever server this window is bound to:
        // Quick Ask lives in the local app.
        if (isDesktop()) {
          const offQuickAsk = await onQuickAskFocusPending(() => {
            void drainQuickAsk()
          })
          if (cancelled) offQuickAsk()
          else disposers.push(offQuickAsk)
        }
      } catch (err) {
        console.warn("[PetFocusBridge] subscription failed:", err)
      }

      // Last, so a link resolved while the subscriptions were still being set
      // up cannot fall between the two: whatever the dropped nudge parked is
      // still sitting in the slot for this call to claim.
      await Promise.all([drainDeepLink(), drainHarnessLink()])
      await drainQuickAsk()
    })()

    return () => {
      cancelled = true
      for (const off of disposers) off()
    }
  }, [attempt])

  return null
}

type Translate = ReturnType<typeof useTranslations<"DeepLink">>

/**
 * The conversation a parked link opens in this window, or `null` after
 * saying why it opens none. A `session` is looked up on this window's own
 * server, which is where the desktop app sent it.
 */
async function openableTarget(
  parked: PendingDeepLink,
  t: Translate
): Promise<FocusRequest | null> {
  switch (parked.kind) {
    case "focus":
      return {
        folderId: parked.folderId,
        conversationId: parked.conversationId,
        agent: parked.agent,
      }
    case "notice":
      toast.info(noticeMessage(parked, t))
      return null
    case "session": {
      const server = parked.serverName || "?"
      const session = parked.sessionRef
      try {
        const lookup = await resolveSessionLink({
          sessionRef: parked.sessionRef,
          folderId: parked.folderId,
          agent: parked.agent,
        })
        switch (lookup.status) {
          case "found":
            return lookup.target
          case "missing":
            toast.info(t("notFoundOn", { session, server }))
            return null
          case "unsupported":
            toast.info(t("serverTooOld", { server }))
            return null
        }
      } catch (err) {
        console.warn("[PetFocusBridge] session lookup failed:", err)
        toast.error(t("lookupFailed", { session, server }))
        return null
      }
    }
  }
}

function noticeMessage(
  notice: Extract<PendingDeepLink, { kind: "notice" }>,
  t: Translate
): string {
  const session = notice.sessionRef ?? "?"
  const server = notice.server || "?"
  switch (notice.reason) {
    case "not_found":
      return t("notFound", { session })
    case "unknown_server":
      return t("unknownServer", { server })
    case "server_unavailable":
      return t("serverUnavailable", { server })
  }
}
