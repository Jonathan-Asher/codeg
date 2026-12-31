import {
  createRef,
  type ReactNode,
  type Ref,
  useEffect,
  useImperativeHandle,
  useState,
} from "react"
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { toast } from "sonner"
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest"

import {
  SidebarConversationList,
  type SidebarConversationListHandle,
} from "./sidebar-conversation-list"
import type {
  AttentionKind,
  DbConversationSummary,
  FolderDetail,
} from "@/lib/types"
import type { SidebarSectionOrder } from "@/lib/sidebar-view-mode-storage"
import type { TagFilter } from "@/lib/conversation-tags"
import { setShortcutPlatformForTests } from "@/lib/keyboard-shortcuts"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"
import {
  __resetConversationAttentionForTests,
  useConversationAttentionStore,
} from "@/stores/conversation-attention-store"
import { releaseSessionConnectHold } from "@/stores/session-connect-hold-store"
import { useSidebarSelectionStore } from "@/stores/sidebar-selection-store"
import enMessages from "@/i18n/messages/en.json"
import { RECENT_GROUPING_MODE_KEY } from "@/lib/sidebar-view-mode-storage"
import {
  resetFolderTabsStore,
  useFolderTabsStore,
} from "@/stores/folder-tabs-store"

// ── Probes ────────────────────────────────────────────────────────────────
// AgentIcon renders once per card body → counts card re-renders. The Folder /
// FolderOpen lucide icon renders once per FolderHeader body → counts folder
// re-renders. Both increment only when the owning memoized component does NOT
// bail out, so they measure exactly the production memo path.
const probes = vi.hoisted(() => ({
  card: 0,
  folder: 0,
  root: 0,
  virtualizer: 0,
}))

// Mutable backing store the mocked tab-context hook reads from (workspace data
// now lives in the real zustand store, seeded per test below). `tabs` is
// rebuilt fresh every render to mirror tab-context re-deriving it on each
// `conversations` change.
const store = vi.hoisted(() => ({
  activeTabId: null as string | null,
  tabSpec: [] as Array<{
    id: string
    conversationId: number | null
    agentType: string
    folderId: number
    title: string
    isPinned: boolean
    subagent?: { parentConversationId: number; toolCallId: string }
  }>,
}))

// Action spies installed into the workspace store before each test. zustand
// keeps these referentially stable across renders (as the real store's action
// fields are), so the list's folder callbacks that close over them stay
// memoized.
const stableWorkspaceFns = vi.hoisted(() => ({
  refreshConversations: async () => {},
  updateConversationLocal: () => {},
  removeFolderFromWorkspace: async () => {},
  applySidebarLayout: vi.fn(() => Promise.resolve()),
  openFolder: async () => ({}) as FolderDetail,
  refreshFolder: async () => {},
}))

const stableTabFns = vi.hoisted(() => ({
  openTab: vi.fn(),
  closeConversationTab: () => {},
  closeTabsByFolder: () => {},
  openNewConversationTab: () => {},
}))

const stableAgents = vi.hoisted(() => ({ sortedTypes: ["claude_code"] }))

// Context functions are stable refs in production (useCallback values); the
// mocks must be too, else the list's folder callbacks (which close over them)
// would churn and mask the memo behaviour under test.
const stableTask = vi.hoisted(() => ({
  addTask: () => {},
  updateTask: () => {},
}))
const stableTerminal = vi.hoisted(() => ({
  createTerminalInDirectory: () => {},
}))

// The assistants' section reads the personal agent's context and roster;
// its own tests cover it — here it is an empty section.
vi.mock("@/components/personal-agent/sidebar-assistants", () => ({
  AssistantsSectionActions: () => null,
  AssistantsSectionBadge: () => null,
  SidebarAssistants: () => null,
  useSidebarAssistantsCount: () => 0,
  useSidebarRosterDialogs: () => ({ api: {}, node: null }),
  SHOW_SIDEBAR_ASSISTANTS_EVENT: "codeg:sidebar-show-assistants",
}))

vi.mock("@/components/agent-icon", () => ({
  AgentIcon: () => {
    probes.card++
    return null
  },
}))

// Controllable virtua geometry for the sticky-overlay tests. All rows are 32px
// (h-[2rem]), so offsets are index*32 and findItemIndex is floor(offset/32).
const virtuaCtl = vi.hoisted(() => ({
  scrollOffset: 0,
  onScroll: null as ((offset: number) => void) | null,
  scrollToIndex: vi.fn(),
}))

// Render EVERY row (data.map) rather than only a window, so the render-count
// probes stay meaningful in jsdom (which has no real layout/scroll). This is
// exactly why virtua's windowing itself needs manual QA on a large dataset. The
// mock also forwards a settable VirtualizerHandle (ref-as-prop, React 19) so the
// list's scroll-driven sticky logic can be exercised; with scrollOffset left at
// 0 the overlay stays hidden, so the memo-scope tests below are unaffected.
vi.mock("virtua", () => ({
  Virtualizer: ({
    data,
    children,
    onScroll,
    ref,
  }: {
    data: unknown[]
    children: (row: unknown, index: number) => ReactNode
    onScroll?: (offset: number) => void
    ref?: Ref<unknown>
  }) => {
    probes.virtualizer++
    virtuaCtl.onScroll = onScroll ?? null
    useImperativeHandle(ref, () => ({
      get scrollOffset() {
        return virtuaCtl.scrollOffset
      },
      get scrollSize() {
        return data.length * 32
      },
      get viewportSize() {
        return 600
      },
      findItemIndex: (offset: number) =>
        Math.max(0, Math.min(data.length - 1, Math.floor(offset / 32))),
      getItemOffset: (index: number) => index * 32,
      getItemSize: () => 32,
      scrollToIndex: virtuaCtl.scrollToIndex,
      scrollTo: () => {},
      scrollBy: () => {},
    }))
    return <>{data.map((row, i) => children(row, i))}</>
  },
}))

// FolderHeader renders exactly one glyph in its body per variant: FolderClosed/
// FolderOpen (a repo / plain folder / repo container header) → `probes.folder`,
// or FolderRoot (a container's "root" sub-group header) → `probes.root`. Every
// other icon stays real. FolderRoot is used ONLY by the root sub-group, so it is
// an exact re-render probe. Worktree headers use FolderGit2, which the Folders
// section header's Clone action ALSO renders — so it is deliberately left real
// (not a probe); worktree headers are asserted via `data-folder-id` + the branch
// label instead.
vi.mock("lucide-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("lucide-react")>()
  return {
    ...actual,
    FolderClosed: () => {
      probes.folder++
      return null
    },
    FolderOpen: () => {
      probes.folder++
      return null
    },
    FolderRoot: () => {
      probes.root++
      return null
    },
  }
})

// The list mounts the Virtualizer only once OverlayScrollbars surfaces its
// viewport; the mock fires that bridge synchronously after mount.
vi.mock("@/components/ui/scroll-area", () => ({
  ScrollArea: ({
    children,
    onViewportRef,
  }: {
    children?: ReactNode
    onViewportRef?: (el: HTMLElement | null) => void
  }) => {
    useEffect(() => {
      onViewportRef?.(document.createElement("div"))
    }, [onViewportRef])
    return <>{children}</>
  },
}))

vi.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: "light" }),
}))

vi.mock("@/hooks/use-appearance", () => ({
  useThemeColor: () => ({ themeColor: "blue" }),
  // 100% — the folder-drag row height reads this, so the drag cases below
  // measure against the same 32px row the real hook yields at that zoom.
  useZoomLevel: () => ({ zoomLevel: 100, setZoomLevel: () => {} }),
}))

vi.mock("@/hooks/use-sorted-available-agents", () => ({
  useSortedAvailableAgents: () => ({
    sortedTypes: stableAgents.sortedTypes,
    fresh: true,
    refresh: () => {},
  }),
}))

vi.mock("@/contexts/terminal-context", () => ({
  useTerminalContext: () => stableTerminal,
}))

vi.mock("@/contexts/task-context", () => ({
  useTaskContext: () => stableTask,
}))

vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: null }),
}))

vi.mock("@/contexts/tab-context", () => ({
  useTabActions: () => stableTabFns,
  useTabStore: (
    selector: (s: {
      activeTabId: string | null
      tabs: Array<Record<string, unknown>>
    }) => unknown
  ) =>
    selector({
      activeTabId: store.activeTabId,
      // Fresh array + fresh objects every render → worst-case churn, exactly
      // what the list's reuseSelected/reuseSet must absorb to keep folders
      // memoized.
      tabs: store.tabSpec.map((t) => ({ ...t })),
    }),
}))
vi.mock("@/contexts/workbench-route-context", () => {
  // Stable singleton — the real provider memoizes these (useCallback([])), so a
  // fresh object per render would break the list's callback-identity memoization
  // probes.
  const value = {
    routeId: "conversations",
    isConversations: true,
    setRoute: () => {},
    openConversations: () => {},
  }
  return { useWorkbenchRoute: () => value }
})

// These only mount when their state opens (never in these tests); stub to keep
// the import graph light.
vi.mock("./conversation-manage-dialog", () => ({
  ConversationManageDialog: () => null,
}))

// The two "add a folder" dialogs matter here only for what the list hands them
// — whether they are open, and what happens to the folder they report — so
// they render nothing and record their latest props.
type FolderDialogProbe = {
  open: boolean
  onFolderOpened?: (folder: FolderDetail) => void
}
const folderDialogs = vi.hoisted(() => ({
  clone: null as FolderDialogProbe | null,
  browser: null as FolderDialogProbe | null,
}))
vi.mock("@/components/layout/clone-dialog", () => ({
  CloneDialog: (props: FolderDialogProbe) => {
    folderDialogs.clone = props
    return null
  },
}))
vi.mock("@/components/layout/workspace-folder-dialog", () => ({
  WorkspaceFolderDialog: (props: FolderDialogProbe & { folder?: unknown }) => {
    // The links manager (opened ON a folder) is a separate instance.
    if (!props.folder) folderDialogs.browser = props
    return null
  },
}))
// The sub-session realtime sync hook reaches @/lib/platform (transport), which
// these tests don't load; stub it to a no-op — it has its own unit tests.
vi.mock("@/hooks/use-subsession-sync", () => ({ useSubsessionSync: () => {} }))
// The pinned-drag suite asserts what a drop persists; every other api call
// stays real.
const pinReorder = vi.hoisted(() => vi.fn(() => Promise.resolve()))
// The archive suite asserts what the menus send; the store's optimistic patch
// is what moves the rows, so these only need to resolve.
const archiveApi = vi.hoisted(() => ({
  folder: vi.fn((folderId: number, archived: boolean) =>
    Promise.resolve({ id: folderId, archived })
  ),
  group: vi.fn((groupId: number, archived: boolean) =>
    Promise.resolve({ id: groupId, archived })
  ),
  session: vi.fn((conversationId: number, archived: boolean) => {
    void conversationId
    void archived
    return Promise.resolve()
  }),
}))
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  reorderConversationPins: pinReorder,
  setFolderArchived: archiveApi.folder,
  setFolderGroupArchived: archiveApi.group,
  updateConversationArchived: archiveApi.session,
}))
vi.mock("@/components/shared/directory-browser-dialog", () => ({
  DirectoryBrowserDialog: () => null,
}))

const MINUTE = 60_000
const FIXED = 1_700_000_000_000

function conv(
  id: number,
  folderId: number,
  overrides: Partial<DbConversationSummary> = {}
): DbConversationSummary {
  const createdAt = new Date(FIXED - 5 * MINUTE).toISOString()
  return {
    id,
    folder_id: folderId,
    title: `conv-${id}`,
    title_locked: false,
    agent_type: "claude_code",
    status: "pending",
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 0,
    child_count: 0,
    created_at: createdAt,
    updated_at: createdAt,
    pinned_at: null,
    ...overrides,
  }
}

function folder(
  id: number,
  name: string,
  parentId: number | null = null
): FolderDetail {
  return {
    id,
    name,
    path: `/p/${id}`,
    color: "blue",
    default_agent_type: null,
    parent_id: parentId,
  } as unknown as FolderDetail
}

// Re-render only the list, leaving the intl provider mounted once — mirrors
// production, where NextIntlClientProvider sits high in the tree and stays
// stable (so `useTranslations` returns a stable `t`) while the list re-renders
// on each conversations change.
const harness: {
  rerender: () => void
  /** The sections' order the list is given; its default when unset. */
  sectionOrder?: SidebarSectionOrder
} = { rerender: () => {} }
function Harness() {
  const [, setTick] = useState(0)
  useEffect(() => {
    harness.rerender = () => setTick((n) => n + 1)
  }, [])
  return (
    <SidebarConversationList
      showCompleted
      sortMode="created"
      sectionOrder={harness.sectionOrder}
    />
  )
}

function tree() {
  return (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <Harness />
    </NextIntlClientProvider>
  )
}

// Reset the virtua geometry and the workspace store before every test (runs
// before each describe's own beforeEach) so a scrolled overlay test never
// bleeds into the memo-scope or drag suites, which all assume scrollOffset 0 →
// overlay hidden. The store reset restores pristine state; the setState then
// flips the loading flags off and installs the stable action spies, and each
// describe's own beforeEach seeds its folders/conversations fixture on top.
beforeEach(() => {
  harness.sectionOrder = undefined
  resetAppWorkspaceStore()
  useAppWorkspaceStore.setState({
    conversationsLoading: false,
    conversationsError: null,
    ...stableWorkspaceFns,
  })
  virtuaCtl.scrollOffset = 0
  virtuaCtl.onScroll = null
  virtuaCtl.scrollToIndex.mockClear()
})

describe("SidebarConversationList — single status event re-render scope", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: FIXED })
    probes.card = 0
    probes.folder = 0
    const folders = [folder(1, "Folder 1"), folder(2, "Folder 2")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(11, 1),
        conv(12, 1),
        conv(21, 2),
        conv(22, 2),
        conv(23, 2),
      ],
    })
    // One open tab in folder 1 → exercises the selectedConversation object and
    // openTabKeys Set reuse paths (these churn refs every render via the mock).
    store.activeTabId = "tab-11"
    store.tabSpec = [
      {
        id: "tab-11",
        conversationId: 11,
        agentType: "claude_code",
        folderId: 1,
        title: "conv-11",
        isPinned: false,
      },
    ]
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("re-renders exactly one card and no folder headers when a single summary changes", () => {
    render(tree())

    // Sanity: initial mount rendered all 5 cards and both folders.
    expect(probes.card).toBe(5)
    expect(probes.folder).toBe(2)

    // Mirror updateConversationLocal: replace exactly one summary (folder 2,
    // conv 22) with a new object; every other summary keeps its identity.
    const prev = useAppWorkspaceStore.getState().conversations
    const next = prev.slice()
    const idx = next.findIndex((c) => c.id === 22)
    next[idx] = { ...next[idx], status: "completed" }

    probes.card = 0
    probes.folder = 0
    act(() => {
      useAppWorkspaceStore.setState({ conversations: next })
    })
    act(() => harness.rerender())

    // Card-level gate: only the changed card re-renders (R1 + R1b + shared now).
    expect(probes.card).toBe(1)
    // Folder headers are fully decoupled from their conversation rows in the
    // flat model — a status event leaves every header's props (count, expanded,
    // stable callbacks) unchanged, so no header re-renders at all.
    expect(probes.folder).toBe(0)
  })

  it("re-renders nothing when conversations are unchanged despite tab churn", () => {
    render(tree())

    probes.card = 0
    probes.folder = 0
    // Same conversations reference; tabs still churns (fresh array each render).
    act(() => harness.rerender())

    expect(probes.card).toBe(0)
    expect(probes.folder).toBe(0)
  })
})

describe("SidebarConversationList — Pinned section (migration semantics)", () => {
  beforeEach(() => {
    probes.card = 0
    probes.folder = 0
    const folders = [folder(1, "Folder 1"), folder(2, "Folder 2")]
    store.activeTabId = null
    store.tabSpec = []
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(11, 1),
        conv(12, 1, { pinned_at: new Date(FIXED).toISOString() }), // pinned
        conv(21, 2),
      ],
    })
  })

  it("moves a pinned conversation into the Pinned section above Folders, without duplicating it", () => {
    render(tree())
    const text = document.body.textContent ?? ""
    // The Pinned section header exists only because something is pinned, and it
    // sits above the Folders section.
    expect(text).toContain("Pinned")
    expect(text).toContain("Folders")
    const iPinned = text.indexOf("Pinned")
    const iFolders = text.indexOf("Folders")
    const iConv12 = text.indexOf("conv-12") // the pinned conversation
    const iConv11 = text.indexOf("conv-11") // unpinned → stays in its folder
    // conv-12 renders under the Pinned header and above the Folders section…
    expect(iPinned).toBeLessThan(iConv12)
    expect(iConv12).toBeLessThan(iFolders)
    // …while the unpinned conv-11 lives down in the folders section.
    expect(iFolders).toBeLessThan(iConv11)
    // Migration, not duplication: 3 conversations → exactly 3 rendered cards.
    expect(probes.card).toBe(3)
  })

  it("omits the Pinned section entirely when nothing is pinned", () => {
    useAppWorkspaceStore.setState({ conversations: [conv(11, 1), conv(21, 2)] })
    render(tree())
    const text = document.body.textContent ?? ""
    expect(text).not.toContain("Pinned")
    expect(text).toContain("Folders")
  })
})

