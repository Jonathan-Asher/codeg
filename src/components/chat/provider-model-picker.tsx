"use client"

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react"
import { Search } from "lucide-react"
import { useTranslations } from "next-intl"
import type { VirtualizerHandle } from "virtua"
import { ModelRows } from "@/components/chat/model-option-list"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useZoomLevel } from "@/hooks/use-appearance"
import { useElementWidth } from "@/hooks/use-element-width"
import { useImeGuard } from "@/hooks/use-ime-guard"
import {
  initialProviderKey,
  modelPaneRows,
  providerCounts,
  providerKeyOf,
  rememberedProvider,
  rememberProvider,
  type ProviderPane,
} from "@/lib/model-provider-panes"
import { cn } from "@/lib/utils"

/** `wide`: providers beside the models. `narrow`: a strip of providers above
 *  them. `auto` picks by the width the picker gets. */
export type ProviderPickerLayout = "auto" | "wide" | "narrow"

export interface ProviderModelPickerProps {
  /** The providers and their models (`providerPanes`). */
  panes: ProviderPane[]
  /** The value in use, checked wherever it is listed; `null` for none. */
  currentValue: string | null
  /** With no `currentValue` and no provider remembered: the value whose
   *  provider to open on (the agent's own default model). */
  fallbackValue?: string | null
  recommendedValue?: string | null
  recommendedLabel?: string
  onSelect: (value: string) => void
  /** Whose models these are: the provider last looked at is remembered per
   *  agent, and the picker opens on it when no model is in use. */
  agentType?: string | null
  searchPlaceholder: string
  searchAriaLabel: string
  /** The model pane's accessible name ("Model", "Models"). */
  listAriaLabel: string
  emptyLabel: string
  autoFocus?: boolean
  /** Cap on the panes' height, in rem (the search box comes on top). */
  maxHeightRem?: number
  layout?: ProviderPickerLayout
}

// Below this width (in rem, so it follows the zoom level) the two panes would
// squeeze the model names to a few characters: the providers move to a strip
// above the list instead.
const WIDE_MIN_REM = 25
// Row height estimates in rem, as in `ModelOptionList`: they only size the
// panes, the rows are measured by the browser.
const MODEL_ROW_REM = 2.75
const PROVIDER_ROW_REM = 2
const DEFAULT_MAX_HEIGHT_REM = 18

type Pane = "providers" | "models"

/** A key that types a character into the search box. */
function isPrintableKey(event: KeyboardEvent): boolean {
  return (
    event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey
  )
}

/** Scroll `item` into view inside `viewport` only (`scrollIntoView` would
 *  scroll every ancestor too, the popover and the page among them). */
function revealWithin(
  viewport: HTMLElement | null,
  item: HTMLElement | null,
  axis: "x" | "y"
) {
  if (!viewport || !item) return
  const view = viewport.getBoundingClientRect()
  const rect = item.getBoundingClientRect()
  if (axis === "y") {
    if (rect.top < view.top) viewport.scrollTop -= view.top - rect.top
    else if (rect.bottom > view.bottom)
      viewport.scrollTop += rect.bottom - view.bottom
  } else if (rect.left < view.left) {
    viewport.scrollLeft -= view.left - rect.left
  } else if (rect.right > view.right) {
    viewport.scrollLeft += rect.right - view.right
  }
}

/**
 * A model picker for an agent that serves models through several providers
 * (Pi, OpenCode): the providers are listed on one side, with how many models
 * each has, and the chosen provider's models on the other. The provider
 * serving the current model is the one it opens on.
 *
 * The search box searches every provider at once: while it holds a query, the
 * model pane lists the matches under their providers' headers and the provider
 * pane says how many each one has; clearing it returns to the provider being
 * browsed.
 *
 * Keyboard, with the search box focused (it stays the one tab stop, as in
 * `ModelOptionList`, so typing always searches): ↑/↓ move within a pane, ←/→
 * and Tab/Shift+Tab move between the panes, Enter picks a model (on a provider
 * it moves to its models), Esc is left to the popover, which closes. When the
 * picker is too narrow for two panes the providers become a strip above the
 * list, and ←/→ step through them.
 *
 * Like `ModelOptionList` it is plain buttons around a virtualized list, never
 * a nested Radix layer (which drops the selection inside a popover on
 * WKWebView).
 */
