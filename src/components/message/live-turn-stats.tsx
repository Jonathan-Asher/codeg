"use client"

import { useEffect, useMemo, useState, type ReactNode } from "react"
import { useLocale, useTranslations } from "next-intl"
import type {
  LiveContentBlock,
  LiveMessage,
} from "@/contexts/acp-connections-context"
import { inferLiveToolName } from "@/lib/tool-call-normalization"
import { formatElapsedLabel } from "@/lib/format-elapsed"
import {
  countUnifiedDiffLineChanges,
  estimateChangedLineStats,
} from "@/lib/line-change-stats"
import { FilePenLine, Plane, Split, Timer } from "lucide-react"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { useTokenOutputSpeed } from "@/hooks/use-token-output-speed"
import { useOverlayHostHidden } from "@/components/ui/overlay-host-hidden"

interface LiveTurnStatsProps {
  /** The running turn; `null` once it has ended while `trailing` still has
   *  something to say (work the turn left running). */
  message: LiveMessage | null
  /** Drawn after the figures, at the row's end — the "N running" chip. */
  trailing?: ReactNode
<<<<<<< HEAD
  /** The turn is held open only for background work: the agent answered and
   *  is idle (`0` = task count unknown). The row opens with "Idle — N
   *  background tasks running", and the output speed goes, since nothing is
   *  streaming. `null` otherwise. */
  heldBackgroundTasks?: number | null
  /** "Fork from here" works mid-turn on this surface, from any FINISHED reply
   *  (see `forkWhileRunning` on `MessageListView`). The reply being written
   *  is the one exception, and it has no footer of its own until it settles,
   *  so this bar carries its fork button — greyed out, saying why. */
  forkInFlight?: boolean
=======
  /** Suspend the elapsed clock and token-speed sampler while the surface is
   *  hidden (background tab, covered workspace, or minimized window). */
  paused?: boolean
>>>>>>> upstream/main
}

interface LineChangeStats {
  additions: number
  deletions: number
}

interface LiveEditStats extends LineChangeStats {
  files: number
}

function formatCompactInt(n: number, formatter: Intl.NumberFormat): string {
  if (n < 1000) return String(n)
  return formatter.format(n)
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function parseInputObject(
  input: string | null
): Record<string, unknown> | null {
  if (!input) return null
  try {
    return asObject(JSON.parse(input))
  } catch {
    return null
  }
}

function unescapeInlineEscapes(text: string): string {
  return text
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "\t")
}

function looksLikeDiffPayload(input: string): boolean {
  const normalized = unescapeInlineEscapes(input)
  return (
    normalized.includes("*** Begin Patch") ||
    normalized.includes("*** Update File:") ||
    /^diff --git /m.test(normalized) ||
    (/^--- .+/m.test(normalized) && /^\+\+\+ .+/m.test(normalized)) ||
    /^@@ /m.test(normalized)
  )
}

function extractPatchText(
  rawInput: string | null,
  parsed: Record<string, unknown> | null
): string | null {
  if (!rawInput) return null
  if (looksLikeDiffPayload(rawInput)) return unescapeInlineEscapes(rawInput)
  if (!parsed) return null

  const candidates = [
    parsed.patch,
    parsed.diff,
    parsed.unified_diff,
    parsed.unifiedDiff,
    parsed.command,
    parsed.input,
    parsed.arguments,
    parsed.payload,
  ]

  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue
    if (looksLikeDiffPayload(candidate)) return unescapeInlineEscapes(candidate)
  }

  return null
}

function addPathIfValid(paths: Set<string>, value: unknown): void {
  if (typeof value !== "string") return
  const path = value.trim()
  if (!path) return
  paths.add(path)
}

function collectParsedPaths(
  parsed: Record<string, unknown> | null
): Set<string> {
  const paths = new Set<string>()
  if (!parsed) return paths

  addPathIfValid(
    paths,
    parsed.file_path ?? parsed.filePath ?? parsed.path ?? parsed.notebook_path
  )

  const changes = asObject(parsed.changes)
  if (changes) {
    for (const path of Object.keys(changes)) {
      addPathIfValid(paths, path)
    }
  }

  return paths
}