describe("SidebarConversationList — pinned drag gesture", () => {
  // Most recently pinned first, so the section starts out as 11, 12, 13.
  const PINNED = [11, 12, 13]
  let rectSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    localStorage.clear()
    pinReorder.mockClear()
    store.activeTabId = null
    store.tabSpec = []
    const folders = [folder(1, "F1")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: PINNED.map((id, i) =>
        conv(id, 1, { pinned_at: new Date(FIXED - i * MINUTE).toISOString() })
      ),
      // The real action, so the drop's local re-sort shows up on screen.
      updateConversationLocal:
        useAppWorkspaceStore.getInitialState().updateConversationLocal,
    })
    // Pinned rows stacked 32px apart from y=0 in their starting order; any
    // other element gets a tall box clear of them.
    rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        const index = PINNED.indexOf(
          Number(this.getAttribute("data-pinned-row-id"))
        )
        const top = index === -1 ? 0 : index * 32
        const height = index === -1 ? 600 : 32
        return {
          top,
          bottom: top + height,
          left: 0,
          right: 200,
          width: 200,
          height,
          x: 0,
          y: top,
          toJSON: () => ({}),
        } as DOMRect
      })
  })

  afterEach(() => {
    // Drain the one-shot click swallower a finished drag leaves behind.
    window.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    rectSpy.mockRestore()
  })

  const pinnedOrder = () =>
    Array.from(document.querySelectorAll("[data-pinned-row-id]"), (row) =>
      Number(row.getAttribute("data-pinned-row-id"))
    )

  it("moves the row, shows the drop line, and persists the new order", async () => {
    render(tree())
    expect(pinnedOrder()).toEqual([11, 12, 13])
    const rowBody = document.querySelector(
      '[data-pinned-row-id="11"] [data-conversation-id="11"]'
    )
    if (!rowBody) throw new Error("pinned row 11 not found")

    act(() => firePointer(rowBody, "pointerdown", { clientY: 16 }))
    act(() => firePointer(window, "pointermove", { clientY: 90 }))
    // Below every row's midpoint: one line, under the last row.
    const lines = document.querySelectorAll("[data-pin-drop-line]")
    expect(lines).toHaveLength(1)
    expect(lines[0].closest("[data-pinned-row-id]")).toBe(
      document.querySelector('[data-pinned-row-id="13"]')
    )

    await act(async () => {
      firePointer(window, "pointerup", { clientY: 90 })
    })
    expect(pinReorder).toHaveBeenCalledTimes(1)
    expect(pinReorder).toHaveBeenCalledWith([12, 13, 11])
    // Applied locally at once, not after a round trip.
    expect(pinnedOrder()).toEqual([12, 13, 11])
    expect(document.querySelector("[data-pin-drop-line]")).toBeNull()
  })

  /** Press pinned row `id` and drop it at `toY`: 0 lands above every row, 90
   *  below every row (the mocked boxes span y 0–96). */
  const dragPinned = async (id: number, toY: number) => {
    const rowBody = document.querySelector(
      `[data-pinned-row-id="${id}"] [data-conversation-id="${id}"]`
    )
    if (!rowBody) throw new Error(`pinned row ${id} not found`)
    act(() => firePointer(rowBody, "pointerdown", { clientY: 48 }))
    act(() => firePointer(window, "pointermove", { clientY: toY }))
    await act(async () => {
      firePointer(window, "pointerup", { clientY: toY })
    })
  }

  /** What the server broadcasts after saving `orderedIds`: one upsert per row. */
  const echoSavedOrder = (orderedIds: number[]) =>
    act(() => {
      const { conversations, applyConversationUpsert } =
        useAppWorkspaceStore.getState()
      orderedIds.forEach((id, index) => {
        const row = conversations.find((c) => c.id === id)
        if (row) applyConversationUpsert({ ...row, pin_order: index })
      })
    })

  it("saves one order at a time, and only the newest drop made meanwhile", async () => {
    const finishSave: (() => void)[] = []
    const deferredSave = () =>
      new Promise<void>((resolve) => finishSave.push(resolve))
    pinReorder
      .mockImplementationOnce(deferredSave)
      .mockImplementationOnce(deferredSave)
    render(tree())

    await dragPinned(11, 90) // 12, 13, 11
    expect(pinReorder).toHaveBeenCalledTimes(1)
    expect(pinReorder).toHaveBeenNthCalledWith(1, [12, 13, 11])

    // Two more drops while that save is in flight: both show at once, neither
    // is sent yet, so the older save can never land after a newer one.
    await dragPinned(12, 90) // 13, 11, 12
    await dragPinned(11, 0) // 11, 13, 12
    expect(pinnedOrder()).toEqual([11, 13, 12])
    expect(pinReorder).toHaveBeenCalledTimes(1)

    // The first save's upserts arrive ahead of its response and carry its
    // older order.
    echoSavedOrder([12, 13, 11])
    expect(pinnedOrder()).toEqual([12, 13, 11])

    // Once it is done, only the newest order goes out, and it is shown again.
    await act(async () => finishSave[0]())
    expect(pinReorder).toHaveBeenCalledTimes(2)
    expect(pinReorder).toHaveBeenNthCalledWith(2, [11, 13, 12])
    expect(pinnedOrder()).toEqual([11, 13, 12])

    await act(async () => finishSave[1]())
    echoSavedOrder([11, 13, 12])
    expect(pinReorder).toHaveBeenCalledTimes(2)
    expect(pinnedOrder()).toEqual([11, 13, 12])
  })

  it("leaves the order alone when the press never becomes a drag", async () => {
    render(tree())
    const rowBody = document.querySelector(
      '[data-pinned-row-id="11"] [data-conversation-id="11"]'
    )
    if (!rowBody) throw new Error("pinned row 11 not found")

    act(() => firePointer(rowBody, "pointerdown", { clientY: 16 }))
    act(() => firePointer(window, "pointermove", { clientY: 18 })) // 2px < 4px
    expect(document.querySelector("[data-pin-drop-line]")).toBeNull()
    await act(async () => {
      firePointer(window, "pointerup", { clientY: 18 })
    })
    expect(pinReorder).not.toHaveBeenCalled()
    expect(pinnedOrder()).toEqual([11, 12, 13])
  })
})

// jsdom has no PointerEvent and no layout, so the gesture is driven with plain
// bubbling events plus a mocked getBoundingClientRect. This exercises the
// component wiring (threshold → surface gating → commit/abort) that the pure
// index-math unit tests can't reach; real virtua scrolling/autoscroll still
// needs manual QA.
function firePointer(
  target: EventTarget,
  type: string,
  props: {
    clientX?: number
    clientY?: number
    pointerId?: number
    button?: number
  } = {}
) {
  const ev = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(ev, {
    pointerId: 1,
    button: 0,
    clientX: 0,
    clientY: 0,
    ...props,
  })
  target.dispatchEvent(ev)
}

describe("SidebarConversationList — folder drag gesture", () => {
  let rectSpy: MockInstance

  beforeEach(() => {
    vi.useFakeTimers({ now: FIXED })
    stableWorkspaceFns.applySidebarLayout.mockClear()
    const folders = [folder(1, "F1"), folder(2, "F2"), folder(3, "F3")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1), conv(21, 2), conv(31, 3)],
    })
    store.activeTabId = null
    store.tabSpec = []
    // Fixed geometry: viewport / drag surface anchored at top=0 and tall enough
    // that the test pointer Ys stay clear of the autoscroll edges.
    rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({
        top: 0,
        bottom: 600,
        left: 0,
        right: 200,
        width: 200,
        height: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect)
  })

  afterEach(() => {
    // A committed drag leaves a one-shot capture-phase "click" suppressor on
    // window whose rAF-based removal does not fire under fake timers. Drain it
    // with a throwaway window click (target=window never reaches the React root)
    // so it cannot swallow a later test's click.
    window.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    rectSpy.mockRestore()
    vi.useRealTimers()
  })

  function grip(folderId: number): HTMLElement {
    const button = document.querySelector(`[data-folder-id="${folderId}"]`)
    const el = button?.parentElement
    if (!el) throw new Error(`grip for folder ${folderId} not found`)
    return el
  }

  // Press folder 1, cross the 6px threshold (mounts the collapsed surface), then
  // move to y=40 → slot floor(40/32)=1 (a MIDDLE slot, distinct from the
  // bottom-clamp value the old bug produced), i.e. order [1,2,3] → [2,1,3].
  function dragFolderOneToSlotOne() {
    act(() => firePointer(grip(1), "pointerdown", { clientY: 100 }))
    // Threshold crossing flips into drag mode. The surface is not mounted yet,
    // so this move must NOT retarget (the regression Codex flagged).
    act(() => firePointer(window, "pointermove", { clientY: 120 }))
    // Surface mounted now → retarget to slot 1.
    act(() => firePointer(window, "pointermove", { clientY: 40 }))
  }

  it("commits the reorder to the targeted slot on pointerup", async () => {
    render(tree())
    dragFolderOneToSlotOne()
    await act(async () => {
      firePointer(window, "pointerup", { clientY: 40 })
    })
    expect(stableWorkspaceFns.applySidebarLayout).toHaveBeenCalledTimes(1)
    // A middle slot — not the last — so this can only pass with correct
    // surface-relative targeting, not the old bottom-clamp behavior. The wire
    // format is the full layout: with no groups, three top-level folders.
    expect(stableWorkspaceFns.applySidebarLayout).toHaveBeenCalledWith([
      { kind: "folder", id: 2, groupId: null },
      { kind: "folder", id: 1, groupId: null },
      { kind: "folder", id: 3, groupId: null },
    ])
  })

  it("reconciles the drop against a folder closed after the last pointer move", async () => {
    render(tree())
    dragFolderOneToSlotOne()
    // Another window removes folder 3 from the workspace in the window between
    // the last pointermove and the release. The RENDERED layout reconciles on
    // every render, but the drop persists a snapshot taken at that last move —
    // and `apply_sidebar_layout` is authoritative for every row it names, so
    // writing the pre-removal view would silently undo the other window's
    // change. The user's own move must still survive the reconcile.
    act(() => {
      const folders = [folder(1, "F1"), folder(2, "F2")]
      useAppWorkspaceStore.setState({ folders, allFolders: folders })
    })
    await act(async () => {
      firePointer(window, "pointerup", { clientY: 40 })
    })
    expect(stableWorkspaceFns.applySidebarLayout).toHaveBeenCalledWith([
      { kind: "folder", id: 2, groupId: null },
      { kind: "folder", id: 1, groupId: null },
    ])
  })

  it("does not reorder when released right after crossing the threshold (before the surface can retarget)", async () => {
    render(tree())
    act(() => firePointer(grip(1), "pointerdown", { clientY: 100 }))
    // Cross the threshold from a 'scrolled' position, then release immediately.
    // The collapsed surface mounts only after this move, so there is no valid
    // target yet — the old viewport-fallback would have bottom-clamped here.
    act(() => firePointer(window, "pointermove", { clientY: 200 }))
    await act(async () => {
      firePointer(window, "pointerup", { clientY: 200 })
    })
    expect(stableWorkspaceFns.applySidebarLayout).not.toHaveBeenCalled()
  })

  it("aborts without persisting on pointercancel", () => {
    render(tree())
    dragFolderOneToSlotOne()
    act(() => firePointer(window, "pointercancel", { clientY: 40 }))
    expect(stableWorkspaceFns.applySidebarLayout).not.toHaveBeenCalled()
  })

  it("aborts without persisting on Escape", () => {
    render(tree())
    dragFolderOneToSlotOne()
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
      )
    })
    expect(stableWorkspaceFns.applySidebarLayout).not.toHaveBeenCalled()
  })

  it("does nothing when the press never crosses the drag threshold", async () => {
    render(tree())
    act(() => firePointer(grip(1), "pointerdown", { clientY: 100 }))
    act(() => firePointer(window, "pointermove", { clientY: 103 })) // 3px < 6px
    await act(async () => {
      firePointer(window, "pointerup", { clientY: 103 })
    })
    expect(stableWorkspaceFns.applySidebarLayout).not.toHaveBeenCalled()
  })
})

// Drives the sticky overlay via the controllable virtua handle. The overlay is
// resolved from the layout effect at mount (no scroll event needed): set
// virtuaCtl.scrollOffset before render and assert the duplicated header. Real
// virtua scrolling / handoff smoothness still needs manual QA.
describe("SidebarConversationList — sticky folder header overlay", () => {
  beforeEach(() => {
    localStorage.clear() // folderExpanded persists across tests otherwise
    // The folders on top, as the row offsets below count them (the
    // assistants' section, first by default, last here).
    harness.sectionOrder = ["folders", "chats", "recent", "assistants"]
    const folders = [folder(1, "Folder 1"), folder(2, "Folder 2")]
    // rows: F1(0) c11(1) c12(2) F2(3) c21(4) c22(5) c23(6)
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(11, 1),
        conv(12, 1),
        conv(21, 2),
        conv(22, 2),
        conv(23, 2),
      ],
    })
    store.activeTabId = null
    store.tabSpec = []
  })

  function headerCount(folderId: number): number {
    return document.querySelectorAll(`[data-folder-id="${folderId}"]`).length
  }

  it("hides the overlay at the top of the list", () => {
    virtuaCtl.scrollOffset = 0
    render(tree())
    // Only the real in-list header exists for each folder.
    expect(headerCount(1)).toBe(1)
    expect(headerCount(2)).toBe(1)
  })

  it("shows a sticky overlay for the folder scrolled through", () => {
    virtuaCtl.scrollOffset = 40 // past F1's header (offset 0), inside conv 11
    render(tree())
    // Folder 1 header is duplicated in the DOM (in-list + overlay); folder 2 is
    // not.
    expect(headerCount(1)).toBe(2)
    expect(headerCount(2)).toBe(1)
    // Only one of the two is accessible: the in-list copy is suppressed
    // (inert + aria-hidden) so the overlay is the sole tab stop / announcement.
    const f1 = document.querySelectorAll('[data-folder-id="1"]')
    expect(
      (f1[0] as HTMLElement).closest('[aria-hidden="true"]')
    ).not.toBeNull()
    expect((f1[1] as HTMLElement).closest('[aria-hidden="true"]')).toBeNull()
    // The accessible (overlay) toggle exposes its expanded state to AT.
    expect((f1[1] as HTMLElement).getAttribute("aria-expanded")).toBe("true")
  })

  it("tracks the active folder as the scroll moves into the next folder", () => {
    virtuaCtl.scrollOffset = 130 // inside folder 2 (F2 header at offset 96)
    render(tree())
    expect(headerCount(1)).toBe(1)
    expect(headerCount(2)).toBe(2)
  })

  it("collapses from the overlay and scrolls the folder header to the top", () => {
    // rAF runs synchronously so the deferred scrollToIndex is observable.
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 0
    })
    try {
      virtuaCtl.scrollOffset = 130 // overlay shows folder 2
      render(tree())
      const headers = document.querySelectorAll('[data-folder-id="2"]')
      expect(headers.length).toBe(2)
      // headers[1] is the overlay copy (rendered after ScrollArea in DOM order).
      act(() => {
        fireEvent.click(headers[1] as HTMLElement)
      })
      // The folder collapsed (its conversation rows are gone).
      expect(document.body.textContent).not.toContain("conv-21")
      // The "Folders" section header occupies flat index 0, so folder 2's header
      // is flat index 4 → scrolled to the top, instant.
      expect(virtuaCtl.scrollToIndex).toHaveBeenCalledWith(
        4,
        expect.objectContaining({ align: "start" })
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("hides the overlay while a folder drag is in progress", () => {
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({
        top: 0,
        bottom: 600,
        left: 0,
        right: 200,
        width: 200,
        height: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect)
    try {
      virtuaCtl.scrollOffset = 40 // overlay shows folder 1
      render(tree())
      expect(headerCount(1)).toBe(2) // suppressed in-list + overlay
      // Drag a NON-sticky folder (folder 2) from its in-list header — folder 1's
      // in-list header is inert while its overlay is showing, and the overlay
      // itself has no drag grip.
      const grip = (
        document.querySelector('[data-folder-id="2"]') as HTMLElement
      ).parentElement as HTMLElement
      act(() => firePointer(grip, "pointerdown", { clientY: 100 }))
      act(() => firePointer(window, "pointermove", { clientY: 120 })) // cross 6px
      // Virtualizer unmounted → drag surface shows each folder once, overlay gone.
      expect(headerCount(1)).toBe(1)
      act(() => firePointer(window, "pointercancel", { clientY: 120 }))
    } finally {
      rectSpy.mockRestore()
    }
  })
})

describe("SidebarConversationList — scrollToActive across a worktree merge", () => {
  const EXPANDED_KEY = "workspace:sidebar-folder-expanded"

  beforeEach(() => {
    // Root folder 1 + worktree child folder 2 (parent_id = 1), one conversation
    // in each. Select the worktree conversation via the active tab.
    const folders = [folder(1, "Root"), folder(2, "Worktree", 1)]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1), conv(21, 2)],
    })
    store.activeTabId = "tab-21"
    store.tabSpec = [
      {
        id: "tab-21",
        conversationId: 21,
        agentType: "claude_code",
        folderId: 2,
        title: "conv-21",
        isPinned: false,
      },
    ]
    // Collapse the parent (root) group so the merged worktree row is initially
    // absent from the flat model.
    localStorage.setItem(EXPANDED_KEY, JSON.stringify({ 1: false }))
  })

  afterEach(() => {
    localStorage.removeItem(EXPANDED_KEY)
  })

  it("expands the parent group to reveal and scroll to a merged worktree conversation", () => {
    const ref = createRef<SidebarConversationListHandle>()
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList showCompleted sortMode="created" ref={ref} />
      </NextIntlClientProvider>
    )

    // Parent collapsed → the worktree row is not in the flat model, so no scroll
    // can resolve yet.
    expect(virtuaCtl.scrollToIndex).not.toHaveBeenCalled()

    act(() => {
      ref.current?.scrollToActive()
    })

    // The fix resolves the *display group* (parent folder 1), expands it, and the
    // deferred scroll then finds the worktree row. Pre-fix this stayed at 0
    // because it checked/expanded the child folder id (2) — never a rendered
    // group — so the row never entered the flat model.
    expect(virtuaCtl.scrollToIndex).toHaveBeenCalled()
  })
})