export function ProviderModelPicker({
  panes,
  currentValue,
  fallbackValue = null,
  recommendedValue = null,
  recommendedLabel,
  onSelect,
  agentType = null,
  searchPlaceholder,
  searchAriaLabel,
  listAriaLabel,
  emptyLabel,
  autoFocus = false,
  maxHeightRem = DEFAULT_MAX_HEIGHT_REM,
  layout = "auto",
}: ProviderModelPickerProps) {
  const t = useTranslations("ModelPicker")
  const other = t("otherProvider")
  const ime = useImeGuard()
  const { zoomLevel } = useZoomLevel()
  const remPx = (16 * zoomLevel) / 100
  const [rootRef, width] = useElementWidth<HTMLDivElement>()
  // Width 0 is "not measured" (jsdom, a hidden host): assume room for both.
  const narrow =
    layout === "narrow" ||
    (layout === "auto" && width > 0 && width < WIDE_MIN_REM * remPx)

  const [query, setQuery] = useState("")
  const searching = query.trim() !== ""
  const [browsedKey, setBrowsedKey] = useState(() =>
    initialProviderKey(
      panes,
      currentValue,
      rememberedProvider(agentType),
      fallbackValue
    )
  )
  // A provider a live update took away hands over to the one serving the
  // current model.
  const browsed = panes.some((pane) => pane.key === browsedKey)
    ? browsedKey
    : initialProviderKey(panes, currentValue, null)
  const [paneState, setPane] = useState<Pane>("models")
  // While searching, and in the narrow layout, the keyboard is always in the
  // model list.
  const pane: Pane = searching || narrow ? "models" : paneState
  // The model cursor, as its row key (stable across live reorders). `null`:
  // the current model when the browsed provider lists it, else the first row.
  const [activeKey, setActiveKey] = useState<string | null>(null)

  const inputRef = useRef<HTMLInputElement>(null)
  const virtualizerRef = useRef<VirtualizerHandle>(null)
  const providerViewportRef = useRef<HTMLElement | null>(null)
  const handleProviderViewport = useCallback((element: HTMLElement | null) => {
    providerViewportRef.current = element
  }, [])
  // How the last press on a provider was made: a touch must not focus the
  // search box (that raises the on-screen keyboard).
  const pointerTypeRef = useRef<string>("mouse")

  const baseId = useId()
  const modelListId = `${baseId}-models`
  const providerListId = `${baseId}-providers`
  const optionId = useCallback(
    (optionIndex: number) => `${baseId}-opt-${optionIndex}`,
    [baseId]
  )
  const providerId = useCallback(
    (index: number) => `${baseId}-provider-${index}`,
    [baseId]
  )

  const rows = useMemo(
    () => modelPaneRows(panes, browsed, query, other),
    [panes, browsed, query, other]
  )
  const counts = useMemo(
    () => providerCounts(panes, query, other),
    [panes, query, other]
  )
  const optionRowIndices = useMemo(
    () => rows.flatMap((row, index) => (row.kind === "option" ? [index] : [])),
    [rows]
  )
  const optionCount = optionRowIndices.length
  const optionIndexByRow = useMemo(() => {
    const map = new Map<number, number>()
    optionRowIndices.forEach((rowIndex, optionIndex) =>
      map.set(rowIndex, optionIndex)
    )
    return map
  }, [optionRowIndices])

  // Resolve the cursor on read, as `ModelOptionList` does: a key that is gone
  // falls back — to the first match while searching, else to the current
  // model when this provider lists it, else to the first model.
  const keyedIndex =
    activeKey === null
      ? -1
      : optionRowIndices.findIndex((index) => rows[index].key === activeKey)
  const currentIndex = searching
    ? -1
    : optionRowIndices.findIndex((index) => {
        const row = rows[index]
        return row.kind === "option" && row.option.value === currentValue
      })
  const activeIndex =
    optionCount === 0
      ? 0
      : keyedIndex >= 0
        ? keyedIndex
        : Math.max(currentIndex, 0)
  const activeFlatIndex = optionRowIndices[activeIndex]
  const activeRow = activeFlatIndex != null ? rows[activeFlatIndex] : undefined

  // The provider drawn as chosen: the browsed one, or while searching, the one
  // the cursor's match belongs to.
  const shownProviderKey = searching
    ? activeRow?.kind === "option"
      ? activeRow.groupKey
      : null
    : browsed
  const shownProviderIndex = panes.findIndex(
    (candidate) => candidate.key === shownProviderKey
  )
  const servingKey = providerKeyOf(panes, currentValue)

  const moveActiveTo = useCallback(
    (next: number) => {
      if (optionCount === 0) return
      const clamped = Math.max(0, Math.min(optionCount - 1, next))
      setActiveKey(rows[optionRowIndices[clamped]].key)
      virtualizerRef.current?.scrollToIndex(optionRowIndices[clamped], {
        align: "nearest",
      })
    },
    [optionCount, optionRowIndices, rows]
  )

  const browseTo = useCallback(
    (key: string) => {
      setBrowsedKey(key)
      setActiveKey(null)
      rememberProvider(agentType, key)
    },
    [agentType]
  )

  // While searching, a provider is a place in the results: its first match.
  const jumpTo = useCallback(
    (key: string) => {
      const flat = rows.findIndex(
        (row) => row.kind === "option" && row.groupKey === key
      )
      if (flat < 0) return
      setActiveKey(rows[flat].key)
      const header = flat > 0 && rows[flat - 1].kind === "header"
      virtualizerRef.current?.scrollToIndex(header ? flat - 1 : flat, {
        align: "start",
      })
    },
    [rows]
  )

  const stepProvider = useCallback(
    (step: number | "first" | "last") => {
      if (panes.length === 0) return
      const index = panes.findIndex((candidate) => candidate.key === browsed)
      const next =
        step === "first"
          ? 0
          : step === "last"
            ? panes.length - 1
            : Math.max(0, Math.min(panes.length - 1, index + step))
      if (next !== index) browseTo(panes[next].key)
    },
    [browseTo, browsed, panes]
  )

  const pick = useCallback(
    (value: string) => {
      const key = providerKeyOf(panes, value)
      if (key) rememberProvider(agentType, key)
      onSelect(value)
    },
    [agentType, onSelect, panes]
  )

  // Keep the chosen provider in sight in its own list.
  useEffect(() => {
    if (shownProviderIndex < 0) return
    revealWithin(
      providerViewportRef.current,
      document.getElementById(providerId(shownProviderIndex)),
      narrow ? "x" : "y"
    )
  }, [narrow, providerId, shownProviderIndex])

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Enter and the arrows belong to the IME while it composes (CJK input).
    if (ime.isComposing(event)) return
    const input = inputRef.current
    // Type-to-search from a row that took focus (a screen reader's cursor, a
    // click on a pane in a browser that focuses buttons).
    if (event.target !== input) {
      if (isPrintableKey(event)) {
        input?.focus()
        return
      }
    }
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl"
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp": {
        event.preventDefault()
        const step = event.key === "ArrowDown" ? 1 : -1
        if (pane === "providers") stepProvider(step)
        else moveActiveTo(activeIndex + step)
        break
      }
      case "Home":
      case "End": {
        event.preventDefault()
        const first = event.key === "Home"
        if (pane === "providers") stepProvider(first ? "first" : "last")
        else moveActiveTo(first ? 0 : optionCount - 1)
        break
      }
      case "ArrowLeft":
      case "ArrowRight": {
        // A query has a caret to move.
        if (searching) return
        event.preventDefault()
        // Toward the models (wide) / the next provider (narrow), whichever
        // way the line runs.
        const forward = (event.key === "ArrowRight") !== rtl
        if (narrow) stepProvider(forward ? 1 : -1)
        else setPane(forward ? "models" : "providers")
        break
      }
      case "Tab": {
        if (searching || narrow) return
        if (event.altKey || event.ctrlKey || event.metaKey) return
        // Into the other pane; from the last pane on, Tab leaves the picker
        // as usual.
        if (!event.shiftKey && pane === "providers") {
          event.preventDefault()
          setPane("models")
        } else if (event.shiftKey && pane === "models") {
          event.preventDefault()
          setPane("providers")
        }
        break
      }
      case "Enter": {
        if (pane === "providers") {
          event.preventDefault()
          setPane("models")
          break
        }
        const row = activeRow
        if (row && row.kind === "option") {
          event.preventDefault()
          pick(row.option.value)
        }
        break
      }
      default:
        break
    }
  }

  // A press on a provider keeps the keyboard where it was: the search box.
  const keepFocus = (event: MouseEvent<HTMLElement>) => event.preventDefault()
  const pressProvider = (key: string) => {
    if (searching) jumpTo(key)
    else {
      browseTo(key)
      setPane("providers")
    }
    if (pointerTypeRef.current !== "touch") {
      inputRef.current?.focus({ preventScroll: true })
    }
  }

  const largestPane = panes.reduce(
    (most, candidate) => Math.max(most, candidate.options.length),
    1
  )
  // One height for every provider and for the search results, so the panel
  // does not jump as they change.
  const paneHeight =
    Math.min(
      maxHeightRem,
      narrow
        ? largestPane * MODEL_ROW_REM
        : Math.max(panes.length * PROVIDER_ROW_REM, largestPane * MODEL_ROW_REM)
    ) * remPx

  const activeDescendant =
    pane === "providers"
      ? shownProviderIndex >= 0
        ? providerId(shownProviderIndex)
        : undefined
      : optionCount > 0
        ? optionId(activeIndex)
        : undefined

  const providerItems = panes.map((candidate, index) => {
    const label = candidate.label ?? other
    const count = counts.get(candidate.key) ?? 0
    const chosen = index === shownProviderIndex
    const keyboardHere = chosen && pane === "providers"
    const empty = searching && count === 0
    return (
      <button
        key={candidate.key}
        type="button"
        role="option"
        id={providerId(index)}
        aria-selected={chosen}
        aria-current={candidate.key === servingKey ? "true" : undefined}
        aria-label={
          searching
            ? t("providerMatches", { provider: label, count })
            : t("providerModels", { provider: label, count })
        }
        aria-disabled={empty || undefined}
        title={label}
        tabIndex={-1}
        data-provider={candidate.key}
        onPointerDown={(event) => {
          pointerTypeRef.current = event.pointerType
        }}
        onMouseDown={keepFocus}
        onClick={() => {
          if (!empty) pressProvider(candidate.key)
        }}
        className={cn(
          "flex items-center gap-1.5 text-start transition-colors",
          narrow
            ? "h-6 shrink-0 rounded-full border px-2.5 text-xs"
            : "w-full rounded-md px-2 py-1.5 text-sm",
          keyboardHere
            ? "bg-accent text-accent-foreground"
            : chosen
              ? narrow
                ? "border-transparent bg-accent/70 text-accent-foreground"
                : "bg-accent/60 font-medium"
              : "hover:bg-muted dark:hover:bg-muted/50",
          empty && "opacity-40"
        )}
      >
        <span className={cn("min-w-0", narrow ? "" : "flex-1 truncate")}>
          {label}
        </span>
        {candidate.key === servingKey ? (
          <span
            aria-hidden
            title={t("servesCurrent")}
            className="size-1.5 shrink-0 rounded-full bg-primary"
          />
        ) : null}
        <span
          aria-hidden
          className="shrink-0 text-xs text-muted-foreground tabular-nums"
        >
          {count}
        </span>
      </button>
    )
  })

  const providerList = (
    <div
      role="listbox"
      id={providerListId}
      aria-label={t("providers")}
      aria-orientation={narrow ? "horizontal" : "vertical"}
      className={cn(
        "flex",
        narrow ? "flex-row gap-1 px-2 py-1.5" : "flex-col gap-0.5 p-1"
      )}
    >
      {providerItems}
    </div>
  )

  const modelPane =
    optionCount === 0 ? (
      <div
        className="flex items-center justify-center px-3 text-center text-sm text-muted-foreground"
        style={{ height: paneHeight }}
      >
        {emptyLabel}
      </div>
    ) : (
      <ModelRows
        rows={rows}
        listId={modelListId}
        listAriaLabel={listAriaLabel}
        optionId={optionId}
        optionIndexByRow={optionIndexByRow}
        activeOptionIndex={activeIndex}
        activeFlatIndex={activeFlatIndex}
        showActive={pane === "models"}
        currentValue={currentValue}
        recommendedValue={recommendedValue}
        recommendedLabel={recommendedLabel}
        height={paneHeight}
        virtualizerRef={virtualizerRef}
        scrollAnchor={searching ? `search:${query}` : `browse:${browsed}`}
        rowTabIndex={-1}
        onRowMouseDown={keepFocus}
        onHover={(key) => {
          setActiveKey(key)
          if (!searching) setPane("models")
        }}
        onSelect={pick}
      />
    )

  return (
    <div
      ref={rootRef}
      data-slot="provider-model-picker"
      data-layout={narrow ? "narrow" : "wide"}
      className="flex min-h-0 min-w-0 flex-col"
      onKeyDown={handleKeyDown}
    >
      <div className="flex shrink-0 items-center gap-2 border-b px-2.5 py-2">
        <Search className="size-4 shrink-0 text-muted-foreground" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          autoFocus={autoFocus}
          spellCheck={false}
          autoComplete="off"
          role="combobox"
          aria-expanded
          aria-controls={pane === "providers" ? providerListId : modelListId}
          aria-activedescendant={activeDescendant}
          aria-label={searchAriaLabel}
          placeholder={searchPlaceholder}
          data-slot="model-search"
          onChange={(event) => {
            setQuery(event.target.value)
            setActiveKey(null)
            // The results are a model list: the keyboard goes there, and
            // stays there once the query is cleared.
            setPane("models")
          }}
          {...ime.props}
          className="w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
        />
      </div>
      {narrow ? (
        <>
          <ScrollArea
            x="scroll"
            y="hidden"
            onViewportRef={handleProviderViewport}
            className="shrink-0 border-b"
          >
            {providerList}
          </ScrollArea>
          {modelPane}
        </>
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1">
          <div
            className="flex w-[38%] max-w-48 min-w-32 shrink-0 flex-col border-e"
            style={{ height: paneHeight }}
          >
            <ScrollArea
              onViewportRef={handleProviderViewport}
              className="min-h-0 flex-1"
            >
              {providerList}
            </ScrollArea>
          </div>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {modelPane}
          </div>
        </div>
      )}
    </div>
  )
}