function parseApplyPatchStats(patch: string): {
  files: Set<string>
  additions: number
  deletions: number
} {
  const files = new Set<string>()
  let additions = 0
  let deletions = 0

  for (const line of patch.split("\n")) {
    if (line.startsWith("*** Add File: ")) {
      addPathIfValid(files, line.slice(14))
      continue
    }
    if (line.startsWith("*** Update File: ")) {
      addPathIfValid(files, line.slice(17))
      continue
    }
    if (line.startsWith("*** Delete File: ")) {
      addPathIfValid(files, line.slice(17))
      continue
    }
    if (line.startsWith("+++ ")) {
      const normalized = line.slice(4).replace(/^b\//, "").trim()
      if (normalized && normalized !== "/dev/null") {
        files.add(normalized)
      }
      continue
    }
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1
    if (line.startsWith("-") && !line.startsWith("---")) deletions += 1
  }

  return { files, additions, deletions }
}

function extractEditStats(parsed: Record<string, unknown>): LineChangeStats {
  const changes = asObject(parsed.changes)
  if (changes) {
    let additions = 0
    let deletions = 0

    for (const change of Object.values(changes)) {
      const record = asObject(change)
      if (!record) continue

      const unifiedDiff =
        (typeof record.unifiedDiff === "string" && record.unifiedDiff) ||
        (typeof record.unified_diff === "string" && record.unified_diff) ||
        null

      if (unifiedDiff) {
        const stats = countUnifiedDiffLineChanges(unifiedDiff)
        additions += stats.additions
        deletions += stats.deletions
        continue
      }

      const oldString =
        (typeof record.oldText === "string" && record.oldText) ||
        (typeof record.old_string === "string" && record.old_string) ||
        ""
      const newString =
        (typeof record.newText === "string" && record.newText) ||
        (typeof record.new_string === "string" && record.new_string) ||
        ""

      const estimated = estimateChangedLineStats(oldString, newString)
      additions += estimated.additions
      deletions += estimated.deletions
    }

    return { additions, deletions }
  }

  const oldString =
    (typeof parsed.old_string === "string" && parsed.old_string) ||
    (typeof parsed.oldText === "string" && parsed.oldText) ||
    ""
  const newString =
    (typeof parsed.new_string === "string" && parsed.new_string) ||
    (typeof parsed.newText === "string" && parsed.newText) ||
    ""

  return estimateChangedLineStats(oldString, newString)
}

function extractWriteStats(parsed: Record<string, unknown>): LineChangeStats {
  const content =
    (typeof parsed.content === "string" && parsed.content) ||
    (typeof parsed.new_source === "string" && parsed.new_source) ||
    ""

  const additions = content.length === 0 ? 0 : content.split("\n").length
  return { additions, deletions: 0 }
}

interface BlockEditContribution {
  files: string[]
  additions: number
  deletions: number
}

// Parsing a tool call's `raw_input` (JSON.parse + diff line counting) is the
// expensive part of the live edit stats, and it re-runs on every streaming
// token because the `message` reference changes each token. A completed
// tool_call block keeps a stable reference across tokens (the reducer rebuilds
// only the block that changed — see acp-connections-context), so cache each
// block's contribution keyed on the block object. Only the block currently
// being updated re-parses; the rest are O(1) lookups. Keying on the block ref
// is sound because a block's ref changes iff its content changes, and the
// WeakMap lets dropped blocks be collected.
const blockEditContributionCache = new WeakMap<
  LiveContentBlock,
  BlockEditContribution | null
>()

function computeBlockEditContribution(
  block: LiveContentBlock
): BlockEditContribution | null {
  if (block.type !== "tool_call") return null
  const toolName = inferLiveToolName({
    title: block.info.title,
    kind: block.info.kind,
    rawInput: block.info.raw_input,
    meta: block.info.meta,
  })
  if (toolName !== "edit" && toolName !== "write" && toolName !== "apply_patch")
    return null

  const files = new Set<string>()
  let additions = 0
  let deletions = 0

  const parsed = parseInputObject(block.info.raw_input)
  for (const path of collectParsedPaths(parsed)) files.add(path)

  if (toolName === "apply_patch") {
    const patch = extractPatchText(block.info.raw_input, parsed)
    if (patch) {
      const stats = parseApplyPatchStats(patch)
      for (const path of stats.files) files.add(path)
      additions += stats.additions
      deletions += stats.deletions
    }
  } else if (parsed) {
    const stats =
      toolName === "edit" ? extractEditStats(parsed) : extractWriteStats(parsed)
    additions += stats.additions
    deletions += stats.deletions
  }

  return { files: [...files], additions, deletions }
}

function blockEditContribution(
  block: LiveContentBlock
): BlockEditContribution | null {
  const cached = blockEditContributionCache.get(block)
  if (cached !== undefined) return cached
  const contribution = computeBlockEditContribution(block)
  blockEditContributionCache.set(block, contribution)
  return contribution
}

export function extractLiveEditStats(message: LiveMessage): LiveEditStats {
  const files = new Set<string>()
  let additions = 0
  let deletions = 0

  for (const block of message.content) {
    const contribution = blockEditContribution(block)
    if (!contribution) continue
    for (const path of contribution.files) files.add(path)
    additions += contribution.additions
    deletions += contribution.deletions
  }

  return { files: files.size, additions, deletions }
}

/**
 * The live activity row above the composer: the running turn's figures — how
 * long the turn has run, the files it has changed and how fast it is writing —
 * then whatever `trailing` adds (the "N running" chip), which can outlast the
 * turn. That the agent is at work, and at what — thinking, running a step,
 * writing — the transcript's own timeline says ("Working" on the reply's
 * header, a shimmer on the step, a turning ring at the foot of its rail), so
 * this row carries neither a word for it nor a pulsing mark. The one word it
 * does carry is for a turn held open only for background work, which the
 * timeline does not show as work: "Idle — N background tasks running".
 *
 * Narrow, the row sheds the edit figures first, then the speed; the time and
 * the trailing chip stay.
 */
export function LiveTurnStats({
  message,
  trailing,
<<<<<<< HEAD
  heldBackgroundTasks = null,
  forkInFlight = false,
}: LiveTurnStatsProps) {
  const t = useTranslations("Folder.chat.liveTurnStats")
  const tList = useTranslations("Folder.chat.messageList")
=======
  paused = false,
}: LiveTurnStatsProps) {
>>>>>>> upstream/main
  return (
    // Squeezed (a tall card docked under a short window leaves the message
    // list less than this row), the row gives way and clips instead of
    // spilling onto the card. With room to spare it keeps its full height:
    // only a shortfall shrinks a flex item.
    <div className="@container/turnstats min-h-0 overflow-clip">
      <div className="flex min-h-8 flex-wrap items-center justify-center gap-x-3 gap-y-1 px-4 py-1 text-xs leading-none text-muted-foreground">
        {/* Keyed by its turn: a turn that starts while the last one's figures
            are still on screen gets figures of its own, its clock from zero. */}
        {message && (
<<<<<<< HEAD
          <LiveTurnFigures
            key={message.id}
            message={message}
            heldBackgroundTasks={heldBackgroundTasks}
          />
=======
          <LiveTurnFigures key={message.id} message={message} paused={paused} />
>>>>>>> upstream/main
        )}
        {message && trailing ? (
          <span className="text-border leading-none">|</span>
        ) : null}
        {trailing}
        {message && forkInFlight && (
          <>
            <span className="text-border leading-none">|</span>
            <TooltipProvider delayDuration={150}>
              <Tooltip>
                <TooltipTrigger asChild>
                  {/* `aria-disabled`, not `disabled`, as on every reply's
                      fork button: a disabled element gets no pointer
                      events, and the tooltip is the whole point. */}
                  <button
                    type="button"
                    aria-disabled="true"
                    aria-label={tList("forkFromHere")}
                    className="inline-flex h-5 w-5 cursor-not-allowed items-center justify-center rounded-full opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Split aria-hidden="true" className="h-3 w-3" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top">{t("forkInFlight")}</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </>
        )}
      </div>
    </div>
  )
}