describe("SidebarConversationList — folder ⋯ opens the same menu as right-click", () => {
  beforeEach(() => {
    probes.card = 0
    probes.folder = 0
    const folders = [folder(1, "Folder 1")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1)],
    })
    store.activeTabId = null
    store.tabSpec = []
  })

  it("opens the folder context menu via the ⋯ button — no right-click needed", () => {
    render(tree())
    // Closed: Radix mounts the menu content lazily, so its items aren't present.
    expect(document.body.textContent).not.toContain("Manage conversations")

    // The ⋯ button dispatches a synthetic `contextmenu` event that bubbles to the
    // same <ContextMenuTrigger> the right-click uses — single source of truth.
    const moreBtn = document.querySelector('[aria-label="More options"]')
    expect(moreBtn).not.toBeNull()
    act(() => {
      fireEvent.click(moreBtn as HTMLElement)
    })

    // The identical menu is now open — assert a label unique to the folder menu.
    expect(document.body.textContent).toContain("Manage conversations")
  })
})

describe("SidebarConversationList — worktree grouping (Show worktrees)", () => {
  // A repo (folder 1) with two conversations, plus a worktree child (folder 2,
  // branch "feature-x") holding one conversation.
  const wtHarness: { rerender: () => void } = { rerender: () => {} }
  function WtHarness({ showWorktrees }: { showWorktrees: boolean }) {
    const [, setTick] = useState(0)
    useEffect(() => {
      wtHarness.rerender = () => setTick((n) => n + 1)
    }, [])
    return (
      <SidebarConversationList
        showCompleted
        showWorktrees={showWorktrees}
        sortMode="created"
      />
    )
  }
  function wtTree(showWorktrees: boolean) {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <WtHarness showWorktrees={showWorktrees} />
      </NextIntlClientProvider>
    )
  }

  function folderHeaderIds(): number[] {
    return Array.from(document.querySelectorAll("[data-folder-id]")).map((el) =>
      Number(el.getAttribute("data-folder-id"))
    )
  }

  beforeEach(() => {
    probes.card = 0
    probes.folder = 0
    probes.root = 0
    const wt = {
      ...folder(2, "wt-feature", 1),
      git_branch: "feature-x",
    } as unknown as FolderDetail
    const folders = [folder(1, "Repo"), wt]
    store.activeTabId = null
    store.tabSpec = []
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1), conv(12, 1), conv(21, 2)],
      // The container's live HEAD, which labels its "root" sub-group. `gitHeads`
      // has to be seeded too: it — not `branches` — is what makes the list's
      // `ensureGitHead` call short-circuit, and without it every render here
      // would fire a real transport read.
      branches: new Map([[1, "main"]]),
      gitHeads: new Map([
        [
          1,
          {
            is_repo: true,
            branch: "main",
            detached: false,
            short_sha: "abc1234",
          },
        ],
      ]),
    })
  })

  it("merges worktree conversations flat under the parent when off", () => {
    render(wtTree(false))
    // Only the repo gets a header; the worktree child is hidden and its
    // conversation is merged into the repo bucket — no container/root split.
    expect(folderHeaderIds()).toEqual([1])
    const text = document.body.textContent ?? ""
    expect(text).toContain("conv-11")
    expect(text).toContain("conv-12")
    expect(text).toContain("conv-21")
    // No worktree header → no branch label; no root sub-group (probes.root===0,
    // the unambiguous check — the "root" label is a generic word to match on).
    expect(text).not.toContain("feature-x")
    expect(probes.root).toBe(0)
  })

  it("splits the repo into a container + root sub-group + worktree sub-group when on", () => {
    render(wtTree(true))
    // Container header (repo id 1) → root sub-group header (also repo id 1, its
    // own sessions) → worktree header (id 2). The repo id appears twice: the
    // container and its root sub-group both carry it.
    expect(folderHeaderIds()).toEqual([1, 1, 2])
    const text = document.body.textContent ?? ""
    // Order: container "Repo" → "root" sub-group + its own convs → worktree
    // branch "feature-x" + the worktree's conv.
    const iRoot = text.indexOf("root")
    const iRepoConv = text.indexOf("conv-11")
    const iBranch = text.indexOf("feature-x")
    const iWtConv = text.indexOf("conv-21")
    expect(iRoot).toBeGreaterThanOrEqual(0)
    expect(iRepoConv).toBeGreaterThan(iRoot)
    expect(iBranch).toBeGreaterThan(iRepoConv)
    expect(iWtConv).toBeGreaterThan(iBranch)
    // Exactly one container header (FolderOpen) + one root sub-group (FolderRoot).
    expect(probes.folder).toBe(1)
    expect(probes.root).toBe(1)
  })

  it("labels the root sub-group with the container's live branch", () => {
    render(wtTree(true))
    // The main worktree's branch, in the same `branch [ name ]` shape the
    // worktree sibling below it uses — so the subtree reads as one column of
    // branches rather than one anonymous "root" above a list of them.
    expect(document.body.textContent).toContain("main [ root ]")
  })

  it("falls back to a bare 'root' when the container's HEAD is unknown", () => {
    // Detached HEAD, a non-repo, or simply not resolved yet. The label degrades
    // to the plain word rather than rendering empty brackets.
    useAppWorkspaceStore.setState({
      branches: new Map([[1, null]]),
      gitHeads: new Map([
        [1, { is_repo: true, branch: null, detached: true, short_sha: "abc" }],
      ]),
    })
    render(wtTree(true))
    const text = document.body.textContent ?? ""
    expect(text).not.toContain("[ root ]")
    // Still present as its own sub-group — this is a label fallback, not a
    // missing row (the glyph probe is the unambiguous check).
    expect(probes.root).toBe(1)
  })

  it("collapsing the root sub-group hides the repo's own sessions but keeps the worktree", () => {
    render(wtTree(true))
    expect(document.body.textContent).toContain("conv-11")

    // Toggle the root sub-group header (the SECOND data-folder-id=1 button, after
    // the container). Its own sessions collapse; the worktree stays visible.
    const repoHeaders = document.querySelectorAll('[data-folder-id="1"]')
    expect(repoHeaders).toHaveLength(2)
    act(() => {
      fireEvent.click(repoHeaders[1] as HTMLElement)
    })

    const text = document.body.textContent ?? ""
    expect(text).not.toContain("conv-11")
    expect(text).not.toContain("conv-12")
    // The worktree sub-group is untouched.
    expect(text).toContain("feature-x")
    expect(text).toContain("conv-21")
  })

  it("folds the root sub-group back to its short list once it or its container is hidden", () => {
    localStorage.clear()
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showWorktrees
          sortMode="created"
          folderSessionLimit={1}
        />
      </NextIntlClientProvider>
    )
    const ids = () =>
      Array.from(document.querySelectorAll("[data-conversation-id]")).map(
        (el) => Number(el.getAttribute("data-conversation-id"))
      )
    const showMore = () =>
      document.querySelector('[data-folder-more="1"]') as HTMLElement
    // [0] is the container, [1] its root sub-group.
    const header = (i: number) =>
      document.querySelectorAll('[data-folder-id="1"]')[i] as HTMLElement
    expect(ids()).toEqual([12, 21])

    act(() => {
      fireEvent.click(showMore())
    })
    expect(ids()).toEqual([12, 11, 21])
    act(() => {
      fireEvent.click(header(1))
    })
    expect(ids()).toEqual([21])
    act(() => {
      fireEvent.click(header(1))
    })
    expect(ids()).toEqual([12, 21])

    act(() => {
      fireEvent.click(showMore())
    })
    act(() => {
      fireEvent.click(header(0))
    })
    expect(ids()).toEqual([])
    act(() => {
      fireEvent.click(header(0))
    })
    expect(ids()).toEqual([12, 21])
  })

  it("labels a worktree sub-group `branch [ directory ]`", () => {
    // What a worktree registered through `open_worktree_folder_core` looks like:
    // the alias was seeded with the branch it was created on. `git_branch` on the
    // folder row is never written by the folder flow, so without the alias every
    // worktree fell back to its (long, derived) directory name alone.
    const cur = useAppWorkspaceStore.getState()
    const aliased = cur.allFolders.map((f) =>
      f.id === 2
        ? ({
            ...f,
            git_branch: null,
            alias: "feature-x",
          } as unknown as FolderDetail)
        : f
    )
    useAppWorkspaceStore.setState({ folders: aliased, allFolders: aliased })
    render(wtTree(true))

    // Same two-part label a repo header renders: what the worktree IS in front,
    // where it lives on disk bracketed behind it.
    expect(document.body.textContent ?? "").toContain(
      "feature-x [ wt-feature ]"
    )
  })

  it("leaves a worktree with no branch or alias on its bare directory name", () => {
    const cur = useAppWorkspaceStore.getState()
    const bare = cur.allFolders.map((f) =>
      f.id === 2
        ? ({ ...f, git_branch: null, alias: null } as unknown as FolderDetail)
        : f
    )
    useAppWorkspaceStore.setState({ folders: bare, allFolders: bare })
    render(wtTree(true))

    const text = document.body.textContent ?? ""
    expect(text).toContain("wt-feature")
    // No alias to lead with, so no empty brackets trailing the name either.
    expect(text).not.toContain("[ wt-feature ]")
  })

  it("keeps the connector spine continuous through an empty worktree sub-group", () => {
    // Add a second worktree (folder 3) with NO conversations → it renders the
    // empty-folder hint. That empty row must still draw the container spine
    // (ancestor rail) so the vertical connector doesn't break at "no
    // conversations".
    const wtEmpty = {
      ...folder(3, "wt-empty", 1),
      git_branch: "feature-y",
    } as unknown as FolderDetail
    const cur = useAppWorkspaceStore.getState()
    useAppWorkspaceStore.setState({
      folders: [...cur.folders, wtEmpty],
      allFolders: [...cur.allFolders, wtEmpty],
    })
    render(wtTree(true))

    const hint = enMessages.Folder.sidebar.emptyFolderHint
    const hintSpan = Array.from(document.querySelectorAll("span")).find(
      (s) => s.textContent === hint
    )
    expect(hintSpan).toBeTruthy()
    // The empty row (the hint span's row container) carries an ancestor rail.
    const row = hintSpan!.closest("div")
    expect(row?.querySelector("[data-subsession-rail]")).not.toBeNull()
  })

  it("keeps the single-status-event budget (1 card, 0 headers) with worktrees on", () => {
    render(wtTree(true))
    // Initial mount: all three conversations render a card.
    expect(probes.card).toBe(3)

    // Replace exactly the worktree's conversation (conv 21) with a new object;
    // every other summary keeps its identity (mirrors updateConversationLocal).
    const prev = useAppWorkspaceStore.getState().conversations
    const next = prev.slice()
    const idx = next.findIndex((c) => c.id === 21)
    next[idx] = { ...next[idx], status: "completed" }

    probes.card = 0
    probes.folder = 0
    probes.root = 0
    act(() => {
      useAppWorkspaceStore.setState({ conversations: next })
    })
    act(() => wtHarness.rerender())

    // Only the changed card re-renders; the container header AND the root
    // sub-group header (both keyed off `folders`, unchanged by a status event)
    // bail out, so the container split costs nothing extra per event. (The
    // worktree header shares the same memo + folder-derived props, so 0 root/
    // folder re-renders is sufficient evidence it bails too.)
    expect(probes.card).toBe(1)
    expect(probes.folder).toBe(0)
    expect(probes.root).toBe(0)
  })

  describe("while tabs follow the folder", () => {
    beforeEach(() => resetFolderTabsStore())
    afterEach(() => resetFolderTabsStore())

    // The container's header and its root row both carry the repo's id; the
    // worktree's header carries its own.
    const containerHeader = () =>
      document.querySelectorAll<HTMLElement>('[data-folder-id="1"]')[0]!
    const rootHeader = () =>
      document.querySelectorAll<HTMLElement>('[data-folder-id="1"]')[1]
    const worktreeHeader = () =>
      document.querySelector<HTMLElement>('[data-folder-id="2"]')
    const marked = (header: HTMLElement | null | undefined) =>
      header?.parentElement?.hasAttribute("data-scope-selected") ?? false

    it("marks the root row, not the container above it, for the repo's own scope", () => {
      act(() => {
        useFolderTabsStore.setState({ enabled: true, scope: 1 })
      })
      render(wtTree(true))
      expect(marked(rootHeader())).toBe(true)
      expect(rootHeader()).toHaveAttribute("aria-current", "true")
      expect(marked(containerHeader())).toBe(false)
      expect(containerHeader()).not.toHaveAttribute("aria-current")

      act(() => {
        fireEvent.click(worktreeHeader()!)
      })
      expect(useFolderTabsStore.getState().scope).toBe(2)
      expect(marked(worktreeHeader())).toBe(true)
      expect(marked(rootHeader())).toBe(false)
      // Selecting the container still selects its main worktree — the root
      // row — and the container stays unmarked.
      act(() => {
        fireEvent.click(containerHeader())
      })
      expect(useFolderTabsStore.getState().scope).toBe(1)
      expect(marked(rootHeader())).toBe(true)
      expect(marked(containerHeader())).toBe(false)
      expect(marked(worktreeHeader())).toBe(false)

      act(() => {
        fireEvent.click(rootHeader()!)
      })
      expect(useFolderTabsStore.getState().scope).toBe(1)
      expect(marked(rootHeader())).toBe(true)
      expect(marked(containerHeader())).toBe(false)
    })

    it("marks a folded container for the scope folded away inside it", () => {
      act(() => {
        useFolderTabsStore.setState({ enabled: true, scope: 2 })
      })
      render(wtTree(true))
      expect(marked(containerHeader())).toBe(false)
      // Fold the container: its disclosure button sits right after its row
      // button.
      act(() => {
        fireEvent.click(containerHeader().nextElementSibling as HTMLElement)
      })
      expect(worktreeHeader()).toBeNull()
      expect(rootHeader()).toBeUndefined()
      expect(marked(containerHeader())).toBe(true)

      act(() => {
        useFolderTabsStore.setState({ scope: 1 })
      })
      expect(marked(containerHeader())).toBe(true)
      act(() => {
        useFolderTabsStore.setState({ scope: "global" })
      })
      expect(marked(containerHeader())).toBe(false)

      // Unfolded, the rows that show the scopes take the mark back.
      act(() => {
        fireEvent.click(containerHeader().nextElementSibling as HTMLElement)
      })
      act(() => {
        useFolderTabsStore.setState({ scope: 1 })
      })
      expect(marked(rootHeader())).toBe(true)
      expect(marked(containerHeader())).toBe(false)
    })
  })
})

describe("SidebarConversationList — assistants' conversations", () => {
  function assistantTree(showAssistant: boolean) {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showAssistant={showAssistant}
          showRecent
          sortMode="created"
        />
      </NextIntlClientProvider>
    )
  }

  beforeEach(() => {
    const folders = [folder(1, "Repo")]
    store.activeTabId = null
    store.tabSpec = []
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(11, 1),
        conv(12, 1, { source: "personal_agent" }),
        conv(13, 1, {
          source: "personal_agent",
          pinned_at: new Date(FIXED).toISOString(),
        }),
      ],
    })
  })

  it("leaves them out of every section unless asked for, pinned ones too", () => {
    render(assistantTree(false))
    // The owner's own: under its folder and in Recent.
    expect(screen.getAllByText("conv-11")).toHaveLength(2)
    expect(screen.queryByText("conv-12")).toBeNull()
    expect(screen.queryByText("conv-13")).toBeNull()
  })

  it("lists them like any other when asked for", () => {
    render(assistantTree(true))
    expect(screen.getAllByText("conv-12")).toHaveLength(2)
    // Pinned: in Pinned, and only there.
    expect(screen.getAllByText("conv-13")).toHaveLength(1)
  })

  it("reads a folder holding only theirs as empty while they are hidden", () => {
    useAppWorkspaceStore.setState({
      conversations: [conv(12, 1, { source: "personal_agent" })],
    })
    render(assistantTree(false))
    expect(
      screen.getByText(enMessages.Folder.sidebar.emptyFolderHint)
    ).toBeInTheDocument()
    expect(
      screen.queryByText(enMessages.Folder.sidebar.noUnfinishedConversations)
    ).toBeNull()
  })
})

