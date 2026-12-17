import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const source = readFileSync(
  resolve(
    process.cwd(),
    "src/components/conversations/conversation-detail-panel.tsx"
  ),
  "utf8"
)
const welcomeHeroSource = readFileSync(
  resolve(process.cwd(), "src/components/chat/welcome-hero.tsx"),
  "utf8"
)
const chatInputSource = readFileSync(
  resolve(process.cwd(), "src/components/chat/chat-input.tsx"),
  "utf8"
)
const messageInputSource = readFileSync(
  resolve(process.cwd(), "src/components/chat/message-input.tsx"),
  "utf8"
)
const conversationShellSource = readFileSync(
  resolve(process.cwd(), "src/components/chat/conversation-shell.tsx"),
  "utf8"
)
const globalsCssSource = readFileSync(
  resolve(process.cwd(), "src/app/globals.css"),
  "utf8"
)
const workspaceLayoutSource = readFileSync(
  resolve(process.cwd(), "src/app/workspace/layout.tsx"),
  "utf8"
)
const tabBarSource = readFileSync(
  resolve(process.cwd(), "src/components/tabs/tab-bar.tsx"),
  "utf8"
)
const messageListViewSource = readFileSync(
  resolve(process.cwd(), "src/components/message/message-list-view.tsx"),
  "utf8"
)

