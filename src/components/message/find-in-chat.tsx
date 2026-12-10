"use client"

import { useEffect, useRef, type RefObject } from "react"
import { useTranslations } from "next-intl"
import { ArrowDown, ArrowUp, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useOverlayHostHidden } from "@/components/ui/overlay-host-hidden"
import type { ThreadRenderItem } from "@/components/message/message-list-view"
import { FIND_REVEAL_EVENT } from "@/hooks/use-collapsible-overflow"
import { detectProviderError } from "@/lib/provider-errors"
import { cn } from "@/lib/utils"

/**
 * Plain-text projection of one thread item for find-in-chat. Only message
 * prose is searchable (text parts of the adapted group) — tool calls, tool
 * results, reasoning traces and chrome (typing indicator, compaction
 * divider) are excluded, mirroring what a reader scans visually.
 *
 * Mirrors the `ThreadRenderItem` contract in `message-list-view.tsx`; keep in
 * sync when new item kinds gain user-visible text.
 */
export function extractFindableText(item: ThreadRenderItem): string {
  if (item.kind !== "turn") return ""
  const texts: string[] = []
  for (const part of item.group.parts) {
    if (part.type === "text") texts.push(part.text)
  }
  return texts.join("\n")
}

/**
 * The id a rendered text part carries (`data-find-text`): its length and a
 * hash of its text. It is how find tells which part of a turn a rendered
 * block draws — the fold, the timeline and the answer each draw a slice of
 * the turn, so a block's place says nothing about it, and the Markdown it
 * renders no longer reads as the part's text.
 */
export function findTextId(text: string): string {
  let hash = 5381
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0
  }
  return `${text.length.toString(36)}.${(hash >>> 0).toString(36)}`
}

/** One occurrence of the query in the loaded transcript. */
export interface FindMatch {
  /** The thread item's index: its row in the virtual list. */
  threadIndex: number
  /** The thread item's key: `data-find-key` on its row. */
  key: string
  /** The text part's index in the turn's parts. */
  part: number
  /** Which occurrence in that part, from 1. */
  occ: number
}

/** A text part of a row that holds matches, as the highlighter walks it. */
export interface FindRowPart {
  /** Its index in the turn's parts. */
  part: number
  /** `findTextId` of its text: the rendered block that draws it. */
  id: string
  /** The matches counted in it: the most the highlighter paints there. */
  count: number
}

export interface FindResults {
  matches: FindMatch[]
  /** By row key, the row's text parts that hold matches, in order. */
  rows: Map<string, FindRowPart[]>
}

/**
 * What a turn is asked to draw for find's active match: the text part that
 * holds it, which a fold may keep out of the DOM. A new object for each jump,
 * so a turn handles each once — not again when the virtual list mounts it
 * again, nor after the reader folded it back.
 */
export interface FindRevealRequest {
  /** The text part's index in the turn's parts. */
  part: number
}

/** Matches past this many are not counted: a query like "e" over a long
 *  transcript stays bounded. */
export const MAX_FIND_MATCHES = 500

export const NO_FIND_RESULTS: FindResults = { matches: [], rows: new Map() }

/**
 * Every occurrence of `query` in the message prose of `items`, part by part,
 * so each one names the rendered block that holds it (see `FindRowPart`).
 * Text drawn as something other than its words is left out, so the count
 * only holds what can be shown: a provider's error line (a notice) and the
 * turns `hidden` names (a Retry or Continue marker in place of a message).
 */
export function collectFindMatches(
  items: readonly ThreadRenderItem[],
  query: string,
  { hidden }: { hidden?: (item: ThreadRenderItem) => boolean } = {}
): FindResults {
  const q = query.trim().toLowerCase()
  if (q.length === 0) return NO_FIND_RESULTS
  const matches: FindMatch[] = []
  const rows = new Map<string, FindRowPart[]>()
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    if (item.kind !== "turn") continue
    const { parts, role } = item.group
    let shown: boolean | null = null
    for (let p = 0; p < parts.length; p++) {
      if (matches.length >= MAX_FIND_MATCHES) return { matches, rows }
      const part = parts[p]!
      if (part.type !== "text") continue
      const hay = part.text.toLowerCase()
      let pos = hay.indexOf(q)
      if (pos === -1) continue
      shown ??= !hidden?.(item)
      if (!shown) break
      if (role !== "user" && detectProviderError(part.text)) continue
      let occ = 0
      while (pos !== -1 && matches.length < MAX_FIND_MATCHES) {
        occ++
        matches.push({ threadIndex: i, key: item.key, part: p, occ })
        pos = hay.indexOf(q, pos + q.length)
      }
      let row = rows.get(item.key)
      if (!row) {
        row = []
        rows.set(item.key, row)
      }
      row.push({ part: p, id: findTextId(part.text), count: occ })
    }
  }
  return { matches, rows }
}