describe("SidebarConversationList — Recent section", () => {
  function recentTree(showRecent: boolean) {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent={showRecent}
          sortMode="created"
        />
      </NextIntlClientProvider>
    )
  }

  const RECENT = enMessages.Folder.sidebar.sectionRecent

  beforeEach(() => {
    probes.card = 0
    const folders = [folder(1, "Repo")]
    store.activeTabId = null
    store.tabSpec = []
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(11, 1),
        // A folderless chat-mode conversation and a conversation whose folder
        // is NOT open — Recent must take the first and drop the second.
        conv(12, 99, { kind: "chat" }),
        conv(13, 42),
      ],
    })
  })

  it("renders nothing for the section when showRecent is off", () => {
    render(recentTree(false))
    expect(document.body.textContent).not.toContain(RECENT)
    // Each conversation renders exactly one card (no Recent duplicates).
    expect(probes.card).toBe(2)
  })

  it("lists folder and chat conversations together, without duplicate React keys", () => {
    // A duplicated key would make React drop one of the two rows and log an
    // error; assert on the console as well as the card count.
    const errors: unknown[][] = []
    const spy = vi
      .spyOn(console, "error")
      .mockImplementation((...args: unknown[]) => {
        errors.push(args)
      })
    try {
      render(recentTree(true))
      // 2 reachable conversations × (canonical row + Recent row) = 4 cards.
      expect(probes.card).toBe(4)
      expect(errors).toEqual([])
    } finally {
      spy.mockRestore()
    }

    expect(document.body.textContent).toContain(RECENT)
    // conv-13 lives in a folder that is not open, so it is unreachable in the
    // Folders section and must stay out of Recent too.
    expect(document.body.textContent).not.toContain("conv-13")
  })

  it("collapses independently of the other sections", () => {
    render(recentTree(true))
    const header = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent === RECENT
    )
    expect(header).toBeTruthy()
    act(() => {
      fireEvent.click(header!)
    })
    // Its rows are gone; the Folders section's copies remain.
    expect(probes.card).toBe(4)
    expect(document.body.textContent).toContain("conv-11")
    expect(
      Array.from(document.querySelectorAll("[data-conversation-id]"))
    ).toHaveLength(2)
  })

  it("orders by last activity even though the sidebar sorts by creation time", () => {
    // The list under test is `sortMode="created"`. conv-11 was created first
    // but touched last; conv-12 is newer but idle. A section called "Recent"
    // must lead with conv-11 and show its activity stamp, not its birth date.
    // Timestamps hang off the real clock: this suite runs on real timers.
    const t0 = Date.now()
    // The collapse test above persists `{recent: true}` into
    // `workspace:sidebar-section-collapsed`, and the list hydrates from it.
    localStorage.clear()
    useAppWorkspaceStore.setState({
      conversations: [
        conv(11, 1, {
          created_at: new Date(t0 - 5 * MINUTE).toISOString(),
          updated_at: new Date(t0 - 30_000).toISOString(),
        }),
        conv(12, 1, {
          created_at: new Date(t0 - 4 * MINUTE).toISOString(),
          updated_at: new Date(t0 - 3 * MINUTE).toISOString(),
        }),
      ],
    })
    render(recentTree(true))

    // The Folders section emits the canonical copies first (creation order:
    // conv-12 is newer); everything after them is the Recent duplicate, in
    // activity order (conv-11 was touched last). Each row's text is its title
    // followed by its age label: the Folders copies keep their creation age
    // ("4m", "5m"), while the Recent copies read their last activity ("now"
    // for 30s ago, "3m"), so each row's position is explained by what it shows.
    const rows = Array.from(document.querySelectorAll("[data-conv-key]"))
    expect(rows.map((el) => el.textContent)).toEqual([
      "conv-124m",
      "conv-115m",
      "conv-11now",
      "conv-123m",
    ])
  })

  describe("paging", () => {
    // `recentLimit` starts at RECENT_PAGE_SIZE and only ever grew, so a list
    // expanded a few pages deep stayed that way for the rest of the session.
    // These cover the way back out.
    //
    // A literal rather than the constant: ten rows a page is the product
    // decision these assertions pin, so a changed page size has to be a
    // deliberate edit here too.
    const PAGE = 10
    const TOTAL = PAGE + 4

    // Recent duplicates every canonical row, so total cards = canonical + recent
    // slice. Counting the Recent slice alone keeps the assertions readable.
    const recentRowCount = () =>
      Array.from(document.querySelectorAll("[data-conversation-id]")).length -
      TOTAL

    const buttonWithText = (text: string) =>
      Array.from(document.querySelectorAll("button")).find((b) =>
        b.textContent?.includes(text)
      )
    const resetButton = () =>
      Array.from(document.querySelectorAll("button")).find(
        (b) => b.getAttribute("aria-label") === resetLabel
      )

    const showMoreLabel = (count: number) =>
      enMessages.Folder.sidebar.showMoreRecent.replace("{count}", String(count))
    const resetLabel = enMessages.Folder.sidebar.resetRecentLimit.replace(
      "{count}",
      String(PAGE)
    )

    beforeEach(() => {
      // The collapse test above persists `{recent: true}` into
      // `workspace:sidebar-section-collapsed`, and the list hydrates from it —
      // leave it and this whole section renders collapsed (zero rows).
      localStorage.clear()
      const folders = [folder(1, "Repo")]
      useAppWorkspaceStore.setState({
        folders,
        allFolders: folders,
        conversations: Array.from({ length: TOTAL }, (_, i) => conv(i + 1, 1)),
      })
    })

    it("folds a multi-page list back to the first page", () => {
      render(recentTree(true))
      expect(recentRowCount()).toBe(PAGE)
      // No reset on an untouched first page — there is nothing to fold back.
      expect(resetButton()).toBeUndefined()

      act(() => {
        fireEvent.click(buttonWithText(showMoreLabel(TOTAL - PAGE))!)
      })
      expect(recentRowCount()).toBe(TOTAL)

      // Everything is out, so the footer survives as a reset-only row: the
      // "show more" label is gone but the row itself is still the way back.
      expect(buttonWithText(showMoreLabel(0))).toBeUndefined()
      act(() => {
        fireEvent.click(buttonWithText(resetLabel)!)
      })
      expect(recentRowCount()).toBe(PAGE)
    })

    it("offers the reset at the row's right edge while pages remain", () => {
      // 3 pages' worth, so one "show more" click still leaves a remainder and
      // the footer keeps both affordances at once.
      const conversations = Array.from({ length: PAGE * 3 }, (_, i) =>
        conv(i + 1, 1)
      )
      useAppWorkspaceStore.setState({ conversations })
      render(recentTree(true))

      act(() => {
        fireEvent.click(buttonWithText(showMoreLabel(PAGE * 2))!)
      })
      const recentRows = () =>
        Array.from(document.querySelectorAll("[data-conversation-id]")).length -
        conversations.length
      expect(recentRows()).toBe(PAGE * 2)
      // Still more to reveal…
      expect(buttonWithText(showMoreLabel(PAGE))).toBeDefined()
      // …and the icon-only reset is a SIBLING of the row button, not nested
      // (buttons cannot nest) — so it is reachable on its own.
      const reset = resetButton()
      expect(reset).toBeDefined()
      expect(reset!.querySelector("button")).toBeNull()

      act(() => {
        fireEvent.click(reset!)
      })
      expect(recentRows()).toBe(PAGE)
    })

    it("keeps keyboard focus on the footer through a reset", () => {
      // The icon reset unmounts itself on activation, so without an explicit
      // hand-off focus falls to <body> — a keyboard user lands back at the top
      // of the document. Covers both variants: the icon (which disappears) and
      // the reset-only row (whose button survives as "show more").
      useAppWorkspaceStore.setState({
        conversations: Array.from({ length: PAGE * 3 }, (_, i) =>
          conv(i + 1, 1)
        ),
      })
      render(recentTree(true))
      act(() => {
        fireEvent.click(buttonWithText(showMoreLabel(PAGE * 2))!)
      })

      const icon = resetButton()!
      act(() => {
        icon.focus()
        fireEvent.click(icon)
      })
      expect(document.activeElement).not.toBe(document.body)
      const footer = buttonWithText(showMoreLabel(PAGE * 2))!
      expect(document.activeElement).toBe(footer)

      // Now the reset-only variant: reveal everything, then reset from the row.
      act(() => {
        fireEvent.click(buttonWithText(showMoreLabel(PAGE * 2))!)
      })
      act(() => {
        fireEvent.click(buttonWithText(showMoreLabel(PAGE))!)
      })
      const rowReset = buttonWithText(resetLabel)!
      act(() => {
        rowReset.focus()
        fireEvent.click(rowReset)
      })
      expect(document.activeElement).not.toBe(document.body)
      expect(document.activeElement).toBe(
        buttonWithText(showMoreLabel(PAGE * 2))
      )
    })
  })

  describe("kind filter", () => {
    const FILTER_KEY = "workspace:sidebar-recent-filter"
    const { noRecent, noRecentChats, noRecentFolders } =
      enMessages.Folder.sidebar

    // Cards rendered for one conversation: its canonical row (Folders or
    // Chat), plus a second one while Recent lists it too.
    const cardsFor = (id: number) =>
      document.querySelectorAll(`[data-conversation-id="${id}"]`).length

    // Radix arms its outside-pointer listener in a `setTimeout(0)` and jsdom has
    // no `PointerEvent`, so drive the header menu with real `MouseEvent`s under
    // the pointer-event names (same recipe as sidebar-section-header.test.tsx).
    async function settle() {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    }
    function press(target: Element) {
      for (const type of ["pointerdown", "pointerup", "click"]) {
        fireEvent(
          target,
          new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 })
        )
      }
    }
    // Open the header menu from the trigger carrying `triggerLabel` and pick
    // the option whose text is `option`.
    async function pick(triggerLabel: string, option: string) {
      await settle()
      press(document.querySelector(`[aria-label="${triggerLabel}"]`)!)
      await settle()
      const item = Array.from(
        document.querySelectorAll('[role="menuitemradio"]')
      ).find((el) => el.textContent === option)
      expect(item).toBeDefined()
      press(item!)
    }

    beforeEach(() => {
      // The collapse test above persists `{recent: true}`; left in place the
      // section renders collapsed, with no rows for a filter to narrow.
      localStorage.clear()
    })

    afterEach(() => {
      // The describes after this one reset only the storage keys they use, so
      // a filter left behind would quietly narrow Recent in all of them.
      localStorage.removeItem(FILTER_KEY)
    })

    it("restores the persisted filter on mount", () => {
      localStorage.setItem(FILTER_KEY, "chats")
      render(recentTree(true))
      // conv-12 (chat) stays in Recent; conv-11 (folder) keeps only its
      // Folders row.
      expect(cardsFor(12)).toBe(2)
      expect(cardsFor(11)).toBe(1)
    })

    it.each([
      // Only a folder conversation left, so "chats" empties Recent…
      { filter: "chats", only: conv(11, 1), hint: noRecentChats },
      // …and only a chat, so "folders" does.
      {
        filter: "folders",
        only: conv(12, 99, { kind: "chat" }),
        hint: noRecentFolders,
      },
    ])(
      "names the $filter filter when it narrows Recent to nothing",
      ({ filter, only, hint }) => {
        localStorage.setItem(FILTER_KEY, filter)
        useAppWorkspaceStore.setState({ conversations: [only] })
        render(recentTree(true))
        const text = document.body.textContent
        expect(text).toContain(hint)
        // Exactly one hint: neither the other filter's nor the unfiltered one.
        for (const other of [noRecent, noRecentChats, noRecentFolders]) {
          if (other !== hint) expect(text).not.toContain(other)
        }
      }
    )

    it("applies, persists and undoes a pick from the header menu", async () => {
      render(recentTree(true))
      expect(cardsFor(11)).toBe(2)
      expect(cardsFor(12)).toBe(2)

      await pick("Show in Recent: All", "Folders")
      expect(localStorage.getItem(FILTER_KEY)).toBe("folders")
      expect(cardsFor(11)).toBe(2)
      expect(cardsFor(12)).toBe(1)

      // Back to All from the (now relabelled) trigger: both kinds return.
      await pick("Show in Recent: Folders", "All")
      expect(localStorage.getItem(FILTER_KEY)).toBe("all")
      expect(cardsFor(11)).toBe(2)
      expect(cardsFor(12)).toBe(2)
    })
  })
})

describe("SidebarConversationList — time labels", () => {
  beforeEach(() => {
    // Section collapse and folder expansion persist across tests otherwise.
    localStorage.clear()
    const folders = [folder(1, "Repo")]
    store.activeTabId = null
    store.tabSpec = []
    useAppWorkspaceStore.setState({ folders, allFolders: folders })
  })

  it("updates changed time labels without re-rendering the list or cards", () => {
    vi.useFakeTimers({ now: FIXED })
    try {
      const hour = 60 * MINUTE
      const crossing = new Date(FIXED - 2 * hour + 90_000).toISOString()
      const steady = new Date(FIXED - 48 * hour - 3 * hour).toISOString()
      useAppWorkspaceStore.setState({
        conversations: [
          conv(41, 1, { created_at: crossing, updated_at: crossing }),
          conv(42, 1, { created_at: steady, updated_at: steady }),
        ],
      })
      const view = render(tree())
      const rows = () =>
        Array.from(
          view.container.querySelectorAll("[data-conv-key]"),
          (row) => row.textContent
        )
      const initial = rows()
      expect(initial.join(" ")).toContain("conv-411h")
      expect(initial.join(" ")).toContain("conv-422d")
      const firstRenderCount = probes.virtualizer
      const firstCardCount = probes.card

      act(() => vi.advanceTimersByTime(MINUTE))
      expect(rows()).toEqual(initial)
      expect(probes.card).toBe(firstCardCount)
      expect(probes.virtualizer).toBe(firstRenderCount)

      act(() => vi.advanceTimersByTime(MINUTE))
      expect(rows().join(" ")).toContain("conv-412h")
      expect(rows().join(" ")).toContain("conv-422d")
      expect(probes.card).toBe(firstCardCount)
      expect(probes.virtualizer).toBe(firstRenderCount)
      view.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it("labels Chat rows with the last activity they are ordered by", () => {
    // The list under test is `sortMode="created"`, and Chat orders by last
    // activity regardless. Timestamps hang off the real clock: this suite runs
    // on real timers, and the list's `now` is read at mount.
    const t0 = Date.now()
    const HOUR = 60 * MINUTE
    useAppWorkspaceStore.setState({
      conversations: [
        // Started two days ago, used 30s ago: Chat lists it first.
        conv(21, 99, {
          kind: "chat",
          created_at: new Date(t0 - 48 * HOUR).toISOString(),
          updated_at: new Date(t0 - 30_000).toISOString(),
        }),
        conv(22, 99, {
          kind: "chat",
          created_at: new Date(t0 - HOUR).toISOString(),
          updated_at: new Date(t0 - HOUR).toISOString(),
        }),
        // Pinned (ordered by pin time) and Folders (ordered by creation here)
        // keep the creation age.
        conv(23, 99, {
          kind: "chat",
          created_at: new Date(t0 - 3 * HOUR).toISOString(),
          updated_at: new Date(t0 - 30_000).toISOString(),
          pinned_at: new Date(t0 - 30_000).toISOString(),
        }),
        conv(24, 1, {
          created_at: new Date(t0 - 5 * MINUTE).toISOString(),
          updated_at: new Date(t0 - 30_000).toISOString(),
        }),
      ],
    })
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList showCompleted sortMode="created" />
      </NextIntlClientProvider>
    )

    // Pinned, Folders, then Chat; each row's text is its title followed by
    // its age label. Chat reads "now" above "1h" (its order), not "2d" above
    // "1h".
    const rows = Array.from(document.querySelectorAll("[data-conv-key]"))
    expect(rows.map((el) => el.textContent)).toEqual([
      "conv-233h",
      "conv-245m",
      "conv-21now",
      "conv-221h",
    ])
  })
})

describe("SidebarConversationList — expand / collapse all", () => {
  const SECTION_COLLAPSED_KEY = "workspace:sidebar-section-collapsed"
  const FOLDER_EXPANDED_KEY = "workspace:sidebar-folder-expanded"
  const { sectionPinned, sectionFolders, sectionChats, sectionRecent } =
    enMessages.Folder.sidebar
  const ALL_SECTIONS = [
    sectionPinned,
    sectionFolders,
    sectionChats,
    sectionRecent,
  ]

  // The section header's toggle carries the state under test; its textContent is
  // exactly the label (the chevron is an svg).
  const sectionHeader = (label: string) =>
    Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent === label
    )
  const expandedOf = (label: string) =>
    sectionHeader(label)?.getAttribute("aria-expanded")

  function renderList() {
    const ref = createRef<SidebarConversationListHandle>()
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent
          sortMode="created"
          ref={ref}
        />
      </NextIntlClientProvider>
    )
    return ref
  }

  beforeEach(() => {
    localStorage.removeItem(SECTION_COLLAPSED_KEY)
    localStorage.removeItem(FOLDER_EXPANDED_KEY)
    const folders = [folder(1, "Repo")]
    store.activeTabId = null
    store.tabSpec = []
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        // conv-11 is folder-bound (Folders + Recent), conv-12 is folderless
        // chat mode (Chat + Recent only), conv-14 is pinned (Pinned only).
        conv(11, 1),
        conv(12, 99, { kind: "chat" }),
        conv(14, 1, { pinned_at: new Date(FIXED).toISOString() }),
      ],
    })
  })

  afterEach(() => {
    localStorage.removeItem(SECTION_COLLAPSED_KEY)
    localStorage.removeItem(FOLDER_EXPANDED_KEY)
  })

  it("closes all four section headers, not just the folder groups", () => {
    const ref = renderList()
    for (const label of ALL_SECTIONS) expect(expandedOf(label)).toBe("true")

    act(() => ref.current?.collapseAll())

    for (const label of ALL_SECTIONS) expect(expandedOf(label)).toBe("false")
    // Not just the header state — every row is actually gone. The three
    // conversations cover the three ways a row can reach the list: conv-11 via
    // a folder group, conv-12 (folderless chat mode) via Chat + Recent, conv-14
    // via Pinned. What is left is four headers and nothing under them.
    for (const title of ["conv-11", "conv-12", "conv-14"])
      expect(document.body.textContent).not.toContain(title)
    expect(document.querySelectorAll("[data-conversation-id]")).toHaveLength(0)
    expect(
      JSON.parse(localStorage.getItem(SECTION_COLLAPSED_KEY) ?? "{}")
    ).toMatchObject({ pinned: true, folders: true, chats: true, recent: true })
  })

  it("re-opens every section AND the folder groups under them on expandAll", () => {
    const ref = renderList()
    act(() => ref.current?.collapseAll())
    act(() => ref.current?.expandAll())

    for (const label of ALL_SECTIONS) expect(expandedOf(label)).toBe("true")
    // Section collapse and per-folder collapse are stored separately, so
    // re-opening "Folders" is not enough on its own — conv-11 is only back if
    // its folder group was restored too.
    for (const title of ["conv-11", "conv-12", "conv-14"])
      expect(document.body.textContent).toContain(title)
    expect(
      JSON.parse(localStorage.getItem(SECTION_COLLAPSED_KEY) ?? "{}")
    ).toMatchObject({
      pinned: false,
      folders: false,
      chats: false,
      recent: false,
    })
  })

  it("is idempotent — a second collapseAll writes nothing new", () => {
    const ref = renderList()
    act(() => ref.current?.collapseAll())
    const afterFirst = localStorage.getItem(SECTION_COLLAPSED_KEY)

    act(() => ref.current?.collapseAll())

    expect(localStorage.getItem(SECTION_COLLAPSED_KEY)).toBe(afterFirst)
    for (const label of ALL_SECTIONS) expect(expandedOf(label)).toBe("false")
  })
})