function LiveTurnFigures({
  message,
<<<<<<< HEAD
  heldBackgroundTasks,
}: {
  message: LiveMessage
  heldBackgroundTasks: number | null
}) {
  const locale = useLocale()
  const t = useTranslations("Folder.chat.liveTurnStats")
  const tConn = useTranslations("Folder.statusBar.connection")
  const held = heldBackgroundTasks != null
  const [elapsed, setElapsed] = useState(() => Date.now() - message.startedAt)
  const editStats = useMemo(() => extractLiveEditStats(message), [message])
  // A background tab's figures stop re-rendering — each tick of the clock
  // and the rate was a render of a row nobody reads — and catch up the
  // moment the tab shows.
  const offscreen = useOverlayHostHidden()
  const tps = useTokenOutputSpeed(message, offscreen)
=======
  paused,
}: {
  message: LiveMessage
  paused: boolean
}) {
  const locale = useLocale()
  const t = useTranslations("Folder.chat.liveTurnStats")
  const [elapsedSeconds, setElapsedSeconds] = useState(() =>
    Math.max(0, Math.floor((Date.now() - message.startedAt) / 1_000))
  )
  const editStats = useMemo(() => extractLiveEditStats(message), [message])
  const tps = useTokenOutputSpeed(message, paused)
>>>>>>> upstream/main
  const compactNumberFormatter = useMemo(
    () =>
      new Intl.NumberFormat(locale, {
        notation: "compact",
        maximumFractionDigits: 1,
      }),
    [locale]
  )

  useEffect(() => {
<<<<<<< HEAD
    if (offscreen) return
    const tick = () => setElapsed(Date.now() - message.startedAt)
    // Shown again: the clock is right on the next task, not a second later.
    const now = setTimeout(tick, 0)
    const timer = setInterval(tick, 1_000)
    return () => {
      clearTimeout(now)
      clearInterval(timer)
    }
  }, [message.startedAt, offscreen])
=======
    if (paused) return
    const tick = () => {
      setElapsedSeconds(
        Math.max(0, Math.floor((Date.now() - message.startedAt) / 1_000))
      )
    }
    const resumeTimer = setTimeout(tick, 0)
    const timer = setInterval(tick, 1_000)
    return () => {
      clearTimeout(resumeTimer)
      clearInterval(timer)
    }
  }, [message.startedAt, paused])