interface FindInChatBarProps {
  query: string
  onQueryChange: (query: string) => void
  /** Total matches in the loaded transcript window. */
  count: number
  /** Zero-based index of the match currently in view. */
  index: number
  onNext: () => void
  onPrev: () => void
  onClose: () => void
}

/**
 * Find bar for the open conversation transcript (⌘F / Ctrl+F). A compact
 * overlay pinned by the parent — matches are painted and brought into view by
 * `useFindHighlights`, and the hit row is ringed there too (this bar stays
 * stateless beyond its own input focus).
 */
export function FindInChatBar({
  query,
  onQueryChange,
  count,
  index,
  onNext,
  onPrev,
  onClose,
}: FindInChatBarProps) {
  const t = useTranslations("Folder.chat.messageList")
  const inputRef = useRef<HTMLInputElement>(null)

  // autoFocus misses the case where the bar mounts while the window itself
  // regains focus; re-assert on open is cheap and idempotent.
  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

  const hasQuery = query.trim().length > 0

  return (
    <div
      className="absolute end-4 top-3 z-30 flex items-center gap-1 rounded-lg border bg-background/95 px-2 py-1.5 shadow-md backdrop-blur"
      role="search"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault()
          onClose()
        } else if (e.key === "Enter" && hasQuery) {
          e.preventDefault()
          if (e.shiftKey) onPrev()
          else onNext()
        }
      }}
    >
      <Input
        ref={inputRef}
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        placeholder={t("findPlaceholder")}
        className="h-7 w-52 border-none bg-transparent text-sm shadow-none focus-visible:ring-0"
        aria-label={t("findPlaceholder")}
      />
      <span
        className={cn(
          "min-w-14 text-center text-xs tabular-nums text-muted-foreground",
          hasQuery && count === 0 && "text-destructive"
        )}
      >
        {hasQuery
          ? count > 0
            ? t("findMatchOf", { index: index + 1, count })
            : t("findNoResults")
          : ""}
      </span>
      <Button
        size="icon"
        variant="ghost"
        className="size-6"
        disabled={count === 0}
        onClick={onPrev}
        aria-label={t("findPrev")}
      >
        <ArrowUp className="size-3.5" />
      </Button>
      <Button
        size="icon"
        variant="ghost"
        className="size-6"
        disabled={count === 0}
        onClick={onNext}
        aria-label={t("findNext")}
      >
        <ArrowDown className="size-3.5" />
      </Button>
      <Button
        size="icon"
        variant="ghost"
        className="size-6"
        onClick={onClose}
        aria-label={t("findClose")}
      >
        <X className="size-3.5" />
      </Button>
    </div>
  )
}

/** Shortest gap between two re-walks while the transcript keeps changing. */
export const FIND_REPAINT_MIN_MS = 200
/**
 * After a jump, how long the match is held where it was put while what is
 * above it settles — images loading, code blocks laid out as they come near,
 * rows above it measured — unless the reader scrolls first.
 */
export const FIND_SETTLE_MS = 1000
/** A drawn row whose match is not drawn yet (a fold opening): past this, the
 *  row is brought into view meanwhile. */
export const FIND_ROW_FALLBACK_MS = 600
/** A match that is still not drawn this long after the jump is given up on. */
export const FIND_GIVE_UP_MS = 3000

/** How `useFindHighlights` moves the transcript to the active match. */
export interface FindScroll {
  /** The active match's row is not drawn: bring the row into view, so the
   *  virtual list draws it. */
  toRow: () => void
  /** Bring a part of the transcript (a client rect) into view: centred,
   *  unless it shows already. */
  center: (rect: DOMRect) => void
  /** Move the view by `px` (down positive). */
  by: (px: number) => void
}