describe("SidebarConversationList — folder groups", () => {
  function group(
    id: number,
    name: string,
    sortOrder: number,
    color = "inherit"
  ) {
    return { id, name, color, sort_order: sortOrder }
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: FIXED })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("renders a group heading and nests its member folder under it", () => {
    // sort_order 1/2/3 across the shared top-level space: loose folder, then
    // the group, then another loose folder — the interleaving the feature is for.
    const folders = [
      { ...folder(1, "Loose A"), sort_order: 1, group_id: null },
      { ...folder(5, "Member"), sort_order: 1, group_id: 7 },
      { ...folder(9, "Loose B"), sort_order: 3, group_id: null },
    ] as FolderDetail[]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      folderGroups: [group(7, "Work", 2)],
      conversations: [],
    })
    const { getByText, container } = render(tree())

    expect(getByText("Work")).not.toBeNull()
    // Rendered order follows the shared sort_order space, not "groups last".
    const labels = Array.from(
      container.querySelectorAll("[data-folder-id], [data-folder-group-id]")
    ).map((el) =>
      el.getAttribute("data-folder-group-id")
        ? `group:${el.getAttribute("data-folder-group-id")}`
        : `folder:${el.getAttribute("data-folder-id")}`
    )
    expect(labels).toEqual(["folder:1", "group:7", "folder:5", "folder:9"])
  })

  it("shows the empty hint for a group with no folders", () => {
    useAppWorkspaceStore.setState({
      folders: [],
      allFolders: [],
      folderGroups: [group(7, "Work", 1)],
      conversations: [conv(11, 1)],
    })
    const { getByText } = render(tree())
    // A freshly created group is empty and must still render something to
    // drag into.
    expect(getByText("No folders in this group")).not.toBeNull()
  })

  it("collapsing a group hides its members and persists the state", () => {
    const folders = [
      { ...folder(5, "Member"), sort_order: 1, group_id: 7 },
    ] as FolderDetail[]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      folderGroups: [group(7, "Work", 1)],
      conversations: [],
    })
    const { container, getByText } = render(tree())
    expect(container.querySelector('[data-folder-id="5"]')).not.toBeNull()

    act(() => {
      fireEvent.click(getByText("Work"))
    })
    expect(container.querySelector('[data-folder-id="5"]')).toBeNull()
    expect(
      JSON.parse(
        localStorage.getItem("workspace:sidebar-folder-group-expanded") ?? "{}"
      )
    ).toEqual({ 7: false })
  })

  it("toggles a group from its focused heading with the keyboard", async () => {
    localStorage.removeItem("workspace:sidebar-folder-group-expanded")
    const folders = [
      { ...folder(5, "Member"), sort_order: 1, group_id: 7 },
    ] as FolderDetail[]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      folderGroups: [group(7, "Work", 1)],
      conversations: [conv(51, 5)],
    })
    // user-event waits on real timers between keystrokes; nothing here reads
    // the clock this suite pins.
    vi.useRealTimers()
    const user = userEvent.setup()
    const { container } = render(tree())
    const heading = container.querySelector(
      '[data-folder-group-id="7"]'
    ) as HTMLElement
    expect(heading.getAttribute("aria-expanded")).toBe("true")
    heading.focus()

    await user.keyboard("{Enter}")
    expect(heading.getAttribute("aria-expanded")).toBe("false")
    expect(container.querySelector('[data-conversation-id="51"]')).toBeNull()

    await user.keyboard(" ")
    expect(heading.getAttribute("aria-expanded")).toBe("true")
    expect(
      container.querySelector('[data-conversation-id="51"]')
    ).not.toBeNull()
  })

  // The heading's badge counts RUNNING sessions across the whole group (the
  // folder header's badge, one level up) — not how many folders it holds.
  function groupWith(
    members: number[],
    conversations: DbConversationSummary[],
    groupColor = "inherit"
  ) {
    // The collapse test above persists `{7: false}` and nothing clears
    // localStorage between tests, so a group seeded here would start collapsed
    // (members hidden) purely because of test order.
    localStorage.removeItem("workspace:sidebar-folder-group-expanded")
    const folders = members.map(
      (id, i) =>
        ({
          ...folder(id, `Member ${id}`),
          sort_order: i + 1,
          group_id: 7,
        }) as FolderDetail
    )
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      folderGroups: [group(7, "Work", 1, groupColor)],
      conversations,
    })
  }

  it("badges the group with the running sessions of ALL its folders", () => {
    groupWith(
      [5, 6],
      [
        conv(11, 5, { status: "in_progress" }),
        conv(12, 5, { status: "done" }),
        conv(13, 6, { status: "in_progress" }),
      ]
    )
    const { container } = render(tree())

    const heading = container.querySelector('[data-folder-group-id="7"]')
    expect(heading?.textContent).toContain("2")
    // Same label the folder headers use, so the two badges read as one signal.
    expect(
      heading?.querySelector('[title="2 sessions running"]')
    ).not.toBeNull()
  })

  it("renders no group badge when nothing in it is running", () => {
    groupWith([5], [conv(11, 5, { status: "done" })])
    const { container } = render(tree())

    const heading = container.querySelector('[data-folder-group-id="7"]')
    expect(heading?.textContent).toBe("Work")
  })

  // A folder / group colour is a label for the ROW, not a skin for the sessions
  // under it: the list must not wrap anything in a `data-theme` scope any more.
  it("never re-themes conversation cards with the folder colour", () => {
    groupWith([5], [conv(11, 5)])
    const { container } = render(tree())

    expect(container.querySelector("[data-conversation-id]")).not.toBeNull()
    expect(container.querySelectorAll("[data-theme]")).toHaveLength(0)
  })

  // The colour lands on the title text of both row kinds, through the same
  // mechanism, so a group and a folder tint identically.
  it("tints the group and folder titles with the chosen colour", () => {
    groupWith([5], [], "red")
    const { getByText } = render(tree())

    // `folder()` seeds every folder as "blue".
    for (const title of [getByText("Member 5"), getByText("Work")]) {
      expect(title.className).toContain("folder-title-tint")
      expect(title.className).not.toContain("text-sidebar-foreground/")
      const style = title.getAttribute("style") ?? ""
      expect(style).toContain("--folder-title-light")
      expect(style).toContain("--folder-title-dark")
    }
  })

  // `inherit` is the default, and it must stay on the plain sidebar colour —
  // the same one a folder title falls back to — rather than pick a tint.
  it("leaves an uncoloured group title on the default sidebar colour", () => {
    groupWith([5], [])
    const title = render(tree()).getByText("Work")

    expect(title.className).toContain("text-sidebar-foreground/75")
    expect(title.className).not.toContain("folder-title-tint")
    expect(title.getAttribute("style")).toBeNull()
  })

  // A group heading carries the Folders heading's Clone Repository / Open
  // Folder pair, and whatever folder they open is filed into that group.
  describe("adding a folder from a group heading", () => {
    const GROUP_EXPANDED_KEY = "workspace:sidebar-folder-group-expanded"
    const setFolderGroup = vi.fn<
      (folderId: number, groupId: number | null) => Promise<void>
    >(() => Promise.resolve())

    // Collapsing persists, and nothing else clears this key between tests.
    afterEach(() => {
      localStorage.removeItem(GROUP_EXPANDED_KEY)
    })

    beforeEach(() => {
      setFolderGroup.mockClear()
      folderDialogs.clone = null
      folderDialogs.browser = null
      localStorage.removeItem(GROUP_EXPANDED_KEY)
      const folders = [
        { ...folder(5, "Member"), sort_order: 1, group_id: 7 },
        { ...folder(9, "Loose"), sort_order: 2, group_id: null },
      ] as FolderDetail[]
      useAppWorkspaceStore.setState({
        folders,
        allFolders: folders,
        folderGroups: [group(7, "Work", 1)],
        conversations: [],
        setFolderGroup,
      })
    })

    /** The heading row of group 7 — the toggle and its trailing actions. */
    function groupRow() {
      const toggle = document.querySelector('[data-folder-group-id="7"]')
      if (!toggle?.parentElement) throw new Error("group 7 heading not found")
      return within(toggle.parentElement)
    }

    /** The Folders section heading's action with this label — the one copy of
     *  it that is NOT inside a group heading. */
    function headingAction(label: string): HTMLElement {
      const groupHeading = document.querySelector('[data-folder-group-id="7"]')
        ?.parentElement as HTMLElement | null | undefined
      const match = Array.from(
        document.querySelectorAll<HTMLElement>(`[aria-label="${label}"]`)
      ).find((el) => !groupHeading?.contains(el))
      if (!match) throw new Error(`Folders heading action ${label} not found`)
      return match
    }

    /** A folder as `openFolder` resolves it: brand new, so at the top level. */
    function opened(id: number, overrides: Partial<FolderDetail> = {}) {
      return {
        ...folder(id, `Opened ${id}`),
        sort_order: 3,
        group_id: null,
        ...overrides,
      } as FolderDetail
    }

    async function report(
      dialog: FolderDialogProbe | null,
      detail: FolderDetail
    ) {
      await act(async () => {
        dialog?.onFolderOpened?.(detail)
        // The placement awaits the (stubbed) move before it opens the group.
        await Promise.resolve()
      })
    }

    it("files a folder opened from the group's Open Folder into the group", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Open Folder"))
      })
      expect(folderDialogs.browser?.open).toBe(true)

      await report(folderDialogs.browser, opened(42))

      expect(setFolderGroup).toHaveBeenCalledTimes(1)
      expect(setFolderGroup).toHaveBeenCalledWith(42, 7)
    })

    it("files a repository cloned from the group into the group", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Clone Repository"))
      })
      expect(folderDialogs.clone?.open).toBe(true)

      await report(folderDialogs.clone, opened(42))

      expect(setFolderGroup).toHaveBeenCalledTimes(1)
      expect(setFolderGroup).toHaveBeenCalledWith(42, 7)
    })

    it("leaves folders added from the Folders heading at the top level", async () => {
      render(tree())
      act(() => {
        fireEvent.click(headingAction("Open Folder"))
      })
      expect(folderDialogs.browser?.open).toBe(true)
      await report(folderDialogs.browser, opened(42))

      act(() => {
        fireEvent.click(headingAction("Clone Repository"))
      })
      expect(folderDialogs.clone?.open).toBe(true)
      await report(folderDialogs.clone, opened(43))

      expect(setFolderGroup).not.toHaveBeenCalled()
    })

    it("files a clone into the group it started from, even if the dialog is reopened elsewhere", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Clone Repository"))
      })
      // What a slow clone keeps hold of: the callback of the render its Clone
      // click happened in (see the CloneDialog test pinning that side).
      const startedFromGroup = folderDialogs.clone?.onFolderOpened
      act(() => {
        fireEvent.click(headingAction("Clone Repository"))
      })
      expect(folderDialogs.clone?.onFolderOpened).not.toBe(startedFromGroup)

      await act(async () => {
        startedFromGroup?.(opened(42))
        await Promise.resolve()
      })

      expect(setFolderGroup).toHaveBeenCalledTimes(1)
      expect(setFolderGroup).toHaveBeenCalledWith(42, 7)
    })

    it("files every root one open-folder session opens", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Open Folder"))
      })

      // The dialog's "Change" step goes back and opens another root; both
      // were opened from this group.
      await report(folderDialogs.browser, opened(42))
      await report(folderDialogs.browser, opened(43))

      expect(setFolderGroup.mock.calls).toEqual([
        [42, 7],
        [43, 7],
      ])
    })

    it("does not carry a group into a later opening from the Folders heading", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Open Folder"))
      })
      // The dialog is closed without opening anything, then reopened from the
      // section heading: that opening names no group, so none may stick.
      act(() => {
        fireEvent.click(headingAction("Open Folder"))
      })

      await report(folderDialogs.browser, opened(42))

      expect(setFolderGroup).not.toHaveBeenCalled()
    })

    it("opens a collapsed group to show the folder that landed in it", async () => {
      render(tree())
      act(() => {
        fireEvent.click(document.querySelector('[data-folder-group-id="7"]')!)
      })
      expect(document.querySelector('[data-folder-id="5"]')).toBeNull()

      act(() => {
        fireEvent.click(groupRow().getByLabelText("Open Folder"))
      })
      await report(folderDialogs.browser, opened(42))

      expect(setFolderGroup).toHaveBeenCalledWith(42, 7)
      expect(document.querySelector('[data-folder-id="5"]')).not.toBeNull()
      expect(
        JSON.parse(localStorage.getItem(GROUP_EXPANDED_KEY) ?? "{}")
      ).toEqual({ 7: true })
    })

    it("leaves a folder that is already in the group where it is", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Open Folder"))
      })

      // Re-moving a member would only shuffle it to the end of the group.
      await report(folderDialogs.browser, opened(5, { group_id: 7 }))

      expect(setFolderGroup).not.toHaveBeenCalled()
    })

    it("leaves a worktree of an open repo with its repo", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Open Folder"))
      })

      // Folder 9 is open, so this worktree renders under it wherever it sits
      // and has no row of its own to file.
      await report(folderDialogs.browser, opened(43, { parent_id: 9 }))

      expect(setFolderGroup).not.toHaveBeenCalled()
    })

    it("keeps the folder at the top level when the group is gone by the time it opens", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Open Folder"))
      })
      // Deleted from another window while the dialog was open.
      act(() => {
        useAppWorkspaceStore.setState({ folderGroups: [] })
      })

      await report(folderDialogs.browser, opened(42))

      expect(setFolderGroup).not.toHaveBeenCalled()
    })

    it("says so when the folder cannot be filed, and leaves the group shut", async () => {
      const toastError = vi.spyOn(toast, "error").mockImplementation(() => 0)
      setFolderGroup.mockImplementationOnce(() =>
        Promise.reject(new Error("boom"))
      )
      try {
        render(tree())
        act(() => {
          fireEvent.click(document.querySelector('[data-folder-group-id="7"]')!)
        })
        act(() => {
          fireEvent.click(groupRow().getByLabelText("Open Folder"))
        })

        await report(folderDialogs.browser, opened(42))

        expect(toastError).toHaveBeenCalledWith("Failed to move folder: boom")
        // Nothing landed, so there is nothing to open the group for.
        expect(document.querySelector('[data-folder-id="5"]')).toBeNull()
      } finally {
        toastError.mockRestore()
      }
    })
  })
})

describe("SidebarConversationList — tag filter", () => {
  // Rendered with its own filter prop; the provider stays mounted so `t` is
  // stable, exactly like `tree()`.
  const filterHarness: { set: (f: TagFilter) => void } = { set: () => {} }
  function FilteredHarness({ initial }: { initial: TagFilter }) {
    const [filter, setFilter] = useState(initial)
    useEffect(() => {
      filterHarness.set = setFilter
    }, [])
    return (
      <SidebarConversationList
        showCompleted
        sortMode="created"
        tagFilter={filter}
      />
    )
  }
  const filtered = (initial: TagFilter) => (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <FilteredHarness initial={initial} />
    </NextIntlClientProvider>
  )

  beforeEach(() => {
    probes.card = 0
    probes.folder = 0
    store.activeTabId = null
    store.tabSpec = []
    const folders = [folder(1, "Folder 1"), folder(2, "Folder 2")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(11, 1, { tag_ids: [5] }),
        conv(12, 1),
        conv(21, 2, { tag_ids: [6] }),
        conv(31, 9, { kind: "chat" }),
      ],
    })
  })

  const shownIds = (container: HTMLElement) =>
    [...container.querySelectorAll("[data-conversation-id]")].map((el) =>
      Number(el.getAttribute("data-conversation-id"))
    )

  it("shows only matching conversations and drops folders with no match", () => {
    const { container, getByText } = render(
      filtered({ tagIds: [5], mode: "any" })
    )
    expect(shownIds(container)).toEqual([11])
    expect(container.querySelector('[data-folder-id="1"]')).not.toBeNull()
    expect(container.querySelector('[data-folder-id="2"]')).toBeNull()
    // The Chat section is still there, saying why it is empty.
    expect(getByText("No conversations with these tags")).toBeTruthy()
  })

  it("matches all selected tags in all mode", () => {
    useAppWorkspaceStore.setState({
      conversations: [
        conv(11, 1, { tag_ids: [5, 6] }),
        conv(12, 1, { tag_ids: [5] }),
      ],
    })
    const { container } = render(filtered({ tagIds: [5, 6], mode: "all" }))
    expect(shownIds(container)).toEqual([11])
  })

  it("puts every folder back once the filter is cleared", () => {
    const { container } = render(filtered({ tagIds: [5], mode: "any" }))
    act(() => filterHarness.set({ tagIds: [], mode: "any" }))
    expect(shownIds(container).sort()).toEqual([11, 12, 21, 31])
    expect(container.querySelector('[data-folder-id="2"]')).not.toBeNull()
  })

  it("still re-renders only the changed card under an active filter", () => {
    render(filtered({ tagIds: [5, 6], mode: "any" }))
    const prev = useAppWorkspaceStore.getState().conversations
    const next = prev.slice()
    const idx = next.findIndex((c) => c.id === 21)
    next[idx] = { ...next[idx], status: "completed" }
    probes.card = 0
    probes.folder = 0
    act(() => {
      useAppWorkspaceStore.setState({ conversations: next })
    })
    expect(probes.card).toBe(1)
    expect(probes.folder).toBe(0)
  })
})