>>>>>>> upstream/main

  const elapsedLabel = formatElapsedLabel(elapsedSeconds * 1_000, t)

  return (
    <>
      {held && (
        <>
          <span data-testid="live-turn-held">
            {tConn("idleBackground", { count: heldBackgroundTasks })}
          </span>
          <span className="text-border leading-none">|</span>
        </>
      )}
      <span className="inline-flex items-center gap-1 leading-none">
        <Timer className="h-3 w-3 shrink-0" />
        {elapsedLabel}
      </span>
      {editStats.files > 0 && (
        <>
          <span className="hidden text-border leading-none @[24rem]/turnstats:inline">
            |
          </span>
          <span className="hidden items-center gap-1 leading-none @[24rem]/turnstats:inline-flex">
            <FilePenLine className="h-3 w-3 shrink-0" />
            {editStats.files}F +
            {formatCompactInt(editStats.additions, compactNumberFormatter)}/-
            {formatCompactInt(editStats.deletions, compactNumberFormatter)}
          </span>
        </>
      )}
      {tps != null && !held && (
        <>
          <span className="hidden text-border leading-none @[30rem]/turnstats:inline">
            |
          </span>
          {/* `tabular-nums` so the digits stop shimmering as the rate moves. */}
          <span
            className="hidden items-center gap-1 leading-none tabular-nums @[30rem]/turnstats:inline-flex"
            title={t("outputSpeedTooltip")}
          >
            {/* Name hangs off the icon, matching `ComposerContextUsage` —
                  `aria-label` on the bare wrapper span carries no role and
                  isn't reliably exposed. */}
            <Plane
              aria-label={t("outputSpeedAria")}
              className="h-3 w-3 shrink-0"
            />
            {tps.toFixed(1)} tok/s
          </span>
        </>
      )}
    </>
  )
}