export interface FindHighlightTarget {
  enabled: boolean
  query: string
  /** The rows holding matches, with their text parts that do
   *  (`collectFindMatches`). */
  rows: ReadonlyMap<string, readonly FindRowPart[]>
  /** The match the bar points at. */
  active: Pick<FindMatch, "key" | "part" | "occ"> | null
  /** Changes each time the bar moves to a match (next, previous, a new
   *  query): the active match is brought into view once per value — never
   *  again on a repaint, so a reply streaming in does not move the view. */
  revealToken?: string | null
  scroll?: FindScroll
}

/** The row drawn for `key`, while the virtual list draws it. */
function drawnRow(root: HTMLElement, key: string): HTMLElement | null {
  for (const row of root.querySelectorAll<HTMLElement>("[data-find-key]")) {
    if (row.dataset.findKey === key) return row
  }
  return null
}

/**
 * The first `max` occurrences of `q` (lower-cased) in a block's text, as
 * ranges. A match may span element boundaries (Markdown emphasis, a code
 * span): the block's text nodes are read as one string.
 */
function rangesIn(block: HTMLElement, q: string, max: number): Range[] {
  const nodes: Text[] = []
  const offsets: number[] = []
  let full = ""
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT)
  let node: Node | null
  while ((node = walker.nextNode())) {
    const text = node as Text
    offsets.push(full.length)
    full += text.data
    nodes.push(text)
  }
  const ranges: Range[] = []
  if (!full) return ranges
  const lower = full.toLowerCase()
  let pos = lower.indexOf(q)
  while (pos !== -1 && ranges.length < max) {
    const start = pos
    const end = pos + q.length
    let startNode: Text | null = null
    let startOffset = 0
    let endNode: Text | null = null
    let endOffset = 0
    for (let i = nodes.length - 1; i >= 0; i--) {
      if (offsets[i]! <= start) {
        startNode = nodes[i]!
        startOffset = start - offsets[i]!
        break
      }
    }
    for (let i = nodes.length - 1; i >= 0; i--) {
      if (offsets[i]! < end) {
        endNode = nodes[i]!
        endOffset = end - offsets[i]!
        break
      }
    }
    if (startNode && endNode) {
      try {
        const range = document.createRange()
        range.setStart(startNode, startOffset)
        range.setEnd(endNode, endOffset)
        ranges.push(range)
      } catch {
        // Range across a boundary the engine refuses (rare) — skip.
      }
    }
    pos = lower.indexOf(q, end)
  }
  return ranges
}

/** What the active match is, as drawn: its range, or — a part drawn with
 *  fewer occurrences than its text holds — the part's block. */
type FindTarget = Range | HTMLElement

function isDrawn(target: FindTarget): boolean {
  return target instanceof Range
    ? target.startContainer.isConnected
    : target.isConnected
}

/**
 * Make the target visible inside its row: open the clamp it is cut off by (a
 * long user message, see `FIND_REVEAL_EVENT`), and scroll the boxes that
 * scroll on their own (a long code block's body, a wide table) to it.
 */
function showWithinRow(target: FindTarget, row: HTMLElement | null) {
  const start =
    target instanceof Range ? target.startContainer.parentElement : target
  if (!start) return
  const clamp = start.closest<HTMLElement>("[data-find-clamp]")
  if (clamp && (!row || row.contains(clamp))) {
    const at = target.getBoundingClientRect()
    const box = clamp.getBoundingClientRect()
    if (at.top < box.top || at.bottom > box.bottom) {
      clamp.dispatchEvent(new CustomEvent(FIND_REVEAL_EVENT))
    }
  }
  for (
    let el: HTMLElement | null = start;
    el && el !== row;
    el = el.parentElement
  ) {
    if (el === clamp) continue
    const tall = el.scrollHeight > el.clientHeight + 1
    const wide = el.scrollWidth > el.clientWidth + 1
    if (!tall && !wide) continue
    const style = getComputedStyle(el)
    const at = target.getBoundingClientRect()
    const box = el.getBoundingClientRect()
    if (
      tall &&
      /auto|scroll/.test(style.overflowY) &&
      (at.top < box.top || at.bottom > box.bottom)
    ) {
      el.scrollTop += at.top + at.height / 2 - (box.top + box.height / 2)
    }
    if (
      wide &&
      /auto|scroll/.test(style.overflowX) &&
      (at.left < box.left || at.right > box.right)
    ) {
      el.scrollLeft += at.left + at.width / 2 - (box.left + box.width / 2)
    }
  }
}