describe("SidebarConversationList — only the open tabs", () => {
  const harness: { set: (on: boolean) => void } = { set: () => {} }
  function Harness() {
    const [on, setOn] = useState(true)
    useEffect(() => {
      harness.set = setOn
    }, [])
    return (
      <SidebarConversationList
        showCompleted={false}
        showAssistant={false}
        showRecent
        folderSessionLimit={1}
        sortMode="created"
        openTabsOnly={on}
      />
    )
  }
  const ui = () => (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <Harness />
    </NextIntlClientProvider>
  )
  const tab = (id: number) => ({
    id: `t-${id}`,
    conversationId: id,
    agentType: "codex",
    folderId: 1,
    title: `Session ${id}`,
    isPinned: true,
  })
  const { sectionRecent, noRecentChats } = enMessages.Folder.sidebar
  const FILTER_KEY = "workspace:sidebar-recent-filter"
  // The sessions listed in their own section, and those Recent (the last
  // section) lists again, in its order.
  const listed = (container: HTMLElement) => {
    const own: number[] = []
    const recent: number[] = []
    let inRecent = false
    for (const el of container.querySelectorAll(
      "button[aria-expanded], [data-conversation-id]"
    )) {
      const id = el.getAttribute("data-conversation-id")
      if (id) (inRecent ? recent : own).push(Number(id))
      else if (el.textContent?.startsWith(sectionRecent)) inRecent = true
    }
    return { own: own.sort(), recent, hasRecent: inRecent }
  }
  const shownIds = (container: HTMLElement) => listed(container).own

  afterEach(() => localStorage.removeItem(FILTER_KEY))

  beforeEach(() => {
    localStorage.clear()
    store.activeTabId = null
    const folders = [folder(1, "Folder 1"), folder(2, "Folder 2")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(11, 1),
        conv(12, 1),
        conv(13, 1, { status: "completed" }),
        conv(14, 1, { source: "personal_agent" }),
        conv(21, 2),
        conv(31, 9, { kind: "chat" }),
      ],
    })
  })

  it("lists every open tab, past the folder limit and the other options", () => {
    store.tabSpec = [tab(12), tab(13), tab(14)]
    const { container, queryByText } = render(ui())
    expect(shownIds(container)).toEqual([12, 13, 14])
    expect(container.querySelector('[data-folder-id="2"]')).toBeNull()
    // A section without tabs takes no room to say so.
    expect(queryByText("No open tabs here")).toBeNull()
  })

  it("lists the open tabs, and only them, in Recent, newest first", () => {
    const at = (minutesAgo: number) => ({
      updated_at: new Date(FIXED - minutesAgo * MINUTE).toISOString(),
    })
    useAppWorkspaceStore.setState({
      conversations: [
        conv(11, 1, at(0)),
        conv(12, 1, at(3)),
        conv(13, 1, { status: "completed", ...at(1) }),
        conv(31, 9, { kind: "chat", ...at(2) }),
      ],
    })
    store.tabSpec = [tab(12), tab(13), tab(31)]
    const { container } = render(ui())
    expect(listed(container).recent).toEqual([13, 31, 12])
  })

  it("leaves Recent out when no open tab belongs in it", () => {
    useAppWorkspaceStore.setState({
      conversations: [
        conv(11, 1),
        conv(12, 1, { pinned_at: new Date(FIXED).toISOString() }),
      ],
    })
    store.tabSpec = [tab(12)]
    const { container } = render(ui())
    expect(listed(container)).toEqual({
      own: [12],
      recent: [],
      hasRecent: false,
    })
  })

  it("keeps Recent's heading when its own filter hides every open tab", () => {
    localStorage.setItem(FILTER_KEY, "chats")
    store.tabSpec = [tab(12)]
    const { container, queryByText } = render(ui())
    expect(listed(container)).toEqual({
      own: [12],
      recent: [],
      hasRecent: true,
    })
    // It names the filter: there are open tabs.
    expect(queryByText(noRecentChats)).not.toBeNull()
    expect(queryByText("No open tabs here")).toBeNull()
  })

  it("shows no Folders section when only chats are open", () => {
    store.tabSpec = [tab(31)]
    const { container, queryByText } = render(ui())
    expect(shownIds(container)).toEqual([31])
    expect(listed(container).recent).toEqual([31])
    expect(queryByText("No open tabs here")).toBeNull()
  })

  it("says once that nothing is open", () => {
    store.tabSpec = []
    const { container, getAllByText } = render(ui())
    expect(listed(container)).toEqual({ own: [], recent: [], hasRecent: false })
    expect(getAllByText("No open tabs here")).toHaveLength(1)
  })

  it("keeps the session a sub-agent's tab belongs to", () => {
    store.tabSpec = [
      {
        ...tab(1),
        id: "sub-21-x",
        conversationId: null,
        subagent: { parentConversationId: 21, toolCallId: "x" },
      },
      // A draft has no row.
      { ...tab(2), id: "draft", conversationId: null },
    ]
    const { container } = render(ui())
    expect(shownIds(container)).toEqual([21])
  })

  it("goes back to the whole list, with its options, when switched off", () => {
    store.tabSpec = [tab(12)]
    const { container } = render(ui())
    expect(shownIds(container)).toEqual([12])
    act(() => harness.set(false))
    const ids = shownIds(container)
    expect(ids).toContain(21)
    expect(ids).toContain(31)
    expect(ids).not.toContain(13)
    expect(ids).not.toContain(14)
  })
})

describe("SidebarConversationList — folder header and folder-tabs mode", () => {
  beforeEach(() => {
    const folders = [folder(1, "Folder 1"), folder(2, "Folder 2")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1), conv(21, 2)],
    })
    store.activeTabId = null
    store.tabSpec = []
    resetFolderTabsStore()
  })
  afterEach(() => resetFolderTabsStore())

  const header = (folderId: number) =>
    document.querySelector(`[data-folder-id="${folderId}"]`) as HTMLElement
  const disclosureButtons = () =>
    document.querySelectorAll('[aria-label="Expand or collapse folder"]')

  it("normal mode keeps the row button as the disclosure, with no extra button", () => {
    render(tree())
    const before = header(1).getAttribute("aria-expanded")
    expect(before === "true" || before === "false").toBe(true)
    expect(header(1)).not.toHaveAttribute("aria-current")
    expect(header(1).parentElement).not.toHaveAttribute("data-scope-selected")
    expect(disclosureButtons()).toHaveLength(0)
    act(() => {
      fireEvent.click(header(1))
    })
    expect(header(1)).toHaveAttribute(
      "aria-expanded",
      before === "true" ? "false" : "true"
    )
    expect(useFolderTabsStore.getState().scope).toBe("global")
  })

  it("folder-tabs mode: the row selects the folder, a separate chevron button toggles it", () => {
    act(() => {
      useFolderTabsStore.setState({ enabled: true, scope: 2 })
    })
    render(tree())
    expect(header(1)).not.toHaveAttribute("aria-expanded")
    expect(header(2)).toHaveAttribute("aria-current", "true")
    // The folder on screen wears the selected-row tint, not only the ARIA.
    const row = (folderId: number) => header(folderId).parentElement!
    expect(row(2)).toHaveAttribute("data-scope-selected", "true")
    expect(row(2).className).toContain("bg-sidebar-primary/8")
    expect(row(1)).not.toHaveAttribute("data-scope-selected")
    expect(row(1).className).not.toContain("bg-sidebar-primary/8")
    act(() => {
      fireEvent.click(header(1))
    })
    expect(useFolderTabsStore.getState().scope).toBe(1)
    expect(header(1)).toHaveAttribute("aria-current", "true")
    expect(row(1)).toHaveAttribute("data-scope-selected", "true")
    expect(row(2)).not.toHaveAttribute("data-scope-selected")
    // The row's own disclosure button sits right after the row button.
    const toggle = () => header(1).nextElementSibling as HTMLElement
    expect(toggle()).toHaveAttribute("aria-label", "Expand or collapse folder")
    expect(disclosureButtons()).toHaveLength(2)
    const before = toggle().getAttribute("aria-expanded")
    expect(before === "true" || before === "false").toBe(true)
    act(() => {
      fireEvent.click(toggle())
    })
    expect(toggle()).toHaveAttribute(
      "aria-expanded",
      before === "true" ? "false" : "true"
    )
    expect(useFolderTabsStore.getState().scope).toBe(1)
  })
})

describe("SidebarConversationList — sessions shown per folder", () => {
  const SHOW_ALL_KEY = "workspace:sidebar-folder-show-all"
  const FOLDER_EXPANDED_KEY = "workspace:sidebar-folder-expanded"
  const { showMoreFolderSessions, showLessFolderSessions } =
    enMessages.Folder.sidebar
  const showMore = (count: number) =>
    showMoreFolderSessions.replace("{count}", String(count))

  function limitTree(limit: number | null) {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          sortMode="created"
          folderSessionLimit={limit}
        />
      </NextIntlClientProvider>
    )
  }

  // Same created_at for every `conv`, so the sort falls to the id tie-break:
  // newest first means 8, 7, 6, …
  const visibleIds = () =>
    Array.from(document.querySelectorAll("[data-conversation-id]")).map((el) =>
      Number(el.getAttribute("data-conversation-id"))
    )
  const buttonWithText = (text: string) =>
    Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent === text
    )
  const nameButton = () =>
    document.querySelector('[data-folder-id="1"]') as HTMLElement
  const chevron = () =>
    document.querySelector('[data-folder-chevron="1"]') as HTMLElement
  const stored = (key: string) =>
    JSON.parse(localStorage.getItem(key) ?? "null") as unknown

  function seed(
    count: number,
    overrides: Record<number, Partial<DbConversationSummary>> = {}
  ) {
    const folders = [folder(1, "Repo")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: Array.from({ length: count }, (_, i) =>
        conv(i + 1, 1, overrides[i + 1] ?? {})
      ),
    })
  }

  beforeEach(() => {
    localStorage.clear()
    store.activeTabId = null
    store.tabSpec = []
    seed(8)
  })

  it("lists the three most recent sessions over a Show 5 more row", () => {
    render(limitTree(3))
    expect(visibleIds()).toEqual([8, 7, 6])
    expect(buttonWithText(showMore(5))).toBeDefined()
  })

  it("adds no row to a folder that fits", () => {
    seed(3)
    render(limitTree(3))
    expect(visibleIds()).toEqual([3, 2, 1])
    expect(document.querySelector("[data-folder-more]")).toBeNull()
  })

  it("opens up from Show N more, folds back from Show less, and persists both", () => {
    render(limitTree(3))
    act(() => {
      fireEvent.click(buttonWithText(showMore(5))!)
    })
    expect(visibleIds()).toEqual([8, 7, 6, 5, 4, 3, 2, 1])
    expect(stored(SHOW_ALL_KEY)).toEqual({ 1: true })

    act(() => {
      fireEvent.click(buttonWithText(showLessFolderSessions)!)
    })
    expect(visibleIds()).toEqual([8, 7, 6])
    expect(stored(SHOW_ALL_KEY)).toEqual({})
  })

  it("hides the whole folder from its row, and opens it on the top three", () => {
    render(limitTree(3))
    expect(nameButton().getAttribute("aria-expanded")).toBe("true")

    act(() => {
      fireEvent.click(nameButton())
    })
    // Entirely: no sessions and no "Show N more" row.
    expect(visibleIds()).toEqual([])
    expect(document.querySelector("[data-folder-more]")).toBeNull()
    expect(nameButton().getAttribute("aria-expanded")).toBe("false")
    expect(stored(FOLDER_EXPANDED_KEY)).toEqual({ 1: false })

    act(() => {
      fireEvent.click(nameButton())
    })
    expect(visibleIds()).toEqual([8, 7, 6])
    expect(buttonWithText(showMore(5))).toBeDefined()
    expect(nameButton().getAttribute("aria-expanded")).toBe("true")
    expect(stored(FOLDER_EXPANDED_KEY)).toEqual({ 1: true })
  })

  it("folds an opened-up folder back to the top three once it is hidden", () => {
    render(limitTree(3))
    act(() => {
      fireEvent.click(buttonWithText(showMore(5))!)
    })
    expect(visibleIds()).toHaveLength(8)

    // The row hides it, whether or not the list is opened up.
    act(() => {
      fireEvent.click(nameButton())
    })
    expect(visibleIds()).toEqual([])
    expect(stored(SHOW_ALL_KEY)).toEqual({})

    act(() => {
      fireEvent.click(nameButton())
    })
    expect(visibleIds()).toEqual([8, 7, 6])
    expect(buttonWithText(showMore(5))).toBeDefined()
  })

  it("toggles from the keyboard on the focused row", async () => {
    const user = userEvent.setup()
    render(limitTree(3))
    nameButton().focus()

    await user.keyboard("{Enter}")
    expect(visibleIds()).toEqual([])
    expect(nameButton().getAttribute("aria-expanded")).toBe("false")

    await user.keyboard(" ")
    expect(visibleIds()).toEqual([8, 7, 6])
    expect(nameButton().getAttribute("aria-expanded")).toBe("true")
  })

  it("gives the chevron the row's toggle, outside the tab order", () => {
    render(limitTree(3))
    // The row is the keyboard / screen-reader control; the chevron is a second
    // pointer target for the same thing, not a second tab stop.
    expect(chevron().getAttribute("tabindex")).toBe("-1")
    expect(chevron().getAttribute("aria-hidden")).toBe("true")

    act(() => {
      fireEvent.click(chevron())
    })
    expect(visibleIds()).toEqual([])
    expect(nameButton().getAttribute("aria-expanded")).toBe("false")
    expect(stored(FOLDER_EXPANDED_KEY)).toEqual({ 1: false })

    act(() => {
      fireEvent.click(chevron())
    })
    expect(visibleIds()).toEqual([8, 7, 6])
  })

  it("opens on the top three after collapse all and expand all", () => {
    const ref = createRef<SidebarConversationListHandle>()
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          sortMode="created"
          folderSessionLimit={3}
          ref={ref}
        />
      </NextIntlClientProvider>
    )
    act(() => {
      fireEvent.click(buttonWithText(showMore(5))!)
    })
    expect(visibleIds()).toHaveLength(8)

    act(() => ref.current?.collapseAll())
    act(() => ref.current?.expandAll())
    expect(visibleIds()).toEqual([8, 7, 6])
    expect(stored(SHOW_ALL_KEY)).toEqual({})
  })

  it("drops a saved opened-up list for a folder that is hidden", () => {
    // Saved before hiding folded a folder back: it must not open on all eight.
    localStorage.setItem(SHOW_ALL_KEY, JSON.stringify({ 1: true }))
    localStorage.setItem(FOLDER_EXPANDED_KEY, JSON.stringify({ 1: false }))
    render(limitTree(3))
    expect(visibleIds()).toEqual([])
    expect(stored(SHOW_ALL_KEY)).toEqual({})

    act(() => {
      fireEvent.click(nameButton())
    })
    expect(visibleIds()).toEqual([8, 7, 6])
  })

  it("keeps an opened-up folder open across a remount", () => {
    localStorage.setItem(SHOW_ALL_KEY, JSON.stringify({ 1: true }))
    render(limitTree(3))
    expect(visibleIds()).toHaveLength(8)
    expect(buttonWithText(showLessFolderSessions)).toBeDefined()
  })

  it("keeps the active tab's session and a running one inside the three", () => {
    seed(8, { 4: { turn_state: "running" } })
    store.activeTabId = "tab-2"
    store.tabSpec = [
      {
        id: "tab-2",
        conversationId: 2,
        agentType: "claude_code",
        folderId: 1,
        title: "conv-2",
        isPinned: false,
      },
    ]
    render(limitTree(3))
    expect(visibleIds()).toEqual([8, 4, 2])
    expect(buttonWithText(showMore(5))).toBeDefined()
  })

  it("keeps a session that needs you and an interrupted one inside the three", () => {
    seed(8, { 1: { turn_state: "interrupted" } })
    useConversationAttentionStore.setState({
      byConversationId: new Map<number, AttentionKind>([[3, "permission"]]),
    })
    try {
      render(limitTree(3))
      expect(visibleIds()).toEqual([8, 3, 1])
      expect(buttonWithText(showMore(5))).toBeDefined()
    } finally {
      __resetConversationAttentionForTests()
    }
  })

  it("follows a larger limit", () => {
    render(limitTree(5))
    expect(visibleIds()).toEqual([8, 7, 6, 5, 4])
    expect(buttonWithText(showMore(3))).toBeDefined()
  })

  it("lists everything under All, where the row hides the folder too", () => {
    render(limitTree(null))
    expect(visibleIds()).toHaveLength(8)
    expect(document.querySelector("[data-folder-more]")).toBeNull()
    act(() => {
      fireEvent.click(nameButton())
    })
    expect(visibleIds()).toEqual([])
  })
})