describe("ConversationDetailPanel new conversation layout", () => {
  it("keeps the new-conversation input in the welcome panel with the original scroll layout", () => {
    expect(source).toMatch(
      /hideInput=\{\s*isWelcomeMode \|\|\s+Boolean\(acpLoadError\) \|\|\s+sessionBusyShown \|\|\s+historyUnavailable != null\s*\}/
    )

    const welcomeBranchStart = source.indexOf("{isWelcomeMode ? (")
    const nextBranchStart = source.indexOf(
      ") : showDraftHeader ?",
      welcomeBranchStart
    )

    expect(welcomeBranchStart).toBeGreaterThan(-1)
    expect(nextBranchStart).toBeGreaterThan(welcomeBranchStart)

    const welcomeBranch = source.slice(welcomeBranchStart, nextBranchStart)
    expect(welcomeBranch).toContain("<ChatInput")
    // The welcome page scrolls with the app's shared overlay scrollbar (the
    // sidebar's os-theme-codeg bar), not the platform's native one. `min-h-full`
    // on the inner column preserves the spacer layout the old
    // `overflow-y-auto` flex column had.
    expect(welcomeBranch).toContain("<ScrollArea")
    expect(welcomeBranch).toContain('className="flex min-h-full flex-col"')
    expect(welcomeBranch).not.toContain("overflow-y-auto")
    expect(welcomeBranch).not.toContain("WelcomeBackdrop")
    // The welcome input is flushed: the welcome column already supplies px-4, so
    // the input must not double-pad (would make it narrower than the cards).
    expect(welcomeBranch).toContain("flush")
    // The welcome composer is taller (min-h-30) than the compact default kept by
    // active/historical conversations.
    expect(welcomeBranch).toContain("tall")
  })

  // A sidebar/aux slide resizes this column every frame. Each group's tab
  // stack (shown tab + the hidden ones inside it) is held centred, and every
  // other hidden keep-alive subtree is held as it is, so no transcript re-lays
  // out per frame (see panel-slide.ts). A tiled row scrolls and is left alone.
  it("holds the tab stacks and the hidden keep-alive subtrees through a panel slide", () => {
    expect(source).toContain(
      'data-slide-freeze={canTileG ? undefined : "center"}'
    )
    // Not per tab: restyling a hidden tab re-lays it out in WebKit.
    expect(source).not.toContain('visible ? "center" : "hold"')
    // The other hidden subtrees: the conversation surface under a workbench
    // route, the conversation column under maximized files, the file column
    // under the conversation overlay (conversation mode, or a maximized
    // conversation).
    expect(workspaceLayoutSource).toContain(
      'data-slide-freeze={hidden ? "hold" : undefined}'
    )
    expect(workspaceLayoutSource).toContain(
      'data-slide-freeze={filesMaximized ? "hold" : undefined}'
    )
    expect(workspaceLayoutSource).toContain(
      'data-slide-freeze={conversationFillsArea ? "hold" : undefined}'
    )
    expect(globalsCssSource).toContain(
      '.conversation-tab-hidden[data-slide-frozen="hold"]'
    )
  })

  it("snaps the hidden keep-alive tab so `transition-all` descendants don't ghost", () => {
    // Inactive tabs stay mounted and hide with `visibility: hidden` (`invisible`).
    // In Tailwind v4 `transition-all` transitions `visibility` too, so welcome
    // controls (agent pills, quick-action tabs, composer buttons) would linger
    // 150–300ms as ghosts over the newly-active conversation. The wrapper must
    // carry `conversation-tab-hidden` next to `invisible`, and globals.css must
    // drop transitions for that subtree so visibility snaps. Both halves are
    // required — assert they stay coupled.
    expect(source).toContain(
      '"conversation-tab-hidden absolute inset-0 invisible pointer-events-none"'
    )
    expect(globalsCssSource).toContain(".conversation-tab-hidden *")
    const rule = globalsCssSource.slice(
      globalsCssSource.indexOf(".conversation-tab-hidden,"),
      globalsCssSource.indexOf(".conversation-tab-hidden,") + 200
    )
    expect(rule).toContain("transition-property: none !important")
  })

  // Regression: with a workspace background image on, every covering surface is
  // TRANSPARENT rather than opaque, so a hidden-but-mounted subtree that still
  // paints is visible straight through it. `visibility` inherits, but a
  // descendant can opt back in — Monaco's DiffEditorWidget writes an inline
  // `visibility: visible` on its two panes — so an open git-diff file tab showed
  // through the full-page routes (task board / automations / token usage) and
  // through the conversation overlay in conversation-only mode, while a plain
  // file tab (no inline visibility) hid correctly.
  it("re-hides Monaco's diff panes inside a hidden keep-alive subtree", () => {
    const selector = ".conversation-tab-hidden .monaco-diff-editor > .editor"
    expect(globalsCssSource).toContain(selector)
    const rule = globalsCssSource.slice(
      globalsCssSource.indexOf(selector),
      globalsCssSource.indexOf(selector) + 120
    )
    // Only `!important` outranks Monaco's inline declaration.
    expect(rule).toContain("visibility: hidden !important")
  })

  it("marks every hidden keep-alive subtree with the hardening class", () => {
    // Under a full-page workbench route (desktop + mobile shells) — both go
    // through `KeptMountedSurface`, which is where the class now lives.
    expect(workspaceLayoutSource).toContain(
      'hidden && "conversation-tab-hidden invisible"'
    )
    expect(
      workspaceLayoutSource.match(
        /<KeptMountedSurface hidden=\{!isConversations\}>/g
      )
    ).toHaveLength(2)
    // The FILE column under the conversation overlay — this is the one that
    // hosts git-diff tabs — in conversation mode and under a maximized
    // conversation alike, which take the same overlay over the whole area.
    expect(workspaceLayoutSource).toContain(
      'const conversationFillsArea = mode === "conversation" || conversationMaximized'
    )
    expect(workspaceLayoutSource).toContain(
      'conversationFillsArea && "conversation-tab-hidden invisible"'
    )
    expect(workspaceLayoutSource).toMatch(
      /conversationFillsArea &&\s*"absolute inset-0 z-30 bg-background ws-transparent-bg"/
    )
    expect(workspaceLayoutSource).toContain(
      "inert={conversationFillsArea || undefined}"
    )
    // The conversation column under the files-maximized overlay.
    expect(workspaceLayoutSource).toContain(
      'filesMaximized && "conversation-tab-hidden invisible"'
    )
  })

  // The expressions above prove nothing on their own if they sit in the wrong
  // column: pin each to its subtree. Each column's section is wrapped in its
  // own provider, so a provider's open..close span is that column.
  it("puts the overlay on the conversation column and the hiding on the file column", () => {
    const span = (open: string) => {
      const start = workspaceLayoutSource.indexOf(open)
      expect(start).toBeGreaterThan(-1)
      return workspaceLayoutSource.slice(
        start,
        workspaceLayoutSource.indexOf("</OverlayHostHiddenProvider>", start)
      )
    }
    const conversationColumn = span(
      "<OverlayHostHiddenProvider hidden={filesMaximized}>"
    )
    expect(conversationColumn).toContain('data-workspace-pane="conversation"')
    expect(conversationColumn).not.toContain('data-workspace-pane="files"')
    expect(conversationColumn).toMatch(
      /conversationFillsArea &&\s*"absolute inset-0 z-30 bg-background ws-transparent-bg"/
    )
    expect(conversationColumn).toContain("<TabBar maximizeControl />")

    const fileColumn = span(
      "<OverlayHostHiddenProvider hidden={conversationFillsArea}>"
    )
    expect(fileColumn).toContain('data-workspace-pane="files"')
    expect(fileColumn).toContain("<FileWorkspaceTabBar />")
    expect(fileColumn).not.toContain('data-workspace-pane="conversation"')
    expect(fileColumn).toContain(
      'conversationFillsArea && "conversation-tab-hidden invisible"'
    )
    expect(fileColumn).toContain("aria-hidden={conversationFillsArea}")
    expect(fileColumn).toContain("inert={conversationFillsArea || undefined}")
  })

  /**
   * The class above only reaches what stays in the host's DOM subtree. A drawer
   * portals to the body, so every hidden subtree that can host a CONVERSATION
   * (and therefore a "查看会话" viewer) has to publish the flag too, or the
   * viewer paints over whatever covered it. Three such subtrees exist. The file
   * column hosts no conversation, but it publishes the flag as well while the
   * conversation overlay covers it: its built-in browser pages are native views
   * no CSS reaches, and this is what tells their hosts to take them down.
   */
  it("publishes the hidden flag from every conversation-hosting subtree", () => {
    // File column under the conversation overlay.
    expect(workspaceLayoutSource).toContain(
      "<OverlayHostHiddenProvider hidden={conversationFillsArea}>"
    )
    // Full-page workbench route, both shells.
    expect(workspaceLayoutSource).toContain(
      "<OverlayHostHiddenProvider hidden={hidden}>"
    )
    // Conversation column under the files-maximized overlay.
    expect(workspaceLayoutSource).toContain(
      "<OverlayHostHiddenProvider hidden={filesMaximized}>"
    )
    // A backgrounded conversation tab behind the selected one.
    expect(source).toContain("<OverlayHostHiddenProvider hidden={!visible}>")
  })

  it("does not render a decorative welcome backdrop", () => {
    expect(welcomeHeroSource).not.toContain("export function WelcomeBackdrop")
    expect(welcomeHeroSource).not.toContain("bg-gradient-to-r")
  })

  it("uses the shared attached folder branch picker treatment for all chat inputs", () => {
    expect(source).not.toContain("attachFolderBranchPickerToInput")
    expect(conversationShellSource).not.toContain(
      "attachFolderBranchPickerToInput"
    )
    expect(messageInputSource).not.toContain("attachFolderBranchPickerToInput")
    expect(messageInputSource).toContain(
      "const folderBranchPickerAttached = hasFolderBranchPicker"
    )
    expect(messageInputSource).not.toContain("rounded-b-none")

    const pickerStart = messageInputSource.indexOf(
      "{hasFolderBranchPicker && ("
    )
    // The picker row is the last thing inside the composer wrapper; the
    // server-file dialog that follows it sits outside, so it anchors the slice.
    const pickerEnd = messageInputSource.indexOf(
      "{!attach.showNativePaperclip && (",
      pickerStart
    )
    expect(pickerStart).toBeGreaterThan(-1)
    expect(pickerEnd).toBeGreaterThan(pickerStart)

    const pickerWrapper = messageInputSource.slice(pickerStart, pickerEnd)
    expect(messageInputSource).toContain(
      '"overflow-hidden rounded-xl transition-colors"'
    )
    expect(messageInputSource).not.toContain("bg-muted/60")
    // The rounded border lives in the always-on base (so the active-session flow
    // gradient can overlay a real 1px border without a layout shift); the
    // attached folder-branch-picker treatment still adds a solid surface
    // (`bg-background`, which goes transparent to reveal a workspace-bg image via
    // `ws-transparent-bg` instead of frosting) + the inset focus ring on top.
    // The resting border is `border-foreground/20` (a touch darker than the
    // near-invisible default `border-input`, and legible over a background image).
    expect(messageInputSource).toContain(
      "rounded-xl border border-foreground/20 bg-transparent transition-colors"
    )
    expect(messageInputSource).toContain(
      '"bg-background ws-transparent-bg focus-within:border-ring focus-within:ring-[3px] focus-within:ring-inset focus-within:ring-ring/50"'
    )
    expect(pickerWrapper).not.toContain("border-t border-input")
    expect(pickerWrapper).not.toContain("bg-muted/30")
    expect(pickerWrapper).toContain("pt-1")
    expect(pickerWrapper).not.toContain("py-1")
    expect(pickerWrapper).toContain("rounded-b-xl")
    // The row only renders while attached below the composer, so the detached
    // `mt-1.5` else-branch is gone; it always takes the rounded-bottom box.
    expect(pickerWrapper).not.toContain("mt-1.5")
    // `px-2` keeps the left gutter aligned with the composer above while also
    // padding the trailing edge where the status indicators sit.
    expect(pickerWrapper).toContain("px-2")
    expect(pickerWrapper).not.toContain("pl-[")
    expect(pickerWrapper).not.toContain("pl-1.5")
    expect(pickerWrapper).not.toMatch(/\bborder-b\b/)
    expect(pickerWrapper).not.toMatch(/\bborder-x\b/)
    // The context-usage circle + agent connection status moved here from the
    // bottom status bar: they right-align at the trailing edge (justify-between)
    // while the folder/branch pickers stay on the left.
    expect(pickerWrapper).toContain("justify-between")
    expect(pickerWrapper).toContain("<ComposerContextUsage")
    expect(pickerWrapper).toContain("<ComposerConnectionStatus")
  })

  it("keeps ordinary chat input constrained to the message column width", () => {
    expect(conversationShellSource).toContain(
      'className="mx-auto w-full chat-content-w"'
    )
    // Ordinary (active/historical) chat input keeps its own px-4 gutter to align
    // with the sibling cards in conversation-shell AND a tight bottom gap (pb-1)
    // matching the attached folder/branch row's `pt-1` top gap; only the welcome
    // input drops the gutter via `flush` (the welcome column already provides
    // px-4) and uses the same pb-1.
    expect(chatInputSource).toContain(
      'cn("pt-0", flush ? "pb-1" : "px-4 pb-1")'
    )
    // The composer's ceiling is still the caller's, but its FLOOR travels
    // through `tall` rather than a `min-h-*` smuggled in via `className`: the
    // box's floor and the editable area's are two halves of one number, and
    // only MessageInput knows the action row between them (composer-sizing.ts,
    // #746). A `min-h-*` set from out here would re-open that split.
    expect(chatInputSource).toContain("tall={tall}")
    expect(chatInputSource).toContain('className="max-h-60"')
    expect(chatInputSource).not.toMatch(/className=.*min-h-/)
    expect(chatInputSource).not.toContain("containerClassName")
    expect(source).not.toContain("containerClassName")
    expect(conversationShellSource).not.toContain("containerClassName")
    expect(source).toContain("mx-auto flex w-full chat-content-w")
  })
})

