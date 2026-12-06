/**
 * How each drag on the conversation tab strip ran, as one line in the app's
 * log (`[client-trace] tab-drag: …`, through `log_client_error`), so the
 * numbers of a drag in the real app can be read afterwards — not only those
 * of a test browser.
 *
 * From the drag's start to a second after its drop it records the frames
 * (how many came late, the longest gap between two), the pointer moves, how
 * many times the tab left the strip (`detach`), the strip's own work per
 * frame, and every call the page made meanwhile over
 * Tauri IPC (by command), over the network, and into web storage. They are
 * split into the drag itself and what followed the drop, with how the drag
 * ended, what the drop did, how long the drop's own work took and when the
 * next frame came.
 *
 * Cheap on purpose: a frame costs a timestamp and a compare; the counting
 * wrappers (`fetch`, which Tauri's IPC goes through, and `Storage`'s writes)
 * are in place only while a drag is being traced. One line per drag, never
 * one per frame.
 */

import { getShellTransport, isDesktop } from "@/lib/transport"

/** A gap between two frames longer than this counts as late. */
export const LATE_FRAME_MS = 20
/** How long after the drop the trace keeps watching. */
export const AFTER_DROP_MS = 1000
/** A drag still open after this long is written as it stands (it should
 *  never happen: every way a drag can end, ends it). */
const MAX_TRACE_MS = 120_000
/** At most this many lines a minute (drags are made by hand; this only
 *  guards against a loop). */
const MAX_LINES_PER_MINUTE = 30
const MAX_NAMES = 6

/** How a drag ended. */
export type TabDragEnd =
  /** Released (the normal end). */
  | "up"
  /** The browser cancelled the pointer. */
  | "cancel"
  | "escape"
  /** The window lost focus mid-drag. */
  | "blur"
  /** The page was hidden mid-drag. */
  | "hidden"
  /** The strip lost the pointer while the release was never seen. */
  | "lost-capture"
  /** A move arrived with the button already up: the release was missed. */
  | "released"
  /** A new press came while this one was still open. */
  | "stale"
  /** The strip went away. */
  | "unmount"
  /** Still not over when the trace gave up on it (`MAX_TRACE_MS`). */
  | "still-open"

/** What the drop did. */
export type TabDragResult =
  /** The strip's order (or a tab's pin or group) changed. */
  | "reorder"
  /** Handed to the tear-off handler, outside the window. */
  | "tear-off"
  /** Dropped on another split group or a view to split. */
  | "external"
  /** Nothing changed: back where it was. */
  | "back"

export interface TabDragTrace {
  /** A pointer move while dragging. */
  move(): void
  /** The tab left the strip (its card follows the pointer). */
  detach(): void
  /** One frame of the strip's own work, in ms. */
  work(ms: number): void
  /** The drag is over (before the drop's own work runs). */
  release(end: TabDragEnd): void
  /** The drop's own work is done: what it did, and how long it took. */
  dropped(result: TabDragResult, ms: number): void
}

type Sink = (line: string) => void

interface Counts {
  ipc: number
  net: number
  storage: number
  names: Map<string, number>
}

const newCounts = (): Counts => ({
  ipc: 0,
  net: 0,
  storage: 0,
  names: new Map(),
})

const now = () =>
  typeof performance !== "undefined" ? performance.now() : Date.now()

const raf = (cb: FrameRequestCallback): number | null =>
  typeof requestAnimationFrame === "function" ? requestAnimationFrame(cb) : null

// ── What the page calls while a drag is traced ─────────────────────────────

const active = new Set<Trace>()
let uninstall: (() => void) | null = null

/** The Tauri command an IPC `fetch` carries (`ipc://localhost/<cmd>` on
 *  macOS and Linux, `http://ipc.localhost/<cmd>` on Windows), or null for
 *  any other request. */