/**
 * Paint find matches onto the rendered transcript with the CSS Custom
 * Highlight API (`::highlight(find-match)` / `::highlight(find-match-active)`
 * — see globals.css), and bring the active one into view. Walking text nodes
 * + Ranges means the rendered Markdown is never mutated, which matters here:
 * rows are virtualized (mount/unmount as you scroll) and re-render from
 * streaming.
 *
 * Only the blocks that draw a matching text part are walked
 * (`data-find-text`), each for as many matches as its part counted, so the
 * bar's count and the painted ranges agree — tool cards, captions and chips
 * in the same row hold none — and the active match is the same occurrence of
 * the same part the bar points at.
 *
 * Re-walks on a MutationObserver of the thread container so rows that mount
 * later (scrolling, streaming, paging in older history) get painted too. All
 * layer bookkeeping is torn down when the find bar closes.
 */
export function useFindHighlights(
  containerRef: RefObject<HTMLElement | null>,
  target: FindHighlightTarget
) {
  const { enabled, query, rows, active, revealToken = null, scroll } = target
  const activeKey = active?.key ?? null
  const activePart = active?.part ?? -1
  const activeOcc = active?.occ ?? 0
  // A find left open in a background tab paints nothing anyone sees, yet the
  // engine re-resolves every registered range on each frame it draws, in any
  // tab. Its ranges go while the tab is hidden and come back when it shows.
  const offscreen = useOverlayHostHidden()
  // The active match as the last walk drew it, for the jump below.
  const activeTargetRef = useRef<FindTarget | null>(null)
  const scrollRef = useRef(scroll)
  useEffect(() => {
    scrollRef.current = scroll
  })
  // The jump last brought into view: each is made once.
  const revealedRef = useRef<string | null>(null)

  useEffect(() => {
    const root = containerRef.current
    const registry = typeof CSS !== "undefined" ? CSS.highlights : undefined
    // Nothing to paint here. Nothing to clear either: the registry is the
    // page's, shared by every transcript, and what this one painted went with
    // its last run's cleanup. (Clearing the names here let any transcript
    // whose find is closed — a background tab re-rendering as it streams —
    // wipe the matches of the find open in front.)
    if (
      !root ||
      !registry ||
      !enabled ||
      offscreen ||
      query.trim().length === 0
    ) {
      return
    }
    // The layers this run registered, so it only ever removes its own.
    let painted: Highlight | null = null
    let paintedActive: Highlight | null = null
    const release = () => {
      if (painted && registry.get("find-match") === painted) {
        registry.delete("find-match")
      }
      if (
        paintedActive &&
        registry.get("find-match-active") === paintedActive
      ) {
        registry.delete("find-match-active")
      }
      painted = null
      paintedActive = null
    }
    const q = query.trim().toLowerCase()
    let raf = 0
    let timer: ReturnType<typeof setTimeout> | null = null
    let lastPaint = 0

    // ::highlight() styles injected at runtime — the build-time CSS
    // transformer (Lightning CSS) rejects the pseudo-element on some
    // versions, so the stylesheet never carries it.
    const styleId = "find-in-chat-highlights"
    if (!document.getElementById(styleId)) {
      const style = document.createElement("style")
      style.id = styleId
      style.textContent = `
::highlight(find-match) { background-color: rgba(251, 191, 36, 0.3); color: inherit; }
::highlight(find-match-active) { background-color: rgba(251, 146, 60, 0.85); color: #1c1917; }`
      document.head.appendChild(style)
    }

    const paint = () => {
      const ranges: Range[] = []
      let activeTarget: FindTarget | null = null

      for (const row of root.querySelectorAll<HTMLElement>("[data-find-key]")) {
        const key = row.dataset.findKey ?? ""
        const parts = rows.get(key)
        if (!parts) continue
        // The row's blocks in the order it draws them; two parts with the
        // same text take their blocks in order.
        const taken = new Set<FindRowPart>()
        for (const block of row.querySelectorAll<HTMLElement>(
          "[data-find-text]"
        )) {
          const id = block.dataset.findText
          const part = parts.find((p) => p.id === id && !taken.has(p))
          if (!part) continue
          taken.add(part)
          const found = rangesIn(block, q, part.count)
          for (const range of found) ranges.push(range)
          if (key === activeKey && part.part === activePart) {
            activeTarget =
              found.length > 0
                ? found[Math.min(activeOcc, found.length) - 1]!
                : block
          }
        }
      }

      release()
      if (ranges.length > 0) {
        painted = new Highlight(...ranges)
        registry.set("find-match", painted)
      }
      if (activeTarget instanceof Range) {
        paintedActive = new Highlight(activeTarget)
        registry.set("find-match-active", paintedActive)
      }
      activeTargetRef.current = activeTarget
    }

    const repaint = () => {
      raf = 0
      lastPaint = performance.now()
      paint()
    }

    // Virtualized rows mount/unmount on scroll; stream tokens mutate text.
    // Either invalidates the painted ranges, so re-walk on DOM change — on
    // the next frame after a quiet spell, and at most every
    // FIND_REPAINT_MIN_MS while the DOM keeps changing (a streaming reply
    // changes it on every batch, and each walk rebuilds every range).
    const observer = new MutationObserver(() => {
      if (raf || timer !== null) return
      const wait = FIND_REPAINT_MIN_MS - (performance.now() - lastPaint)
      if (wait <= 0) {
        raf = requestAnimationFrame(repaint)
        return
      }
      timer = setTimeout(() => {
        timer = null
        raf = requestAnimationFrame(repaint)
      }, wait)
    })
    observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
    })
    lastPaint = performance.now()
    paint()

    return () => {
      observer.disconnect()
      cancelAnimationFrame(raf)
      if (timer !== null) clearTimeout(timer)
      release()
      activeTargetRef.current = null
    }
  }, [
    containerRef,
    enabled,
    offscreen,
    query,
    rows,
    activeKey,
    activePart,
    activeOcc,
  ])

  // Bring the active match into view, once per jump (`revealToken`). Its row
  // may not be drawn (the virtual list draws it once the view is near), nor
  // the part (a fold the row opens for it): the walk above finds it as they
  // mount. Then it is held where it was put while the layout above it
  // settles, until the reader scrolls.
  useEffect(() => {
    if (!enabled) {
      revealedRef.current = null
      return
    }
    const root = containerRef.current
    const token = revealToken
    const key = activeKey
    if (
      !root ||
      offscreen ||
      token === null ||
      key === null ||
      revealedRef.current === token
    ) {
      return
    }
    const started = performance.now()
    let frame = 0
    let stopped = false
    let askedRow = false
    let fellBack = false
    // Where the match was put, read a frame after the move (the view may not
    // go as far as asked, at an end of the transcript), and until when it is
    // held there.
    let placed: { top: number | null; until: number } | null = null
    const userEvents = ["wheel", "touchmove", "pointerdown"] as const
    const stop = () => {
      stopped = true
      cancelAnimationFrame(frame)
      for (const type of userEvents) root.removeEventListener(type, stop)
    }
    const step = () => {
      frame = 0
      const scroll = scrollRef.current
      if (stopped || !scroll) return stop()
      const now = performance.now()
      const found = activeTargetRef.current
      const drawn = found && isDrawn(found) ? found : null
      if (placed) {
        if (now >= placed.until) return stop()
        if (drawn) {
          const top = drawn.getBoundingClientRect().top
          if (placed.top === null) {
            placed.top = top
          } else if (Math.abs(top - placed.top) >= 1) {
            scroll.by(top - placed.top)
          }
        }
      } else if (drawn) {
        showWithinRow(drawn, drawnRow(root, key))
        scroll.center(drawn.getBoundingClientRect())
        revealedRef.current = token
        placed = { top: null, until: now + FIND_SETTLE_MS }
      } else {
        if (now - started >= FIND_GIVE_UP_MS) return stop()
        if (!drawnRow(root, key)) {
          if (!askedRow) {
            askedRow = true
            scroll.toRow()
          }
        } else if (!fellBack && now - started >= FIND_ROW_FALLBACK_MS) {
          fellBack = true
          scroll.toRow()
        }
      }
      frame = requestAnimationFrame(step)
    }
    // The reader scrolling (or clicking into the transcript) takes over.
    for (const type of userEvents) {
      root.addEventListener(type, stop, { passive: true })
    }
    step()
    return stop
  }, [containerRef, enabled, offscreen, revealToken, activeKey])
}