describe("SidebarConversationList — stepping through sessions with the keyboard", () => {
  const GROUP_EXPANDED_KEY = "workspace:sidebar-folder-group-expanded"

  function at(minutesAgo: number) {
    return new Date(FIXED - minutesAgo * MINUTE).toISOString()
  }

  function activate(conversationId: number, folderId: number) {
    store.activeTabId = `tab-${conversationId}`
    store.tabSpec = [
      {
        id: `tab-${conversationId}`,
        conversationId,
        agentType: "claude_code",
        folderId,
        title: `conv-${conversationId}`,
        isPinned: false,
      },
    ]
  }

  function pressDown() {
    const event = new KeyboardEvent("keydown", {
      key: "ArrowDown",
      metaKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    })
    act(() => {
      document.body.dispatchEvent(event)
    })
    return event
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: FIXED })
    stableTabFns.openTab.mockClear()
    // Earlier suites persist folder / section collapse state; start open.
    localStorage.clear()
    // Folder 1, then group 7 holding folder 5, then folder 9.
    const folders = [
      { ...folder(1, "Loose A"), sort_order: 1, group_id: null },
      { ...folder(5, "Member"), sort_order: 1, group_id: 7 },
      { ...folder(9, "Loose B"), sort_order: 3, group_id: null },
    ] as FolderDetail[]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      folderGroups: [{ id: 7, name: "Work", color: "inherit", sort_order: 2 }],
      conversations: [
        conv(11, 1, { created_at: at(1), updated_at: at(1) }),
        conv(12, 1, { created_at: at(2), updated_at: at(2) }),
        conv(51, 5, { created_at: at(3), updated_at: at(3) }),
        conv(91, 9, { created_at: at(4), updated_at: at(4) }),
      ],
    })
  })

  afterEach(() => {
    releaseSessionConnectHold()
    store.activeTabId = null
    store.tabSpec = []
    localStorage.clear()
    vi.useRealTimers()
  })

  it("opens the next session exactly as clicking its row does", () => {
    activate(11, 1)
    render(tree())

    const event = pressDown()
    expect(event.defaultPrevented).toBe(true)
    const row = document.querySelector('[data-conversation-id="12"]')
    if (!row) throw new Error("row 12 not found")
    act(() => {
      fireEvent.click(row)
    })

    expect(stableTabFns.openTab).toHaveBeenCalledTimes(2)
    const [byKey, byClick] = stableTabFns.openTab.mock.calls
    expect(byKey).toEqual([1, 12, "claude_code", false])
    expect(byKey).toEqual(byClick)
  })

  it("steps from one folder into the next group's folder", () => {
    activate(12, 1)
    render(tree())
    pressDown()
    expect(stableTabFns.openTab).toHaveBeenCalledWith(
      5,
      51,
      "claude_code",
      false
    )
  })

  it("passes over a collapsed group's sessions", () => {
    localStorage.setItem(GROUP_EXPANDED_KEY, JSON.stringify({ 7: false }))
    activate(12, 1)
    render(tree())
    pressDown()
    expect(stableTabFns.openTab).toHaveBeenCalledWith(
      9,
      91,
      "claude_code",
      false
    )
  })

  it("passes over a folder hidden from its row", () => {
    activate(12, 1)
    render(tree())
    act(() => {
      fireEvent.click(
        document.querySelector('[data-folder-id="5"]') as HTMLElement
      )
    })
    expect(document.querySelector('[data-conversation-id="51"]')).toBeNull()
    pressDown()
    expect(stableTabFns.openTab).toHaveBeenCalledWith(
      9,
      91,
      "claude_code",
      false
    )
  })

  it("opens nothing past the last session", () => {
    activate(91, 9)
    render(tree())
    expect(pressDown().defaultPrevented).toBe(true)
    expect(stableTabFns.openTab).not.toHaveBeenCalled()
  })
})

describe("SidebarConversationList — opening the folder of the session you go to", () => {
  const FOLDER_EXPANDED_KEY = "workspace:sidebar-folder-expanded"
  const GROUP_EXPANDED_KEY = "workspace:sidebar-folder-group-expanded"
  const stored = (key: string) =>
    JSON.parse(localStorage.getItem(key) ?? "null") as unknown
  const listed = (id: number) =>
    document.querySelector(`[data-conversation-id="${id}"]`) !== null

  function activate(conversationId: number, folderId: number) {
    store.activeTabId = `tab-${conversationId}`
    store.tabSpec = [
      {
        id: `tab-${conversationId}`,
        conversationId,
        agentType: "claude_code",
        folderId,
        title: `conv-${conversationId}`,
        isPinned: false,
      },
    ]
  }

  function limitTree() {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          sortMode="created"
          folderSessionLimit={3}
        />
      </NextIntlClientProvider>
    )
  }

  beforeEach(() => {
    localStorage.clear()
    // Folder 1, folder 2 (eight sessions, 21..28), and group 7 holding
    // folder 3.
    const folders = [
      { ...folder(1, "One"), sort_order: 1, group_id: null },
      { ...folder(2, "Two"), sort_order: 2, group_id: null },
      { ...folder(3, "Three"), sort_order: 1, group_id: 7 },
    ] as FolderDetail[]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      folderGroups: [{ id: 7, name: "Work", color: "inherit", sort_order: 3 }],
      conversations: [
        conv(11, 1),
        ...Array.from({ length: 8 }, (_, i) => conv(21 + i, 2)),
        conv(31, 3),
      ],
    })
  })

  afterEach(() => {
    store.activeTabId = null
    store.tabSpec = []
    localStorage.clear()
  })

  it("leaves the saved state alone for the session restored at launch", () => {
    localStorage.setItem(FOLDER_EXPANDED_KEY, JSON.stringify({ 2: false }))
    activate(21, 2)
    render(limitTree())
    expect(listed(21)).toBe(false)
    expect(stored(FOLDER_EXPANDED_KEY)).toEqual({ 2: false })
  })

  it("opens a hidden folder when you go to a session in it, on the top three", () => {
    localStorage.setItem(FOLDER_EXPANDED_KEY, JSON.stringify({ 2: false }))
    activate(11, 1)
    const { rerender } = render(limitTree())
    expect(listed(21)).toBe(false)

    // The oldest of the eight: listed among the three anyway.
    activate(21, 2)
    rerender(limitTree())
    const ids = Array.from(
      document.querySelectorAll("[data-conversation-id]")
    ).map((el) => Number(el.getAttribute("data-conversation-id")))
    expect(ids).toEqual([11, 28, 27, 21, 31])
    expect(stored(FOLDER_EXPANDED_KEY)).toEqual({ 2: true })
  })

  it("opens a collapsed group around that folder too", () => {
    localStorage.setItem(GROUP_EXPANDED_KEY, JSON.stringify({ 7: false }))
    activate(11, 1)
    const { rerender } = render(limitTree())
    expect(listed(31)).toBe(false)

    activate(31, 3)
    rerender(limitTree())
    expect(listed(31)).toBe(true)
    expect(stored(GROUP_EXPANDED_KEY)).toEqual({ 7: true })
  })

  it("keeps the folder you hid while on one of its sessions hidden", () => {
    activate(21, 2)
    const { rerender } = render(limitTree())
    act(() => {
      fireEvent.click(
        document.querySelector('[data-folder-id="2"]') as HTMLElement
      )
    })
    expect(listed(21)).toBe(false)

    // A status event on the same session re-renders the list.
    useAppWorkspaceStore.setState((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === 21 ? { ...c, title: "renamed" } : c
      ),
    }))
    rerender(limitTree())
    expect(listed(21)).toBe(false)
    expect(stored(FOLDER_EXPANDED_KEY)).toEqual({ 2: false })
  })
})

describe("SidebarConversationList — archived folders and groups", () => {
  const ARCHIVED_EXPANDED_KEY = "workspace:sidebar-archived-expanded"
  const { sectionArchived, sectionRecent } = enMessages.Folder.sidebar

  function archiveTree() {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList showCompleted showRecent sortMode="created" />
      </NextIntlClientProvider>
    )
  }

  // Section toggles are the buttons carrying `aria-expanded` whose text starts
  // with the label (the Archived one can trail live-activity chips).
  const sectionToggle = (label: string) =>
    Array.from(document.querySelectorAll("button[aria-expanded]")).find((b) =>
      b.textContent?.startsWith(label)
    ) as HTMLElement | undefined

  // Rows in render order: section headings, group headings, folder headers and
  // cards (Recent's copies tagged so they can be told apart).
  function rowShape(): string[] {
    const out: string[] = []
    let section = ""
    for (const el of Array.from(
      document.querySelectorAll(
        "button[aria-expanded], [data-folder-group-id], [data-folder-id], [data-conversation-id]"
      )
    )) {
      const group = el.getAttribute("data-folder-group-id")
      const folderId = el.getAttribute("data-folder-id")
      const convId = el.getAttribute("data-conversation-id")
      if (group) out.push(`group:${group}`)
      else if (folderId) out.push(`folder:${folderId}`)
      else if (convId) out.push(`${section}conv:${convId}`)
      else if (el.textContent?.startsWith(sectionRecent)) {
        section = "recent:"
        out.push("section:recent")
      } else if (el.textContent?.startsWith(sectionArchived)) {
        section = ""
        out.push("section:archived")
      }
    }
    return out
  }

  function seed(opts: {
    folders: FolderDetail[]
    groups?: Array<{
      id: number
      name: string
      color: string
      sort_order: number
      archived?: boolean
    }>
    conversations: DbConversationSummary[]
  }) {
    useAppWorkspaceStore.setState({
      folders: opts.folders,
      allFolders: opts.folders,
      folderGroups: opts.groups ?? [],
      conversations: opts.conversations,
    })
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: FIXED })
    localStorage.removeItem(ARCHIVED_EXPANDED_KEY)
    store.activeTabId = null
    store.tabSpec = []
    archiveApi.folder.mockClear()
    archiveApi.group.mockClear()
  })
  afterEach(() => {
    localStorage.removeItem(ARCHIVED_EXPANDED_KEY)
    __resetConversationAttentionForTests()
    vi.useRealTimers()
  })

  it("moves an archived folder into a collapsed Archived section and out of Recent", () => {
    seed({
      folders: [
        { ...folder(1, "Live"), sort_order: 1, group_id: null },
        { ...folder(2, "Old"), sort_order: 2, group_id: null, archived: true },
      ] as FolderDetail[],
      conversations: [conv(11, 1), conv(21, 2)],
    })
    render(archiveTree())

    // Closed by default: only the heading shows, at the bottom.
    const toggle = sectionToggle(sectionArchived)
    expect(toggle?.getAttribute("aria-expanded")).toBe("false")
    expect(rowShape()).not.toContain("folder:2")
    // Recent no longer lists the archived folder's session.
    expect(rowShape()).toContain("recent:conv:11")
    expect(rowShape()).not.toContain("recent:conv:21")
    expect(rowShape().slice(-1)).toEqual(["section:archived"])

    act(() => {
      fireEvent.click(toggle!)
    })
    // Opened, it lists the folder and its sessions as the Folders section did.
    const shape = rowShape()
    expect(shape.slice(shape.indexOf("section:archived"))).toEqual([
      "section:archived",
      "folder:2",
      "conv:21",
    ])
    expect(localStorage.getItem(ARCHIVED_EXPANDED_KEY)).toBe("true")
  })

  it("archives a group as a unit, its folders following it", () => {
    localStorage.setItem(ARCHIVED_EXPANDED_KEY, "true")
    seed({
      folders: [
        { ...folder(1, "Live"), sort_order: 1, group_id: null },
        { ...folder(5, "Member"), sort_order: 1, group_id: 7 },
      ] as FolderDetail[],
      groups: [
        {
          id: 7,
          name: "Old work",
          color: "inherit",
          sort_order: 2,
          archived: true,
        },
      ],
      conversations: [conv(11, 1), conv(51, 5)],
    })
    render(archiveTree())

    const shape = rowShape()
    const archivedAt = shape.indexOf("section:archived")
    // The group and its member are gone from the Folders section…
    expect(shape.slice(0, archivedAt)).not.toContain("group:7")
    expect(shape.slice(0, archivedAt)).not.toContain("folder:5")
    expect(shape.slice(0, archivedAt)).not.toContain("recent:conv:51")
    // …and sit in the Archived one, group heading over its member.
    expect(shape.slice(archivedAt)).toEqual([
      "section:archived",
      "group:7",
      "folder:5",
      "conv:51",
    ])
  })

  it("keeps a session that waits on the user in Recent, and badges the heading", () => {
    seed({
      folders: [
        { ...folder(1, "Live"), sort_order: 1, group_id: null },
        { ...folder(2, "Old"), sort_order: 2, group_id: null, archived: true },
      ] as FolderDetail[],
      conversations: [
        conv(11, 1),
        conv(21, 2),
        conv(22, 2, { turn_state: "running" }),
      ],
    })
    useConversationAttentionStore.setState({
      byConversationId: new Map<number, AttentionKind>([[21, "permission"]]),
    })
    render(archiveTree())

    // Archiving never hides a session that needs an answer…
    expect(rowShape()).toContain("recent:conv:21")
    // …while a merely running one leaves Recent with its folder.
    expect(rowShape()).not.toContain("recent:conv:22")
    // The collapsed heading still says what is going on in there.
    const toggle = sectionToggle(sectionArchived)
    expect(
      toggle?.querySelector('[data-testid="attention-count-badge"]')
    ).not.toBeNull()
    expect(
      toggle?.querySelector('[data-testid="section-running-badge"]')
        ?.textContent
    ).toContain("1")
  })

  it("badges a folded section with how many of its sessions wait on you", () => {
    const { sectionFolders } = enMessages.Folder.sidebar
    seed({
      folders: [
        { ...folder(1, "Live"), sort_order: 1, group_id: null },
      ] as FolderDetail[],
      conversations: [
        conv(11, 1, { turn_state: "running" }),
        conv(12, 1, { turn_state: "running" }),
      ],
    })
    useConversationAttentionStore.setState({
      byConversationId: new Map<number, AttentionKind>([[12, "question"]]),
    })
    render(archiveTree())
    const badge = () =>
      sectionToggle(sectionFolders)?.querySelector(
        '[data-testid="attention-count-badge"]'
      )
    // Open: the row and its folder heading say it; the section stays quiet.
    expect(badge()).toBeFalsy()
    act(() => {
      fireEvent.click(sectionToggle(sectionFolders)!)
    })
    // Folded: the heading carries it.
    expect(badge()?.textContent).toContain("1")
    expect(badge()).toHaveAttribute("title", "1 session waiting for you")
    // Answered: gone.
    act(() => {
      useConversationAttentionStore.setState({ byConversationId: new Map() })
    })
    expect(badge()).toBeFalsy()
    // Leave the section open (its state is remembered) for the next test.
    act(() => {
      fireEvent.click(sectionToggle(sectionFolders)!)
    })
  })

  it("archives a folder from its menu and unarchives it from the Archived section", async () => {
    seed({
      folders: [
        { ...folder(1, "Live"), sort_order: 1, group_id: null },
        { ...folder(2, "Soon old"), sort_order: 2, group_id: null },
      ] as FolderDetail[],
      conversations: [conv(11, 1), conv(21, 2)],
    })
    render(archiveTree())
    expect(sectionToggle(sectionArchived)).toBeUndefined()

    const header = document.querySelector('[data-folder-id="2"]')
    act(() => {
      fireEvent.contextMenu(header!)
    })
    const archiveItem = document.querySelector(
      '[data-testid="folder-menu-archive"]'
    )
    expect(archiveItem).not.toBeNull()
    await act(async () => {
      fireEvent.click(archiveItem!)
    })
    expect(archiveApi.folder).toHaveBeenCalledWith(2, true)
    // The folder moved at once (optimistically) into the Archived section.
    expect(sectionToggle(sectionArchived)).toBeDefined()
    expect(rowShape()).not.toContain("folder:2")
    expect(rowShape()).not.toContain("recent:conv:21")

    act(() => {
      fireEvent.click(sectionToggle(sectionArchived)!)
    })
    act(() => {
      fireEvent.contextMenu(document.querySelector('[data-folder-id="2"]')!)
    })
    const unarchiveItem = document.querySelector(
      '[data-testid="folder-menu-unarchive"]'
    )
    expect(unarchiveItem).not.toBeNull()
    await act(async () => {
      fireEvent.click(unarchiveItem!)
    })
    expect(archiveApi.folder).toHaveBeenLastCalledWith(2, false)
    // Back in the Folders section, in its old place, and in Recent again.
    expect(sectionToggle(sectionArchived)).toBeUndefined()
    expect(rowShape().filter((r) => r.startsWith("folder:"))).toEqual([
      "folder:1",
      "folder:2",
    ])
    expect(rowShape()).toContain("recent:conv:21")
  })

  it("archives a group from its heading's menu", async () => {
    seed({
      folders: [
        { ...folder(5, "Member"), sort_order: 1, group_id: 7 },
      ] as FolderDetail[],
      groups: [{ id: 7, name: "Work", color: "inherit", sort_order: 1 }],
      conversations: [conv(51, 5)],
    })
    render(archiveTree())
    act(() => {
      fireEvent.contextMenu(
        document.querySelector('[data-folder-group-id="7"]')!
      )
    })
    const item = document.querySelector('[data-testid="group-menu-archive"]')
    expect(item).not.toBeNull()
    await act(async () => {
      fireEvent.click(item!)
    })
    expect(archiveApi.group).toHaveBeenCalledWith(7, true)
    expect(useAppWorkspaceStore.getState().folderGroups[0].archived).toBe(true)
    // A member archived through its group offers no folder-level switch.
    act(() => {
      fireEvent.click(sectionToggle(sectionArchived)!)
    })
    act(() => {
      fireEvent.contextMenu(document.querySelector('[data-folder-id="5"]')!)
    })
    expect(
      document.querySelector('[data-testid="folder-menu-archive"]')
    ).toBeNull()
    expect(
      document.querySelector('[data-testid="folder-menu-unarchive"]')
    ).toBeNull()
  })

  it("does not offer an archived group in Move to group", () => {
    seed({
      folders: [
        { ...folder(1, "Loose"), sort_order: 1, group_id: null },
      ] as FolderDetail[],
      groups: [
        { id: 7, name: "Live group", color: "inherit", sort_order: 2 },
        {
          id: 8,
          name: "Old group",
          color: "inherit",
          sort_order: 3,
          archived: true,
        },
      ],
      conversations: [conv(11, 1)],
    })
    render(archiveTree())
    act(() => {
      fireEvent.contextMenu(document.querySelector('[data-folder-id="1"]')!)
    })
    const sub = Array.from(document.querySelectorAll('[role="menuitem"]')).find(
      (el) => el.textContent?.includes("Move to group")
    )
    expect(sub).toBeDefined()
    act(() => {
      fireEvent.pointerMove(sub!)
      fireEvent.keyDown(sub!, { key: "ArrowRight" })
    })
    expect(document.body.textContent).toContain("Live group")
    const menuText = Array.from(document.querySelectorAll('[role="menu"]'))
      .map((m) => m.textContent)
      .join("|")
    expect(menuText).not.toContain("Old group")
  })
})