describe("ConversationDetailPanel split-group render model", () => {
  // The split feature's one structural invariant: group shells are FLAT
  // SIBLINGS keyed by their stable group id, positioned purely by computed
  // percentage rects. Nesting shells per layout-tree depth would reparent (and
  // remount) every live conversation view on split/unsplit/orientation
  // changes.
  it("renders group shells as flat keyed siblings from computed rects", () => {
    expect(source).toContain(
      "{orderedGroupIds.map((groupId) => renderGroupShell(groupId))}"
    )
    expect(source).toContain("const renderGroupShell = (groupId: string)")
    // A component defined inside render would change type identity every
    // render and remount its subtree — keep these plain function calls.
    expect(source).not.toContain("<RenderGroupShell")
    expect(source).not.toContain("<RenderTabWrapper")
    expect(source).toContain("key={groupId}")
    expect(source).toContain("computeRects(visibleLayout)")
  })

  // While tabs follow the folder, each folder has its own layout. A hidden
  // tab must stay in its own view's shell, and the shells must keep one fixed
  // order whatever folder is on screen: a switch that reparented a tab would
  // remount it, and one that reordered the shells would move their nodes and
  // reset every transcript inside.
  it("keeps hidden tabs in their own view's shells, in a fixed order", () => {
    expect(source).toContain(": shellGroupOfTab(state, tab.id)")
    expect(source).toContain("[...tabsByGroup.keys()].sort()")
  })

  // A selected folder with nothing open is not a blank column: the panel says
  // so and offers a first conversation, whether or not other folders have
  // tabs, and the workspace keeps the strip (and its "+") up for it.
  it("shows the empty-folder state instead of a blank column", () => {
    expect(source).toContain(
      "return tabsFollowFolder ? <FolderTabsEmptyState /> : null"
    )
    expect(source).toContain(
      "{tabsFollowFolder && visibleTabs.length === 0 && ("
    )
    expect(workspaceLayoutSource).toContain(
      "const showConvStrip = hasConvTabs || tabsFollowFolder"
    )
    expect(workspaceLayoutSource).toContain("{showConvStrip ? (")
  })

  // TileScrollContainer ignores mutations strictly inside a marked tile — that
  // is what keeps a tiled group's streaming off its forced-layout path — which
  // is only sound while the tile clips its content at a content-independent
  // width. Pin the marker and that box together on the tile wrapper.
  it("marks each tile wrapper for the tile scroller and keeps it clipping", () => {
    const start = source.indexOf("const renderTabWrapper = (")
    const end = source.indexOf("const renderGroupShell = (", start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const wrapper = source.slice(start, end)
    expect(wrapper).toContain('data-tile-scroll-item=""')
    expect(wrapper).toContain(
      '"relative h-full min-w-[24rem] flex-1 overflow-hidden"'
    )
    expect(source).toMatch(
      /<TileScrollContainer canTile=\{canTileG\}>[\s\S]*?renderTabWrapper\(tab, visualIndex, groupId, canTileG\)[\s\S]*?<\/TileScrollContainer>/
    )
  })

  it("marks the active session whenever several are visible (split, tiled, or a split tab)", () => {
    expect(source).toContain(
      "const severalShown = isSplit || canTileG || paneSlot != null"
    )
    expect(source).toContain("showActiveFlow={severalShown && active}")
  })

  // A split tab's two panes are the same keep-alive tab wrappers as ever,
  // only boxed side by side: the pane's title bar is a conditional slot ahead
  // of the view (a hole when absent), so splitting or unsplitting a tab never
  // remounts either session's view.
  it("shows a split tab's panes in their own wrappers, view slots untouched", () => {
    const start = source.indexOf("const renderTabWrapper = (")
    const end = source.indexOf("const renderGroupShell = (groupId")
    const wrapper = source.slice(start, end)
    const headerIdx = wrapper.indexOf("{paneSlot && split && (")
    const viewIdx = wrapper.indexOf(
      "<OverlayHostHiddenProvider hidden={!visible}>"
    )
    expect(headerIdx).toBeGreaterThan(-1)
    expect(viewIdx).toBeGreaterThan(headerIdx)
    expect(wrapper.slice(headerIdx, viewIdx)).toContain("<SplitPaneHeader")
    expect(wrapper.slice(headerIdx, viewIdx)).not.toContain("<>")
    // Its divider sits in the box the panes are laid out in.
    expect(source).toMatch(
      /renderTabWrapper\(tab, visualIndex, groupId, canTileG\)\s*\)\}[\s\S]{0,400}<SplitTabDivider/
    )
  })

  it("gives each split group its own strip and divider overlays only while split", () => {
    // The column's single maximize/restore button rides on the top-right
    // group's strip — the one in the unsplit strip's place.
    expect(source).toContain(
      "<TabBar groupId={groupId} maximizeControl={touchesRight} />"
    )
    expect(workspaceLayoutSource).toContain("<TabBar maximizeControl />")
    const handlesIdx = source.indexOf("groupHandles.map((handle) => (")
    expect(handlesIdx).toBeGreaterThan(-1)
    expect(source.slice(handlesIdx - 80, handlesIdx)).toContain("{isSplit &&")
  })

  // Each split group keeps the unsplit layout's "tabs + conversation title
  // bar" pairing: its own header (driven by the GROUP's selected tab) sits
  // under its strip, and the global single header steps aside while split.
  it("pairs every split group with its own title bar and gates the global one", () => {
    const shellStart = source.indexOf("const renderGroupShell = (groupId")
    const shellBody = source.slice(shellStart, shellStart + 6000)
    // A split tab shown in the group gives each pane its own title bar
    // instead (see `SplitPaneHeader`).
    expect(shellBody).toContain("{isSplit && selTab && !split && (")
    expect(shellBody).toContain("<ConversationDetailHeader")
    expect(shellBody).toContain("tabId={selTab.id}")
    expect(source).toContain("{!isSplit && activeTab && !activeInSplit && (")
  })

  // While split the workspace layout drops its title-bar strip row ENTIRELY —
  // no blank drag row above the shells. The window-drag surface moves into the
  // group strips instead: every strip's tail spacer is a drag region, and the
  // TOP-edge strips re-create the corner reserves (traffic lights / caption
  // buttons / chrome clusters) the unsplit row normally provides.
  it("replaces the unsplit title-bar row with in-strip drag surfaces while split", () => {
    // Layout: the whole h-10 conversation top bar is gated on !isConvSplit;
    // the old always-rendered row with a split drag-region branch is gone.
    expect(workspaceLayoutSource).toContain("{!isConvSplit && (")
    expect(workspaceLayoutSource).not.toContain("hasConvTabs && !isConvSplit")

    // Panel: TOP-edge group strips carry the corner reserves themselves.
    const shellStart = source.indexOf("const renderGroupShell = (groupId")
    const shellBody = source.slice(shellStart, shellStart + 6000)
    expect(shellBody).toContain(
      '{touchesLeft && <SplitStripCornerReserve side="left" />}'
    )
    expect(shellBody).toContain(
      '{touchesRight && <SplitStripCornerReserve side="right" />}'
    )

    // Tab bar: the tail spacer is a window-drag region on EVERY strip (group
    // strips are the window's top edge while split), not just the unsplit one.
    expect(tabBarSource).toContain(
      '<div data-tauri-drag-region className="h-full min-w-10 flex-1" />'
    )
    expect(tabBarSource).not.toContain("data-tauri-drag-region={groupId")
  })
})