export function ipcCommandOf(input: unknown): string | null {
  let url: string
  if (typeof input === "string") url = input
  else if (input instanceof URL) url = input.href
  else if (
    input != null &&
    typeof (input as { url?: unknown }).url === "string"
  ) {
    url = (input as { url: string }).url
  } else return null
  let rest: string
  if (url.startsWith("ipc://localhost/")) {
    rest = url.slice("ipc://localhost/".length)
  } else if (/^https?:\/\/ipc\.localhost\//.test(url)) {
    rest = url.replace(/^https?:\/\/ipc\.localhost\//, "")
  } else return null
  const command = rest.split(/[?#]/)[0]
  try {
    return decodeURIComponent(command)
  } catch {
    return command
  }
}

function note(kind: "ipc" | "net" | "storage", name?: string) {
  for (const trace of active) trace.note(kind, name)
}

/** Count the page's calls while any trace is open. Each wrapper is put back
 *  only if it is still the one in place; one that something else has since
 *  wrapped stays, stops counting, and is left alone. */
function install(): () => void {
  let live = true
  const undo: Array<() => void> = []
  if (typeof window !== "undefined" && typeof window.fetch === "function") {
    const original = window.fetch
    const counting = function (
      input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> {
      if (live) {
        const command = ipcCommandOf(input)
        if (command != null) note("ipc", command)
        else note("net")
      }
      return original(input, init)
    }
    window.fetch = counting as typeof window.fetch
    undo.push(() => {
      if (window.fetch === counting) window.fetch = original
    })
  }
  if (typeof Storage !== "undefined") {
    const proto = Storage.prototype
    const setItem = proto.setItem
    const removeItem = proto.removeItem
    const countingSet = function (this: Storage, key: string, value: string) {
      if (live) note("storage")
      return setItem.call(this, key, value)
    }
    const countingRemove = function (this: Storage, key: string) {
      if (live) note("storage")
      return removeItem.call(this, key)
    }
    proto.setItem = countingSet
    proto.removeItem = countingRemove
    undo.push(() => {
      if (proto.setItem === countingSet) proto.setItem = setItem
      if (proto.removeItem === countingRemove) proto.removeItem = removeItem
    })
  }
  return () => {
    live = false
    for (const fn of undo) fn()
  }
}

function open(trace: Trace) {
  active.add(trace)
  if (!uninstall) uninstall = install()
}

function close(trace: Trace) {
  active.delete(trace)
  if (active.size === 0 && uninstall) {
    uninstall()
    uninstall = null
  }
}

// ── Where the line goes ─────────────────────────────────────────────────────

let sentInMinute = 0
let minuteStart = 0

/** The default sink: the line goes to the app's log (the window's own
 *  backend; in a browser, the server the page came from). */
export const logTabDragTraceLine: Sink = (line) => {
  try {
    void getShellTransport()
      .call("log_client_error", {
        report: { kind: "trace", scope: "tab-drag", message: line },
      })
      .catch(() => {})
  } catch {
    /* no backend to tell: the drag itself is unaffected */
  }
}

// Off in unit tests unless a test sets a sink (`setTabDragTraceSink`).
let sink: Sink | null =
  typeof process !== "undefined" && process.env.NODE_ENV === "test"
    ? null
    : logTabDragTraceLine

/** Where trace lines go (null: tracing off). Tests pass their own. */
export function setTabDragTraceSink(next: Sink | null): void {
  sink = next
  sentInMinute = 0
  minuteStart = 0
}

function emit(line: string) {
  const target = sink
  if (!target) return
  const t = Date.now()
  if (t - minuteStart >= 60_000) {
    minuteStart = t
    sentInMinute = 0
  }
  if (sentInMinute >= MAX_LINES_PER_MINUTE) return
  sentInMinute++
  target(line)
}

// ── One drag ────────────────────────────────────────────────────────────────

const ms = (value: number) => `${Math.round(value)}ms`
const ms1 = (value: number) => (Math.round(value * 10) / 10).toFixed(1)

function calls(counts: Counts): string {
  const base = `ipc=${counts.ipc} net=${counts.net} storage=${counts.storage}`
  if (counts.names.size === 0) return base
  const names = [...counts.names.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_NAMES)
    .map(([name, n]) => (n > 1 ? `${name}x${n}` : name))
  const more = counts.names.size - names.length
  return `${base} (${names.join(",")}${more > 0 ? `,+${more}` : ""})`
}

class Trace implements TabDragTrace {
  private readonly startedAt = now()
  private phase: "drag" | "after" | "done" = "drag"
  private lastFrame: number | null = null
  private frames = 0
  private late = 0
  private worst = 0
  private afterFrames = 0
  private afterLate = 0
  private afterWorst = 0
  private moves = 0
  private detaches = 0
  private workTotal = 0
  private workMax = 0
  private workFrames = 0
  private releasedAt = 0
  private dragMs = 0
  private end: TabDragEnd = "up"
  private result: TabDragResult = "back"
  private dropMs = 0
  private paintMs: number | null = null
  private readonly drag = newCounts()
  private readonly after = newCounts()
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly slots: number) {
    open(this)
    raf(this.tick)
  }

  private tick = (at: number) => {
    if (this.phase === "done") return
    const t = Number.isFinite(at) && at > 0 ? at : now()
    if (this.lastFrame != null) {
      const gap = t - this.lastFrame
      if (this.phase === "drag") {
        this.frames++
        if (gap > LATE_FRAME_MS) this.late++
        if (gap > this.worst) this.worst = gap
      } else {
        this.afterFrames++
        if (gap > LATE_FRAME_MS) this.afterLate++
        if (gap > this.afterWorst) this.afterWorst = gap
      }
    }
    if (this.phase === "drag" && t - this.startedAt > MAX_TRACE_MS) {
      this.release("still-open")
      this.close()
      return
    }
    if (this.phase === "after" && this.paintMs == null) {
      this.paintMs = Math.max(0, t - this.releasedAt)
    }
    this.lastFrame = t
    raf(this.tick)
  }

  note(kind: "ipc" | "net" | "storage", name?: string) {
    if (this.phase === "done") return
    const counts = this.phase === "drag" ? this.drag : this.after
    counts[kind]++
    if (kind === "ipc" && name) {
      counts.names.set(name, (counts.names.get(name) ?? 0) + 1)
    }
  }

  move() {
    if (this.phase === "drag") this.moves++
  }

  detach() {
    if (this.phase === "drag") this.detaches++
  }

  work(value: number) {
    if (this.phase !== "drag") return
    this.workFrames++
    this.workTotal += value
    if (value > this.workMax) this.workMax = value
  }

  release(end: TabDragEnd) {
    if (this.phase !== "drag") return
    this.end = end
    this.releasedAt = now()
    this.dragMs = this.releasedAt - this.startedAt
    this.phase = "after"
  }

  dropped(result: TabDragResult, value: number) {
    if (this.phase === "done" || this.timer != null) return
    if (this.phase === "drag") this.release("up")
    this.result = result
    this.dropMs = value
    this.timer = setTimeout(() => this.close(), AFTER_DROP_MS)
  }

  private close() {
    if (this.phase === "done") return
    this.phase = "done"
    close(this)
    emit(this.line())
  }

  /** The line, e.g. `end=up result=reorder slots=15 app detach=0 | drag
   *  1840ms …`. */
  line(): string {
    const work =
      this.workFrames > 0
        ? `${ms1(this.workTotal / this.workFrames)}/${ms1(this.workMax)}ms`
        : "-"
    return [
      `end=${this.end} result=${this.result} slots=${this.slots} ${
        isDesktop() ? "app" : "web"
      } detach=${this.detaches}`,
      `drag ${ms(this.dragMs)} frames=${this.frames} late=${this.late} worst=${ms(
        this.worst
      )} moves=${this.moves} work=${work} ${calls(this.drag)}`,
      `drop ${ms1(this.dropMs)}ms paint=${
        this.paintMs == null ? "-" : ms(this.paintMs)
      }`,
      `next ${AFTER_DROP_MS}ms frames=${this.afterFrames} late=${
        this.afterLate
      } worst=${ms(this.afterWorst)} ${calls(this.after)}`,
    ].join(" | ")
  }
}

/** Start tracing a drag (a no-op trace while tracing is off). */
export function startTabDragTrace(info: { slots: number }): TabDragTrace {
  if (!sink) return NO_TRACE
  return new Trace(info.slots)
}

const NO_TRACE: TabDragTrace = {
  move() {},
  detach() {},
  work() {},
  release() {},
  dropped() {},
}