describe("SidebarConversationList — a failed refresh", () => {
  // reqwest's wording for a body cut off mid-read, as the store records it.
  const RAW = "error decoding response body: request or response body error"

  beforeEach(() => {
    const folders = [folder(1, "Folder 1")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1)],
    })
  })

  it("keeps the loaded list on screen under a quiet notice", () => {
    useAppWorkspaceStore.setState({
      conversationsHydrated: true,
      conversationsError: RAW,
    })
    const { getByTestId, queryByRole } = render(tree())

    expect(document.body.textContent).toContain("conv-11")
    const notice = getByTestId("conversation-list-refresh-failed")
    expect(notice).toHaveTextContent("Couldn't refresh — retrying…")
    // The technical reason is a tooltip, not the message.
    expect(notice).toHaveAttribute("title", RAW)
    expect(document.body.textContent).not.toContain("error decoding")
    expect(queryByRole("button", { name: "Retry" })).toBeNull()
  })

  it("drops the notice once a refresh succeeds", () => {
    useAppWorkspaceStore.setState({
      conversationsHydrated: true,
      conversationsError: RAW,
    })
    const { queryByTestId } = render(tree())

    act(() => {
      useAppWorkspaceStore.setState({ conversationsError: null })
    })

    expect(queryByTestId("conversation-list-refresh-failed")).toBeNull()
    expect(document.body.textContent).toContain("conv-11")
  })

  it("shows a plain error with Retry when nothing ever loaded", () => {
    const refreshConversations = vi.fn(async () => {})
    useAppWorkspaceStore.setState({
      conversations: [],
      conversationsHydrated: false,
      conversationsError: RAW,
      refreshConversations,
    })
    const { getByRole, getByText, queryByTestId } = render(tree())

    expect(getByText("Couldn't load conversations")).toHaveAttribute(
      "title",
      RAW
    )
    expect(document.body.textContent).not.toContain("error decoding")
    expect(queryByTestId("conversation-list-refresh-failed")).toBeNull()

    fireEvent.click(getByRole("button", { name: "Retry" }))
    expect(refreshConversations).toHaveBeenCalledTimes(1)
  })

  it("disables Retry while a refresh is under way", () => {
    useAppWorkspaceStore.setState({
      conversations: [],
      conversationsHydrated: false,
      conversationsError: RAW,
      conversationsLoading: true,
    })
    const { getByRole } = render(tree())

    expect(getByRole("button", { name: "Retry" })).toBeDisabled()
  })
})

describe("SidebarConversationList — Recent time grouping", () => {
  const groups = () =>
    Array.from(document.querySelectorAll("[data-recent-time-group]")).map(
      (el) => el.getAttribute("data-recent-time-group")
    )
  const recent = () => (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <SidebarConversationList showCompleted showRecent />
    </NextIntlClientProvider>
  )

  beforeEach(() => {
    localStorage.clear()
    const folders = [folder(1, "Folder 1")]
    useAppWorkspaceStore.setState({ folders, allFolders: folders })
  })

  afterEach(() => {
    vi.useRealTimers()
    localStorage.clear()
  })

  it("groups by time by default and the header toggle flattens it", () => {
    const now = new Date(2026, 10, 21, 12).getTime()
    vi.useFakeTimers({ now })
    useAppWorkspaceStore.setState({
      conversations: [
        conv(101, 1, {
          status: "in_progress",
          updated_at: new Date(now - MINUTE).toISOString(),
        }),
        conv(102, 1, {
          status: "completed",
          updated_at: new Date(2026, 10, 20, 12).toISOString(),
        }),
      ],
    })
    render(recent())
    expect(groups()).toEqual(["priorities", "yesterday"])

    fireEvent.click(
      document.querySelector(
        `[aria-label="${enMessages.Folder.sidebar.recentGroupingModeFlat}"]`
      )!
    )
    expect(groups()).toEqual([])
    expect(localStorage.getItem(RECENT_GROUPING_MODE_KEY)).toBe("flat")
    expect(document.querySelector('[data-conversation-id="101"]')).toBeTruthy()
    expect(document.querySelector('[data-conversation-id="102"]')).toBeTruthy()
  })

  it("restores a saved flat mode", () => {
    localStorage.setItem(RECENT_GROUPING_MODE_KEY, "flat")
    useAppWorkspaceStore.setState({ conversations: [conv(101, 1)] })
    render(recent())
    expect(groups()).toEqual([])
  })

  it("moves Today to Yesterday at local midnight with no data change", () => {
    vi.useFakeTimers({ now: new Date(2026, 10, 21, 23, 59, 30).getTime() })
    useAppWorkspaceStore.setState({
      conversations: [
        conv(101, 1, {
          status: "completed",
          updated_at: new Date(2026, 10, 21, 23).toISOString(),
        }),
      ],
    })
    render(recent())
    expect(groups()).toEqual(["today"])
    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(groups()).toEqual(["yesterday"])
  })
})

describe("SidebarConversationList — archived sessions", () => {
  const { archivedSessions, noChats } = enMessages.Folder.sidebar
  const { unarchive } = enMessages.Folder.conversationCard
  const ARCHIVED_AT = new Date(FIXED - MINUTE).toISOString()
  const label = (count: number) =>
    archivedSessions.replace("{count}", String(count))

  function archiveTree() {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList showCompleted showRecent sortMode="created" />
      </NextIntlClientProvider>
    )
  }

  function seed(
    folders: FolderDetail[],
    conversations: DbConversationSummary[]
  ) {
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      folderGroups: [],
      conversations,
    })
  }

  const archivedRow = (scope: string) =>
    document.querySelector<HTMLElement>(`[data-archived-sessions="${scope}"]`)
  const cardIds = () =>
    Array.from(document.querySelectorAll("[data-conversation-id]")).map((el) =>
      Number(el.getAttribute("data-conversation-id"))
    )

  beforeEach(() => {
    vi.useFakeTimers({ now: FIXED })
    store.activeTabId = null
    store.tabSpec = []
    archiveApi.session.mockClear()
  })
  afterEach(() => {
    __resetConversationAttentionForTests()
    vi.useRealTimers()
  })

  it("lists a folder's archived sessions under a collapsed Archived row", () => {
    seed(
      [folder(1, "alpha")],
      [conv(1, 1), conv(2, 1, { archived_at: ARCHIVED_AT })]
    )
    render(archiveTree())

    // Out of the folder's list and out of Recent: neither lists it.
    expect(cardIds()).not.toContain(2)
    const row = archivedRow("folder:1")
    expect(row?.textContent).toContain(label(1))
    expect(row?.getAttribute("aria-expanded")).toBe("false")
    // Recent has its own Archived row for it.
    expect(archivedRow("recent")?.textContent).toContain(label(1))

    fireEvent.click(row!)
    expect(archivedRow("folder:1")?.getAttribute("aria-expanded")).toBe("true")
    expect(cardIds().filter((id) => id === 2)).toHaveLength(1)

    // Each listed session brings itself back.
    fireEvent.click(screen.getByLabelText(unarchive))
    expect(archiveApi.session).toHaveBeenCalledWith(2, false)
  })

  it("keeps an archived session waiting on the user in Recent", () => {
    seed(
      [folder(1, "alpha")],
      [
        conv(1, 1),
        conv(4, 1, { archived_at: ARCHIVED_AT }),
        conv(5, 1, { archived_at: ARCHIVED_AT }),
      ]
    )
    useConversationAttentionStore.setState({
      byConversationId: new Map<number, AttentionKind>([[4, "permission"]]),
    })
    render(archiveTree())
    // Recent keeps the one that needs an answer; the quiet one stays away.
    expect(cardIds()).toContain(4)
    expect(cardIds()).not.toContain(5)
    expect(archivedRow("folder:1")?.textContent).toContain(label(2))
  })

  it("says on the collapsed Archived row how many of its sessions wait on the user", () => {
    seed(
      [folder(1, "alpha")],
      [conv(1, 1), conv(4, 1, { archived_at: ARCHIVED_AT })]
    )
    useConversationAttentionStore.setState({
      byConversationId: new Map<number, AttentionKind>([[4, "question"]]),
    })
    render(archiveTree())
    const chip = () =>
      archivedRow("folder:1")?.querySelector(
        '[data-testid="attention-count-badge"]'
      )
    expect(chip()?.textContent).toContain("1")
    // Open, the session under it shows its own state instead.
    fireEvent.click(archivedRow("folder:1")!)
    expect(chip()).toBeNull()
  })

  it("ends the Chat section in an Archived row for archived chats", () => {
    seed(
      [folder(1, "alpha")],
      [conv(1, 1), conv(6, 99, { kind: "chat", archived_at: ARCHIVED_AT })]
    )
    render(archiveTree())
    expect(archivedRow("chats")?.textContent).toContain(label(1))
    // Not "No chats yet" above an archived chat.
    expect(screen.queryByText(noChats)).toBeNull()
    expect(cardIds()).not.toContain(6)
  })
})

describe("SidebarConversationList — selecting several sessions", () => {
  beforeEach(() => {
    localStorage.clear()
    stableTabFns.openTab.mockClear()
    const folders = [folder(1, "F1"), folder(2, "F2")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(11, 1),
        conv(12, 1),
        conv(13, 1),
        conv(21, 2),
        conv(22, 2),
      ],
    })
    store.activeTabId = null
    store.tabSpec = []
  })

  /** The sessions' rows in their folders (Recent lists them again), as the
   *  list orders them. */
  const listed = () =>
    Array.from(
      document.querySelectorAll('[data-session-row^="conv-"]'),
      (row) => Number(row.getAttribute("data-session-row")!.split("-").pop())
    )
  const body = (id: number, copy = "") =>
    document.querySelector<HTMLElement>(
      `[data-session-row="${copy}conv-claude_code-${id}"] [data-conversation-id]`
    )!
  // A mouse click counts its presses; a click by the keyboard says 0.
  const click = (id: number, props: object = {}, copy = "") =>
    fireEvent.click(body(id, copy), { detail: 1, ...props })
  const selected = () =>
    useSidebarSelectionStore.getState().sessions.map((s) => s.id)
  const openedIds = () =>
    (stableTabFns.openTab.mock.calls as unknown[][]).map((call) => call[1])

  it("selects with ⌘ and ⇧ and opens with a plain click", () => {
    render(tree())
    const order = listed()
    expect(order).toHaveLength(5)
    click(order[0], { metaKey: true })
    click(order[3], { ctrlKey: true })
    expect(selected()).toEqual([order[0], order[3]])
    click(order[1], { shiftKey: true })
    expect(selected()).toEqual(order.slice(1, 4))
    click(order[4], { shiftKey: true, metaKey: true })
    expect(selected()).toEqual(order.slice(1, 5))
    expect(openedIds()).toEqual([])

    click(order[2])
    expect(openedIds()).toEqual([order[2]])
    expect(selected()).toEqual([])
    click(order[0], { shiftKey: true })
    expect(selected()).toEqual(order.slice(0, 3))
  })

  it("leaves Ctrl-click on a Mac alone: that is the right button", () => {
    setShortcutPlatformForTests(true)
    try {
      render(tree())
      click(11, { ctrlKey: true })
      expect(selected()).toEqual([])
      click(11, { metaKey: true })
      expect(selected()).toEqual([11])
    } finally {
      setShortcutPlatformForTests(null)
    }
  })

  it("starts at the open session when nothing was clicked yet", () => {
    store.activeTabId = "tab-12"
    store.tabSpec = [
      {
        id: "tab-12",
        conversationId: 12,
        agentType: "claude_code",
        folderId: 1,
        title: "conv-12",
        isPinned: false,
      },
    ]
    render(tree())
    const order = listed()
    click(order[4], { shiftKey: true })
    expect(selected()).toEqual(order.slice(order.indexOf(12)))
  })

  it("renders only the rows whose mark changes", () => {
    render(tree())
    const [first, second] = listed()
    click(first, { metaKey: true })
    probes.card = 0
    probes.folder = 0
    probes.virtualizer = 0
    click(second, { metaKey: true })
    expect(probes.card).toBe(1)
    expect(probes.folder).toBe(0)
    expect(probes.virtualizer).toBe(0)
  })

  it("marks a session listed twice on both rows and counts it once", () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList showCompleted showRecent sortMode="created" />
      </NextIntlClientProvider>
    )
    click(12, { metaKey: true }, "recent-")
    expect(selected()).toEqual([12])
    for (const copy of ["", "recent-"]) {
      expect(
        body(12, copy).closest("[data-conv-key]")?.getAttribute("aria-selected")
      ).toBe("true")
    }
    click(12, { metaKey: true })
    expect(selected()).toEqual([])
  })

  it("selects on the row's quick actions too, without using them", () => {
    render(tree())
    const pin = body(11)
      .closest("[data-conv-key]")!
      .querySelector('[aria-label="Pin"]')!
    fireEvent.click(pin, { detail: 1, shiftKey: true })
    expect(selected()).toEqual([11])
    const press = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
      shiftKey: true,
    })
    act(() => void body(12).dispatchEvent(press))
    // No text selection stretched to here.
    expect(press.defaultPrevented).toBe(true)
  })

  it("lets go of sessions that leave the list", () => {
    render(tree())
    const order = listed()
    click(order[0], { metaKey: true })
    click(order[4], { shiftKey: true })
    expect(selected()).toEqual(order)
    act(() =>
      useAppWorkspaceStore.setState((s) => ({
        conversations: s.conversations.filter((c) => c.id !== 12),
      }))
    )
    expect(selected()).toEqual(order.filter((id) => id !== 12))
  })

  it("lets go of all of them on Escape and on a click on empty space", async () => {
    const { container } = render(tree())
    const pick = () => {
      click(11, { metaKey: true })
      click(21, { metaKey: true })
      expect(selected()).toHaveLength(2)
    }
    pick()
    fireEvent.keyDown(document.body, { key: "Escape" })
    await vi.waitFor(() => expect(selected()).toEqual([]))

    // One that something else acted on is not the sidebar's.
    pick()
    const swallow = (event: Event) => event.preventDefault()
    window.addEventListener("keydown", swallow)
    fireEvent.keyDown(document.body, { key: "Escape" })
    await new Promise((done) => setTimeout(done, 5))
    window.removeEventListener("keydown", swallow)
    expect(selected()).toHaveLength(2)

    const list = body(11).closest("[data-session-row]")!.parentElement!
    expect(container.contains(list)).toBe(true)
    fireEvent.click(list, { detail: 1 })
    expect(selected()).toEqual([])
  })

  it("opens a new tab with the middle button and leaves the rest alone", () => {
    render(tree())
    click(11, { metaKey: true })
    fireEvent(
      body(13),
      new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 })
    )
    expect(openedIds()).toEqual([13])
    // Kept, not a preview.
    expect((stableTabFns.openTab.mock.calls as unknown[][])[0][3]).toBe(true)
    expect(selected()).toEqual([11])
  })

  it("opens with Enter on a focused row, whatever is held", () => {
    render(tree())
    click(11, { metaKey: true })
    click(13, { metaKey: true, detail: 0 })
    expect(openedIds()).toEqual([13])
    expect(selected()).toEqual([])
  })

  it("lets go of the selection when the sidebar closes", () => {
    const { unmount } = render(tree())
    click(11, { metaKey: true })
    unmount()
    expect(selected()).toEqual([])
  })
})