describe("ConversationDetailPanel chat-mode send path", () => {
  // Regression guard for the "first chat message gets stuck in the queue and is
  // never sent" bug: the chat first-send must NOT enqueue-and-return, it must
  // take the same inline create+bind+lifecycleSend path as a normal new
  // conversation. The old failure mode relied on the flush-on-connect engine,
  // which went dormant once the eager connection was already `connected`.
  it("does not special-case the chat first send into an enqueue-and-return branch", () => {
    // The old chat-draft early branch and its single-flight guard are gone.
    expect(source).not.toContain(
      "sendOwnTab?.isChat === true && dbConvIdRef.current == null"
    )
    expect(source).not.toContain("createChatPendingRef")
  })

  it("creates the chat row inline in the shared new-tab path and sends via lifecycleSend", () => {
    // Chat send is selected synchronously, then the SAME async block that
    // handles normal new conversations creates the row and delivers inline.
    expect(source).toContain("const chatSend = sendOwnTab?.isChat === true")
    expect(source).toContain("createChatConversation(")

    const sendStart = source.indexOf("const chatSend = sendOwnTab?.isChat")
    const sendEnd = source.indexOf(
      "createConversationPendingRef.current = false"
    )
    expect(sendStart).toBeGreaterThan(-1)
    expect(sendEnd).toBeGreaterThan(sendStart)
    const block = source.slice(sendStart, sendEnd)
    // Inline delivery (the fix) — not an mqEnqueue that defers to the queue.
    expect(block).toContain("lifecycleSend(draft, selectedModeIdArg, {")
    expect(block).not.toContain("mqEnqueue")
  })

  it("gates the chat-draft composer on a live connection (no offline compose)", () => {
    // allowOfflineCompose let the user send before connecting, which is what
    // parked the first prompt in the never-flushed queue. The composer now
    // waits for `connected` like a normal conversation.
    expect(source).not.toContain("allowOfflineCompose")
  })

  it("surfaces a non-silent error when the eager scratch-dir prepare fails", () => {
    // Without offline compose, a failed mkdir would silently disable the
    // composer forever; the eager effect must surface it instead.
    expect(source).toContain(
      'setAgentConnectError(tWelcome("prepareSessionFailed"))'
    )
  })
})

describe("ConversationDetailPanel send-path hardening", () => {
  // Guards for the production-readiness fixes from the Codex review of the
  // chat-mode work. The behavioral cores (readiness predicate, duplicate-create
  // rejection) are unit-tested in src/lib/queue-flush.test.ts; these assert they
  // are actually wired into the send path here.
  it("gates the direct send on a cwd-matched connection, not bare connected", () => {
    // A chat draft mid-reconnect can read a stale "connected" for the previous
    // cwd; sending then would hit the wrong workspace. handleSend must gate on
    // the readiness predicate (connected AND cwd matches), like the flush effect.
    expect(source).toContain("isConnectionReady(")
    expect(source).toContain("if (!connectionReady) return")
  })

  it("gates the queue auto-flush on the SAME readiness predicate as the send", () => {
    // The flush DEQUEUES before handing the message to handleSend, so a gate
    // weaker than handleSend's own check takes the message off the queue and
    // then loses it when the send bails. The two drifted once already: the agent
    // term was added to `connectionReady` while the flush kept its own inlined
    // connStatus+cwd pair, so a draft whose agent had just been switched — its
    // old connection still live at the same cwd — silently ate the message.
    // Both must read the one variable.
    //
    // Scoped to the flush effect's own body: `connStatus` is a legitimate gate
    // elsewhere in the file (answering a question, forking), so banning it
    // outright would be wrong.
    const start = source.indexOf("// Flush queued messages whenever the agent")
    const end = source.indexOf("autoSendQueueRef.current()", start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const flushEffect = source.slice(start, end)

    expect(flushEffect).toContain("if (!connectionReady) return")
    expect(flushEffect).toContain("if (!connectionReadyRef.current) return")
    // No re-spelling of the predicate: the connection is judged ONLY through
    // the shared variable.
    expect(flushEffect).not.toContain("connStatus")
    expect(flushEffect).not.toContain("connectedWorkingDir")
  })

  it("holds the queue auto-flush while a queued row is being inserted", () => {
    // A queued row's click-to-insert leaves the row in the queue for the whole
    // round-trip (it only goes once delivery is confirmed). If the turn ends in
    // that window, the flush would dequeue and send the very row the backend
    // just injected — the same instruction delivered twice. The hold is
    // released in a `finally`, and the flag is a dependency, so the flush
    // resumes on the next commit either way.
    const start = source.indexOf("// Flush queued messages whenever the agent")
    const depsEnd = source.indexOf("clearTimeout(timer)", start)
    const effectWithDeps = source.slice(
      start,
      source.indexOf("])", depsEnd) + 2
    )
    expect(effectWithDeps).toContain("if (queueSteerInFlight) return")
    // …and as a dependency, so releasing the hold re-runs the flush.
    expect(effectWithDeps).toMatch(/queueSteerInFlight,?\s*\]\)$/)
    // The held-turn drain holds it the same way while it delivers the head.
    expect(effectWithDeps).toContain("if (heldDrainInFlight) return")
    expect(effectWithDeps).toMatch(/heldDrainInFlight,\s/)
    // An edited message between its Save and its send holds it too
    // (`handleEditUserMessage`): nothing may reach the forked session ahead of
    // it, so the timer re-checks the ref as well.
    expect(effectWithDeps).toContain("if (editInFlight) return")
    expect(effectWithDeps).toContain("if (editInFlightRef.current) return")

    const steerStart = source.indexOf("const handleQueueSteer = useCallback")
    expect(steerStart).toBeGreaterThan(-1)
    const steerHandler = source.slice(
      steerStart,
      source.indexOf("\n  return (", steerStart)
    )
    // Set BEFORE the first await, cleared in a finally. Both must be found: a
    // missing setter's -1 would otherwise pass the ordering check.
    const holdAt = steerHandler.indexOf("setQueueSteerInFlight(true)")
    const awaitAt = steerHandler.indexOf("await deliverQueuedSteer(")
    expect(holdAt).toBeGreaterThan(-1)
    expect(holdAt).toBeLessThan(awaitAt)
    expect(steerHandler).toContain("finally {")
    expect(steerHandler).toContain("setQueueSteerInFlight(false)")
    // A turn-end fallback must use the existing mode/readiness/busy handling,
    // without a second prompt or optimistic-message path in this callback.
    expect(steerHandler).toContain("() => mqMoveToFront(id)")
    expect(steerHandler).toContain("if (delivered) mqRemove(id)")
    // …and still tells the user the row became the next turn, not an insert.
    expect(steerHandler).toContain(
      'else toast.info(tCmp("steerQueuedInstead"))'
    )
    expect(steerHandler).not.toContain("acpPrompt(")
    expect(steerHandler).not.toContain("appendOptimisticTurn(")
  })

  it("holds the queue auto-flush, and queues direct sends, while an edit forks", () => {
    // An edited message waits on a fork that holds the backend's prompt lock
    // and then hands it to whoever is waiting — so anything sent in that window
    // would reach the forked session AHEAD of the edit. The flush holds (and
    // re-runs once the hold lifts), direct sends go to the queue, and the edit
    // itself is sent as the queue head.
    const start = source.indexOf("// Flush queued messages whenever the agent")
    const depsEnd = source.indexOf("clearTimeout(timer)", start)
    const effectWithDeps = source.slice(
      start,
      source.indexOf("])", depsEnd) + 2
    )
    expect(effectWithDeps).toContain("if (editInFlight) return")
    expect(effectWithDeps).toMatch(/\beditInFlight,\s*queueSteerInFlight/)

    const sendStart = source.indexOf("const handleSend = useCallback(")
    const sendGuard = source.slice(
      sendStart,
      source.indexOf("shouldRejectDuplicateCreate(", sendStart)
    )
    expect(sendGuard).toContain("(!fromQueueFlush && editInFlightRef.current)")

    const editStart = source.indexOf(
      "const handleEditUserMessage = useCallback("
    )
    expect(editStart).toBeGreaterThan(-1)
    const editHandler = source.slice(
      editStart,
      source.indexOf(
        "// Receiving end of the prompts parked for THIS tab",
        editStart
      )
    )
    // Held from before the fork until after the send, released in a finally.
    expect(editHandler.indexOf("editInFlightRef.current = true")).toBeLessThan(
      editHandler.indexOf("await forkConversationForEdit(")
    )
    expect(editHandler).toContain("fromQueueFlush: true")
    expect(editHandler).toContain("finally {")
    expect(editHandler).toContain("setEditInFlight(false)")
  })

  it("names a never-named reply from a fresh read before an edit forks at it", () => {
    // A reply this session streamed can stay `live-…` for the whole session (a
    // quick follow-up cancels the reparse that names it), and the backend
    // can't fork at that. The edit resolves the parser's name first, forks
    // with THAT id, and gives up — editor open — when there is none.
    const editStart = source.indexOf(
      "const handleEditUserMessage = useCallback("
    )
    const editHandler = source.slice(
      editStart,
      source.indexOf(
        "// Receiving end of the prompts parked for THIS tab",
        editStart
      )
    )
    const resolveAt = editHandler.indexOf("await resolveEditForkTurnId(")
    const forkAt = editHandler.indexOf("await forkConversationForEdit(")
    expect(resolveAt).toBeGreaterThan(-1)
    expect(resolveAt).toBeLessThan(forkAt)
    const unresolved = editHandler.slice(
      editHandler.indexOf("if (forkPointId === null)"),
      forkAt
    )
    expect(unresolved).toContain('t("editMessageReplyNotFound")')
    expect(unresolved).toContain("return false")
    expect(editHandler.slice(forkAt)).toMatch(
      /forkConversationForEdit\(\{\s*connectionId,\s*conversationId: dbConvIdRef\.current,\s*folderId,\s*forkPointId,/
    )

    // The read goes to the backend directly: loading it through the store
    // would swap the session's own turns for parsed copies under new ids,
    // unmounting the very editor that is saving. (It is shared with "fork
    // from here", so it sits above both handlers; only its own body counts.)
    const readStart = source.indexOf(
      "const readTranscriptForEdit = useCallback("
    )
    expect(readStart).toBeGreaterThan(-1)
    const readEnd = source.indexOf("}, [effectiveConversationId])", readStart)
    expect(readEnd).toBeGreaterThan(readStart)
    const read = source.slice(readStart, readEnd)
    expect(read).toContain("getFolderConversation(")
    expect(read).not.toContain("refetchDetail(")
  })

  it("continues an edited conversation in its own tab, as the setting says", () => {
    // The fork re-points THIS conversation's row, so the edit hands the new
    // session to the runtime session the tab already shows and opens nothing:
    // no new tab, no switch. Whether the original is kept is read when the
    // edit is saved — kept anyway for "Save as a fork" beside an in-place
    // edit — and the failure message says which it was.
    const editStart = source.indexOf(
      "const handleEditUserMessage = useCallback("
    )
    const editHandler = source.slice(
      editStart,
      source.indexOf(
        "// Receiving end of the prompts parked for THIS tab",
        editStart
      )
    )
    const forkAt = editHandler.indexOf("await forkConversationForEdit(")
    const afterFork = editHandler.slice(forkAt)
    expect(editHandler.slice(0, forkAt)).toMatch(
      /const keptOriginal =\s+request\.keepOriginal === true \|\| loadKeepOriginalOnEdit\(\)/
    )
    expect(afterFork).toContain("keepOriginal: keptOriginal")
    expect(afterFork).toContain(
      "setExternalId(effectiveConversationId, sessionId)"
    )
    expect(afterFork).not.toContain("openNewConversationTab(")
    expect(afterFork).not.toContain("openTab(")
    expect(afterFork).toContain('t("editMessageHistoryFailedInPlace")')
  })

  it("edits in place through its own send, never the queue's durable one", () => {
    // An in-place edit rides on one request that cuts the agent's session and
    // admits the edited prompt. The queue's durable send would resend a
    // failed one later as an ordinary prompt — appended, not replacing the
    // message — so the editor keeps the text instead.
    const start = source.indexOf(
      "const handleRewindEditUserMessage = useCallback("
    )
    expect(start).toBeGreaterThan(-1)
    const handler = source.slice(
      start,
      source.indexOf("const handleEditUserMessage = useCallback(", start)
    )
    expect(handler).toContain("if (!conn.supportsRewind)")
    const holdAt = handler.indexOf("editInFlightRef.current = true")
    const sendAt = handler.indexOf("await sendRewindEdit(")
    expect(holdAt).toBeGreaterThan(-1)
    expect(holdAt).toBeLessThan(sendAt)
    expect(handler).toContain("finally {")
    expect(handler).toContain("setEditInFlight(false)")
    expect(handler).toMatch(/rewind: \{\s+agentMessageId,/)
    expect(handler).not.toContain("mqTrackSend(")
    expect(handler).not.toContain("handleSendRef.current(")
    // An unnamed message is looked up in a fresh read first.
    expect(handler.indexOf("await resolveRewindMessageId(")).toBeLessThan(
      sendAt
    )

    // The fork handler hands an in-place edit over before anything else.
    const editStart = source.indexOf(
      "const handleEditUserMessage = useCallback("
    )
    const editHandler = source.slice(
      editStart,
      source.indexOf(
        "// Receiving end of the prompts parked for THIS tab",
        editStart
      )
    )
    const rewindAt = editHandler.indexOf("if (request.rewind) {")
    expect(rewindAt).toBeGreaterThan(-1)
    expect(rewindAt).toBeLessThan(
      editHandler.indexOf("if (request.forkFromTurnId === null) {")
    )

    // Offered where the agent rewinds, as well as where its fork can edit.
    expect(source).toMatch(
      /actionsOffered && \(forkEditsOffered \|\| capabilities\.supportsRewind\)/
    )
    expect(source).toContain("rewindEdits={capabilities.supportsRewind}")
    expect(source).toContain("forkEdits={forkEditsOffered}")
  })

  it("holds the welcome composer's sends while connected-but-not-ready", () => {
    // The composer reads a downgraded status ("connecting") during the
    // transient mismatch window, so a send waits in the queue — it goes once
    // the session is ready — instead of going out and being rejected.
    expect(source).toContain("composerConnStatus")
    expect(source).toContain("status: composerConnStatus,")
    expect(source).toContain("status={newChatComposerConnStatus}")
  })

  it("single-flights the unbound create before any optimistic mutation", () => {
    // A double-submit during the create window must be rejected BEFORE the
    // optimistic turn is appended, or it orphans a turn it can never deliver.
    expect(source).toContain("shouldRejectDuplicateCreate(")
    const guardIdx = source.indexOf("shouldRejectDuplicateCreate(")
    // The CALL site (assignment), not the function definition earlier in the file.
    const optimisticIdx = source.indexOf(
      "const optimisticTurn = buildOptimisticUserTurnFromDraft("
    )
    expect(guardIdx).toBeGreaterThan(-1)
    expect(optimisticIdx).toBeGreaterThan(guardIdx)
  })

  it("keeps the message, marked not sent, when the create fails", () => {
    // A failed create must not strand the user behind a blank panel nor lose
    // the message: drop the optimistic turn, settle to idle, keep the message
    // at the queue's front as "Not sent" (never back in the input box), and
    // surface the error.
    const catchIdx = source.indexOf(
      '"[ConversationTabView] create conversation:"'
    )
    expect(catchIdx).toBeGreaterThan(-1)
    const catchBlock = source.slice(catchIdx, catchIdx + 1800)
    expect(catchBlock).toContain("removeOptimisticTurn(")
    expect(catchBlock).toContain(
      'setSyncState(effectiveConversationId, "idle")'
    )
    expect(catchBlock).toContain("mqRequeueFront(draft, modeIdForQueue, {")
    expect(catchBlock).toContain("failure: nextSendFailure(e, opts?.failure)")
    expect(catchBlock).not.toContain("saveMessageInputDraft(")
    expect(catchBlock).toContain(
      'setAgentConnectError(tWelcome("createConversationFailed"))'
    )
  })
})

describe("ConversationDetailPanel session-load failure surface", () => {
  // When session/load fails on a conversation whose transcript already
  // rendered (e.g. its folder was deleted), the history must STAY readable;
  // the failure surfaces as a banner docked at the composer, not as a
  // full-page error over the message area.
  it("escalates the ACP load error to full-page only when nothing is renderable", () => {
    expect(messageListViewSource).toContain(
      "const blockingLoadError = hasRenderableContent ? null : (acpLoadError ?? null)"
    )
  })

  it("docks the load error at the composer with the recovery actions", () => {
    // The composer input stays hidden (a send can't reach the dead session)…
    expect(source).toMatch(
      /hideInput=\{\s*isWelcomeMode \|\|\s+Boolean\(acpLoadError\) \|\|\s+sessionBusyShown \|\|\s+historyUnavailable != null\s*\}/
    )
    // …and the banner takes its place, explaining why and offering recovery.
    // It outranks the outside-writer, usage-limit, interrupted-turn and
    // empty-turn banners, which share the slot: a session that can't be loaded
    // can't be continued (or retried) either. Next comes the wait for another
    // process that runs the session: nothing else can act on it before codeg
    // has connected. Ahead of all of them, the wait for another client that
    // holds the session open, which stands in for the load error it explains.
    // The model-restore notice sits after the interrupted turn, whose Continue
    // it must not hide, and before the empty-turn retry. Antigravity's waiting
    // Bypass permissions switch comes before the interrupted turn: its Restart
    // now stops the turn and continues by itself, so the Continue would only
    // send a second prompt. Its ask-guard note, a reminder, comes last.
    expect(source).toMatch(
      /sessionBusyBanner \?\?\s+acpLoadErrorBanner \?\?\s+outsideWriterBanner \?\?\s+limitPausedBanner \?\?\s+antigravityBypassBanner \?\?\s+interruptedBanner \?\?\s+configRestoreNotice \?\?\s+emptyTurnBanner \?\?\s+antigravityAskGuardNote/
    )
    const bannerStart = source.indexOf("const acpLoadErrorBanner")
    expect(bannerStart).toBeGreaterThan(-1)
    const bannerEnd = source.indexOf("const goalControlValue", bannerStart)
    expect(bannerEnd).toBeGreaterThan(bannerStart)
    const banner = source.slice(bannerStart, bannerEnd)
    expect(banner).toContain("hasPersistedConversation && acpLoadError")
    expect(banner).toContain("handleReloadDetail")
    expect(banner).toContain("handleOpenNewSession")
    // A failure with a runnable fix (archived session → `codex unarchive
    // <id>`) offers it as a copy action. The message itself renders in a
    // one-line ellipsized strip, so a 36-char session id inside the prose is
    // exactly what gets truncated away — the button is what makes the
    // command reachable at all, and it must not show when there is no
    // command to copy.
    expect(banner).toContain("{recoveryCommand && (")
    expect(banner).toContain("handleCopyRecoveryCommand")
    // Every action is shrink-0 and the message is the only elastic child, so
    // a third action has to be able to wrap. Without `flex-wrap` plus a floor
    // under the message, the row silently pushes "New conversation" outside
    // the banner at narrow widths (measured 34-172px past the edge at
    // 320-384px) — i.e. adding a recovery action would break the two that
    // were already there.
    expect(banner).toContain("flex w-full flex-wrap items-center")
    expect(banner).toContain("min-w-40 flex-1 overflow-hidden")
    // The shell renders the banner inside the composer dock, constrained to
    // the same message-column width as the input it replaces.
    const dockIdx = conversationShellSource.indexOf("{composerBanner && (")
    expect(dockIdx).toBeGreaterThan(-1)
    const dock = conversationShellSource.slice(dockIdx, dockIdx + 200)
    expect(dock).toContain("mx-auto w-full chat-content-w")
  })

  it("offers Continue for an interrupted turn through the normal send queue", () => {
    const start = source.indexOf("const handleContinueInterrupted")
    expect(start).toBeGreaterThan(-1)
    const end = source.indexOf("const goalControlValue", start)
    expect(end).toBeGreaterThan(start)
    const block = source.slice(start, end)
    // "continue" goes through the message queue — the same path a typed
    // message takes — so it waits for the resumed session to be ready. It is
    // the composer Continue's own draft, so both render as one divider.
    expect(block).toContain("mqEnqueue(continuePromptDraft()")
    // Shown only for an interrupted turn, never while one streams or while a
    // message is already queued to start one.
    expect(block).toContain('persistedTurnState === "interrupted"')
    expect(block).toContain('connStatus !== "prompting"')
    expect(block).toContain("msgQueue.length === 0")
  })

  it("shows the usage-limit pause while the session waits for the reset", () => {
    const start = source.indexOf("const waitingPause = waitingLimitPause(")
    expect(start).toBeGreaterThan(-1)
    const end = source.indexOf("const goalControlValue", start)
    const block = source.slice(start, end)
    // Read from the persisted row, so it shows with no live connection.
    expect(block).toContain("limit_pause: persistedLimitPause")
    // Gone the moment a turn streams (the continuation, or the user's own).
    expect(block).toContain('persistedTurnState !== "running"')
    expect(block).toContain('connStatus !== "prompting"')
    expect(block).toContain("<LimitPausedBanner")
  })

  it("gates the composer's Continue on this tab's own session activity", () => {
    const start = source.indexOf("const canContinue = canOfferContinue(")
    expect(start).toBeGreaterThan(-1)
    const block = source.slice(start, source.indexOf("})\n", start))
    // The activity comes from this tab's live connection, never from a
    // connection still bound to another agent.
    expect(block).toContain("deriveSessionActivity(")
    expect(block).toContain("connIsForOtherAgent ? null : connStatus")
    expect(block).toContain("awaitingBackground")
    // Anything owed to the user, or already queued, keeps it away.
    expect(block).toContain("conn.pendingPermission")
    expect(block).toContain("conn.pendingQuestion")
    expect(block).toContain("conn.pendingAskQuestion")
    expect(block).toContain("conn.pendingPlanApproval")
    expect(block).toContain("queuedCount: msgQueue.length")
    expect(block).toContain('composerConnStatus === "connected"')
    expect(source).toContain("canContinue={canContinue}")
  })

  it("never clears a resolved session id when the persisted detail is absent", () => {
    // `externalId` is what gets handed to acp_connect, and it resolves from the
    // persisted detail OR the runtime store value the connSessionId effect
    // wrote. `detail` is null while any (re)fetch is in flight, so writing null
    // to the store in that window discards a session id we already know — and a
    // reconnect with no session id takes session/new, which is precisely how a
    // conversation's history gets stranded (codeg#500). The backend now refuses
    // to destroy the history either way; this keeps the frontend from steering
    // into it in the first place.
    const effectStart = source.indexOf(
      "if (effectiveConversationId <= 0) return"
    )
    expect(effectStart).toBeGreaterThan(-1)
    const effectEnd = source.indexOf(
      "}, [effectiveConversationId,",
      effectStart
    )
    expect(effectEnd).toBeGreaterThan(effectStart)
    const effect = source.slice(effectStart, effectEnd)

    expect(effect).toContain("const persisted = detail?.summary.external_id")
    expect(effect).toContain("if (!persisted) return")
    expect(effect).toContain(
      "setExternalId(effectiveConversationId, persisted)"
    )
    // The regression this guards: the old body passed `?? null` straight
    // through, so an in-flight refetch wiped the id.
    expect(effect).not.toContain(
      "setExternalId(effectiveConversationId, detail?.summary.external_id ?? null)"
    )
  })

  it("resolves the connect session id from the runtime store, not from detail", () => {
    // `runtimeExternalId` is fed by BOTH sources (the effect above writes the
    // DB value into it; the connSessionId effect writes the live session), so
    // it is always the more recently established of the two. `detail` is only
    // the cold-open fallback.
    expect(source).toContain(
      "runtimeExternalId ?? detail?.summary.external_id ?? undefined"
    )
    // The regression this guards, and it is not cosmetic. A fork re-points
    // THIS row at S2 and inserts a sibling row holding S1. The panel learns S2
    // from the fork response immediately, but `detail` still says S1 until its
    // refetch lands — so with `detail` first, the next reconnect asked for S1,
    // which the sibling now owns, and the tab silently re-homed onto the
    // pre-fork history with the `[Fork]` row abandoned. Forking again then
    // forked S1 a second time, chaining rows.
    expect(source).not.toContain(
      "detail?.summary.external_id ?? runtimeExternalId ?? undefined"
    )
  })

  it("holds the auto-connect until the row's session id is known, not just loaded", () => {
    // A cold open restored from the history cache is no loading state while
    // it reads the disk, and the view's mount has already created the runtime
    // session: "not loading" let the connect through with no session id, the
    // tab ran a brand-new session, and a fork from it failed with "Session …
    // not found". The gate (`awaitsHistoricalSessionId`, tested on its own)
    // also waits while nothing names the row's session.
    expect(source).toContain(
      "const awaitingHistoricalSessionId = awaitsHistoricalSessionId({"
    )
    expect(source).toContain("opensRow: effectiveConversationId > 0,")
    expect(source).toContain("hasDetail: detail != null,")
    expect(source).toContain("detailFailed: detailError != null,")
    expect(source).toContain("sessionId: externalId,")
    expect(source).not.toContain("(detailLoading || detailUnverified)\n")
  })
})

describe("ConversationDetailPanel actions before the session is ready", () => {
  it("offers Fork and Edit on what the agent's sessions last said, not on the live status", () => {
    // The buttons used to wait for `connected` AND the adapter's
    // `fork_supported`; they now stand on the remembered capabilities until
    // the connection answers (see `lib/agent-capabilities`).
    expect(source).toContain("useExpectedCapabilities(selectedAgent)")
    expect(source).toContain(
      "const capabilities = confirmedCapabilities ?? expectedAgentCapabilities"
    )
    expect(source).toMatch(
      /actionsOffered && capabilities\.supportsFork\s+\? handleForkRequest/
    )
    expect(source).toContain(
      "supportsMessageEdit(selectedAgent, capabilities.forkStrictPoint)"
    )
    expect(source).not.toMatch(
      /onForkFromTurn=\{\s*\(connStatus === "connected" \|\| connStatus === "prompting"\)/
    )
  })

  it("remembers the connection's answer for the next session", () => {
    const start = source.indexOf(
      "useEffect(() => {\n    if (confirmedCapabilities)"
    )
    expect(start).toBeGreaterThan(-1)
    expect(source.slice(start, start + 200)).toContain(
      "rememberCapabilities(selectedAgent, confirmedCapabilities)"
    )
  })

  it("holds the message queue while an action taken earlier goes first", () => {
    const start = source.indexOf("// Flush queued messages whenever the agent")
    const end = source.indexOf("clearTimeout(timer)", start)
    const effect = source.slice(start, source.indexOf("])", end) + 2)
    expect(effect).toContain("if (actionsHoldSends) return")
    expect(effect).toMatch(/\bactionsHoldSends,/)
  })

  it("lets a queued edit past the queue check that a direct one keeps", () => {
    expect(source).toContain("if (!opts?.queued && mqGetQueueLength() > 0) {")
    expect(source).toMatch(
      /handleEditUserMessageRef\.current\(payload\.request, \{\s*queued: true,\s*\}\)/
    )
  })

  it("hands the composer Continue's waiting state", () => {
    expect(source).toContain("continueBeforeReady={continueBeforeReady}")
    expect(source).toContain("connectionOpening: actionsCanWait")
    expect(chatInputSource).toContain(
      "continueBeforeReady={continueBeforeReady}"
    )
    expect(conversationShellSource).toContain(
      "continueBeforeReady={continueBeforeReady}"
    )
  })
})

// Another client holds the session open (`stores/session-busy-store`: Codex's
// ChatGPT app, say). The tab says so, keeps the composer away, and tries again
// the way Reload does — never by opening a new session in its place.
describe("ConversationDetailPanel while another client holds the session", () => {
  it("retries quietly through the ordinary reopen", () => {
    expect(source).toContain(
      "enabled: isActive && sessionBusyShown && Boolean(acpLoadError)"
    )
    const retryStart = source.indexOf("const retryBusySession = useCallback(")
    expect(retryStart).toBeGreaterThan(-1)
    const retry = source.slice(retryStart, source.indexOf("}, [", retryStart))
    expect(retry).toContain("acpActions.clearAcpLoadError(tabId)")
    expect(retry).toContain("{ quiet: true }")
    expect(retry).not.toMatch(/connect\(|openNewConversationTab|newSession/)
    // The unsent-message retry leaves it to that.
    expect(source).toMatch(/outsideWriterHeld \|\|\s+sessionBusyShown \|\|/)
  })

  it("shows its own notice instead of the load error's recovery actions", () => {
    const bannerStart = source.indexOf("const sessionBusyBanner")
    expect(bannerStart).toBeGreaterThan(-1)
    const banner = source.slice(
      bannerStart,
      source.indexOf("const outsideWriterBanner", bannerStart)
    )
    expect(banner).toContain("<SessionBusyBanner")
    expect(banner).toContain("onRetryNow={retryBusySession}")
    expect(banner).not.toContain("handleOpenNewSession")
    expect(source).toContain(
      "if (connectionUp && sessionBusy != null) clearSessionBusy(externalId)"
    )
  })
})

// Another process runs the session (`lib/outside-writer`): the tab waits for
// it instead of resuming the session next to it.
describe("ConversationDetailPanel while another process runs the session", () => {
  it("holds back every connect of its own while it waits", () => {
    expect(source).toContain(
      "isActive: isActive && canAutoConnect && !connectHeld && !outsideWriterHeld"
    )
    // The pending actions and the unsent-message retry wait too.
    expect(source).toMatch(
      /awaitingHistoricalSessionId \|\| connectHeld \|\| outsideWriterHeld\)/
    )
    expect(source).toMatch(
      /!unsentHeadRetries \|\|\s+connIsForOtherAgent \|\|\s+outsideWriterHeld \|\|[\s\S]{0,200}?historyUnavailable != null\s*\)\s*return/
    )
  })

  it("takes a message into the queue meanwhile, and says why", () => {
    // "connecting" is what lets the composer queue a send (`ChatInput`'s
    // queue-while-connecting) instead of refusing it with no connection.
    expect(source).toContain(
      'status={outsideWriterWaiting ? "connecting" : connStatus}'
    )
    expect(source).toContain('tOutsideWriter("composerReason")')
    expect(source).toContain("onConnect: connectOutsideSession")
  })

  it("re-reads the transcript the other process writes while it waits", () => {
    expect(source).toContain("onTranscriptChanged: refreshOutsideTranscript")
    expect(source).toContain(
      "void refetchDetail(effectiveConversationId, { quiet: true })"
    )
  })
})

it("gates the no-tab draft creation effect on folder-tabs mode", () => {
  const start = source.indexOf("// Ensure no-tab state")
  const end = source.indexOf("// Split-group render model", start)
  const effect = source.slice(start, end)
  expect(effect).toContain(
    "shouldSeedConversation(useFolderTabsStore.getState().enabled, hasNoTabs)"
  )
  expect(effect).toContain("openNewConversationTab(")
})
