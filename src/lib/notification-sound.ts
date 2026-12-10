"use client"

/**
 * Audible cues for agent events.
 *
 * Same trigger catalogue as the chat-channel Events tab — the events a user
 * already configures for IM/webhook pushes also drive a local sound, chosen
 * per event in Settings → General (`notification-sound-settings.tsx`).
 *
 * Tones are synthesized with the Web Audio API instead of shipping audio
 * files: no binary assets, no asset-path/CSP differences between the Tauri
 * webview, the static web build and a remote-workspace window, and each cue
 * stays a few hundred bytes of oscillator envelope.
 */

import type { EventEnvelope } from "./types"
import {
  getNotificationSoundPrefs,
  resetNotificationSoundPrefsCacheForTests,
  subscribeNotificationSoundPrefs,
  type SoundEventId,
  type SoundToneId,
} from "./notification-sound-prefs"

/**
 * Per-event cooldown. Collapses a burst of the same event (several agents
 * finishing at once) into one cue. Deliberately short: two genuinely separate
 * gates a few seconds apart should each ring. Nothing is lost when a cue is
 * dropped — the event still lands in the UI; only the sound is skipped.
 */
const PER_EVENT_COOLDOWN_MS = 1500

/**
 * Floor between any two cues, regardless of event. Keeps back-to-back events
 * (a failing turn emits `error` and then `turn_complete`) from stacking two
 * tones into a chord. First one wins.
 */
const GLOBAL_MIN_GAP_MS = 250

interface ToneStep {
  /** Hz. */
  freq: number
  /** Seconds after the cue starts. */
  at: number
  /** Seconds; the note's full attack+decay. */
  duration: number
  type: OscillatorType
  /** Relative level, scaled by the user's volume. */
  level: number
}

/**
 * Voicings for the built-in tones. Kept as plain data so the set can grow
 * without touching the player. `none` has no entry — it is the "silent"
 * sentinel and never reaches the player.
 */
const TONE_STEPS: Record<Exclude<SoundToneId, "none">, ToneStep[]> = {
  // Two rising notes (A5 → E6) — the "finished, come look" cue.
  chime: [
    { freq: 880, at: 0, duration: 0.16, type: "sine", level: 1 },
    { freq: 1318.5, at: 0.1, duration: 0.3, type: "sine", level: 0.9 },
  ],
  // Single bell: C6 with a quiet octave above it for a metallic edge.
  ding: [
    { freq: 1046.5, at: 0, duration: 0.42, type: "sine", level: 1 },
    { freq: 2093, at: 0, duration: 0.22, type: "sine", level: 0.22 },
  ],
  // Short and unobtrusive.
  blip: [{ freq: 784, at: 0, duration: 0.1, type: "triangle", level: 0.9 }],
  pop: [{ freq: 660, at: 0, duration: 0.07, type: "sine", level: 0.9 }],
  // Three repeats — reads as "you are blocking something".
  alert: [
    { freq: 988, at: 0, duration: 0.09, type: "triangle", level: 0.75 },
    { freq: 988, at: 0.14, duration: 0.09, type: "triangle", level: 0.75 },
    { freq: 988, at: 0.28, duration: 0.14, type: "triangle", level: 0.75 },
  ],
  // Two falling notes (D5 → G4) — the conventional "something went wrong".
  descend: [
    { freq: 587.3, at: 0, duration: 0.16, type: "sine", level: 1 },
    { freq: 392, at: 0.12, duration: 0.34, type: "sine", level: 0.9 },
  ],
}

// ── Audio context ──
//
// Autoplay policy: a page may only open audio output from inside a user
// gesture — but only the first time. Once a gesture has started a context,
// codeg's webview lets that same context `resume()` later without one;
// read-aloud's natural voice relies on the same rule (`bindAudioUnlock` in
// `read-aloud/player.ts` unlocks on the first click, parks the context, and
// replies read automatically resume it later).
//
// Between cues the context is parked (suspended). A running context plays
// silence non-stop, and on macOS that silent stream pins the output device
// to a tiny IO buffer: the speakers crackle, coreaudiod stays busy and the
// machine can't idle-sleep. So output is open only while a cue plays, plus a
// short grace period that lets back-to-back cues share one start.
//
// That splits callers by whether output has ever been unlocked:
//
//   - Before the first unlock, an event cue is dropped and the gesture
//     listeners armed. A blocked `resume()` does not fail fast, it stays
//     pending until the user's next click — and `currentTime` is frozen
//     meanwhile, so anything scheduled would fire *then*, minutes late and
//     attached to an unrelated action. `previewTone` is the exception: it
//     runs INSIDE a gesture (the Settings buttons), which is exactly what
//     allows the context to start.
//   - After it, a cue resumes the parked context and plays once it runs. A
//     cue whose output doesn't start within `CUE_START_TIMEOUT_MS` is dropped,
//     never queued.

type AudioContextCtor = new () => AudioContext

/**
 * Output stays open this long after the last note ends, so back-to-back cues
 * share one start instead of thrashing the device.
 */
const PARK_GRACE_MS = 1500

/**
 * How long a cue waits for parked output to start. A chime later than this no
 * longer reads as belonging to its event, so it is dropped instead.
 */
const CUE_START_TIMEOUT_MS = 1000

let context: AudioContext | null = null
/** Detach handle while gesture listeners are armed; null when they are not. */
let unlockDetach: (() => void) | null = null
/** A gesture has opened this context's output, so it may resume without one. */
let unlocked = false
/** We suspended the context (or asked to) and have not resumed it since. */
let parked = false
/** The suspend still in flight, so a resume can wait for it to land first. */
let parking: Promise<void> | null = null
let parkTimer: ReturnType<typeof setTimeout> | null = null
/** A cue waiting for parked output to start. One at a time: first one wins. */
let pendingCue: {
  prepared: PreparedTone
  timer: ReturnType<typeof setTimeout>
} | null = null
/** Wall-clock time by which every scheduled note should have ended. */
let notesEndAt = 0

function audioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null
  const w = window as unknown as {
    AudioContext?: AudioContextCtor
    webkitAudioContext?: AudioContextCtor
  }
  return w.AudioContext ?? w.webkitAudioContext ?? null
}

function getAudioContext(): AudioContext | null {
  if (context) return context
  const Ctor = audioContextCtor()
  if (!Ctor) return null
  let ctx: AudioContext
  try {
    ctx = new Ctor()
  } catch {
    return null
  }
  context = ctx
  watchOutputState(ctx)
  // A permissive engine (or construction inside a gesture) starts it running
  // straight away. Whoever asked for it schedules a cue next; if not, it is
  // parked after the grace period like any idle output.
  if (ctx.state === "running") {
    unlocked = true
    scheduleParking()
  }
  return ctx
}

/**
 * Follow the context's output state. Whatever opened it, it never stays open
 * with nothing to play; whatever closed it, nothing scheduled survives to play
 * late.
 *
 * It deliberately does NOT re-arm the gesture listeners when output closes:
 * most closes are our own parking, and arming then would let the next click
 * reopen output for nothing. A cue that finds output won't reopen arms them
 * itself (`onCueStartTimeout`).
 */
function watchOutputState(ctx: AudioContext): void {
  ctx.addEventListener("statechange", () => {
    if (ctx !== context) return
    if (ctx.state === "running") {
      unlocked = true
      disarmUnlock()
      flushPendingCue()
      if (!pendingCue && scheduledNotes.size === 0) scheduleParking()
      return
    }
    // Parked by us, or closed by the engine (a call, system sleep).
    // `currentTime` freezes, so a half-played cue would otherwise finish on
    // resume, long after the turn it belonged to.
    cancelScheduledCues()
  })
}

/**
 * Open output, after any park still in flight has landed — a suspend that
 * completes after the resume would close output under the cue. Resumes
 * synchronously when nothing is in flight, so a gesture caller stays inside
 * its gesture.
 */
function wake(ctx: AudioContext): Promise<void> {
  if (parking) {
    return parking.then(() => {
      parked = false
      return ctx.resume()
    })
  }
  parked = false
  return ctx.resume()
}

/** Suspend output now. */
function parkNow(): void {
  clearParkTimer()
  const ctx = context
  if (!ctx || ctx.state === "closed") return
  if (parked && ctx.state !== "running") return
  parked = true
  const done = ctx.suspend().then(
    () => {},
    () => {}
  )
  parking = done
  void done.then(() => {
    if (parking === done) parking = null
  })
}

/** Suspend output unless a cue is waiting on it or still playing. */
function parkIfIdle(): void {
  if (pendingCue || scheduledNotes.size > 0) return
  parkNow()
}

function clearParkTimer(): void {
  if (parkTimer === null) return
  clearTimeout(parkTimer)
  parkTimer = null
}

/** Park output once it has been idle for `delayMs`; replaces any earlier timer. */
function scheduleParking(delayMs = PARK_GRACE_MS): void {
  clearParkTimer()
  parkTimer = setTimeout(() => {
    parkTimer = null
    if (scheduledNotes.size > 0) {
      // Each note's `onended` normally gets here first. One still listed this
      // far past its end never sent it: give up on it rather than hold output
      // open for it forever.
      const overdueIn = notesEndAt + PARK_GRACE_MS - Date.now()
      if (overdueIn > 0) {
        scheduleParking(overdueIn)
        return
      }
      cancelScheduledCues()
    }
    parkIfIdle()
  }, delayMs)
}

function disarmUnlock(): void {
  unlockDetach?.()
  unlockDetach = null
}

/**
 * Wait for a user gesture and use it to unlock audio output, then park it
 * again straight away (unless a cue is waiting on it) — unlocking is all the
 * gesture was for. Leaving it running here is what used to keep a silent
 * stream open for the window's lifetime.
 *
 * The listeners are deliberately NOT `{ once: true }` and are removed only
 * once the context reports `running`. A `resume()` that rejects or quietly
 * does nothing (WebKit, a gesture the engine doesn't count) must leave the
 * next gesture free to retry — a one-shot listener would burn the unlock on
 * the first failed attempt and leave the window permanently silent.
 *
 * The context is created inside the handler rather than beforehand: on WebKit
 * constructing it within a gesture is itself the unlock, and a user who never
 * enables sounds never pays for an audio thread.
 */
function armUnlockOnGesture(): void {
  if (unlockDetach || typeof window === "undefined") return

  const onGesture = () => {
    const ctx = getAudioContext()
    // No Web Audio at all — nothing left to wait for.
    if (!ctx) {
      disarmUnlock()
      return
    }
    void wake(ctx).then(
      () => {
        if (ctx.state !== "running") return
        disarmUnlock()
        parkIfIdle()
      },
      () => {}
    )
  }

  const types = ["pointerdown", "keydown", "touchstart"] as const
  for (const type of types) {
    window.addEventListener(type, onGesture, { passive: true })
  }
  unlockDetach = () => {
    for (const type of types) {
      window.removeEventListener(type, onGesture)
    }
  }
}

/** Sounds switched off: drop whatever is waiting or playing, park output. */
function releaseOutput(): void {
  disarmUnlock()
  dropPendingCue()
  cancelScheduledCues()
  parkNow()
}

/**
 * Start watching for the gesture that unlocks audio output, so the user's
 * ordinary first click in the workspace unlocks it *before* an agent event
 * needs it. Without this the session's first cue is lost on engines that
 * require a gesture (the Settings preview cannot help — Settings is a separate
 * window, with its own audio context).
 *
 * Re-evaluated whenever the preferences change, so switching sounds on
 * mid-session arms it too, and switching them off parks output at once (not
 * closed: the critical-session alert shares this context and keeps its unlock).
 * Returns a teardown for the caller's effect.
 */
export function primeNotificationSoundOutput(): () => void {
  const sync = () => {
    if (getNotificationSoundPrefs().enabled) {
      if (!unlocked) armUnlockOnGesture()
    } else {
      releaseOutput()
    }
  }
  sync()
  return subscribeNotificationSoundPrefs(sync)
}

// ── Playback ──

interface PreparedTone {
  ctx: AudioContext
  steps: ToneStep[]
  level: number
}

/** Resolve a tone request to everything needed to schedule it, or null. */
function prepareTone(tone: SoundToneId, volume: number): PreparedTone | null {
  if (tone === "none") return null
  const steps = TONE_STEPS[tone]
  if (!steps) return null
  const level = Math.min(1, Math.max(0, volume))
  if (level <= 0) return null
  const ctx = getAudioContext()
  if (!ctx) return null
  return { ctx, steps, level }
}

/**
 * Notes scheduled but not yet finished. Tracked so output is parked only once
 * the last one has played out, and so `cancelScheduledCues` can silence a cue
 * that output closure interrupted.
 */
const scheduledNotes = new Set<{
  oscillator: OscillatorNode
  gain: GainNode
}>()

type ScheduledNote = typeof scheduledNotes extends Set<infer T> ? T : never

function retireNote(note: ScheduledNote): void {
  scheduledNotes.delete(note)
  try {
    note.oscillator.disconnect()
    note.gain.disconnect()
  } catch {
    /* already torn down */
  }
}

/** Silence every note still in flight. Idempotent. */
function cancelScheduledCues(): void {
  for (const note of [...scheduledNotes]) {
    note.oscillator.onended = null
    try {
      // Disconnecting is what actually guarantees silence — a stop() time on
      // a frozen clock may never be reached.
      note.oscillator.stop()
    } catch {
      /* never started, or already stopped */
    }
    retireNote(note)
  }
}

/** Schedule one tone's oscillators on a context that is already running. */
function scheduleTone({ ctx, steps, level }: PreparedTone): boolean {
  try {
    const start = ctx.currentTime
    let end = 0
    for (const step of steps) {
      const oscillator = ctx.createOscillator()
      const gain = ctx.createGain()
      oscillator.type = step.type
      oscillator.frequency.value = step.freq

      const from = start + step.at
      const to = from + step.duration
      const peak = Math.max(0.0001, level * step.level * 0.3)
      // Ramp in over a few ms — a step from 0 to peak clicks.
      gain.gain.setValueAtTime(0.0001, from)
      gain.gain.linearRampToValueAtTime(peak, from + 0.008)
      gain.gain.exponentialRampToValueAtTime(0.0001, to)

      oscillator.connect(gain)
      gain.connect(ctx.destination)
      oscillator.start(from)
      oscillator.stop(to + 0.02)
      end = Math.max(end, step.at + step.duration + 0.02)

      const note = { oscillator, gain }
      scheduledNotes.add(note)
      oscillator.onended = () => {
        retireNote(note)
        // The last note out starts the grace period that parks output.
        if (scheduledNotes.size === 0) scheduleParking()
      }
    }
    notesEndAt = Math.max(notesEndAt, Date.now() + end * 1000)
    // Backstop for a note whose `onended` never arrives (see scheduleParking).
    scheduleParking(end * 1000 + PARK_GRACE_MS)
    return true
  } catch {
    scheduleParking()
    return false
  }
}

/**
 * Play `prepared` now if output is open, else reopen it and play once it runs.
 * Returns false when the cue is dropped outright.
 */
function startCue(prepared: PreparedTone): boolean {
  const { ctx } = prepared
  if (ctx.state === "running" && !parked) return scheduleTone(prepared)
  // A cue already waiting for output wins; two would land as a chord.
  if (pendingCue) return false
  pendingCue = {
    prepared,
    timer: setTimeout(onCueStartTimeout, CUE_START_TIMEOUT_MS),
  }
  void wake(ctx).then(flushPendingCue, () => {})
  return true
}

/** Play the waiting cue if its output has started. */
function flushPendingCue(): void {
  const cue = pendingCue
  if (!cue || parked || cue.prepared.ctx.state !== "running") return
  pendingCue = null
  clearTimeout(cue.timer)
  scheduleTone(cue.prepared)
}

function dropPendingCue(): void {
  if (!pendingCue) return
  clearTimeout(pendingCue.timer)
  pendingCue = null
}

/**
 * The waiting cue's output didn't start in time. Drop the cue — a late chime
 * would belong to nothing — and park again so a resume that lands later can't
 * leave output open. If output still isn't running, resuming evidently needs a
 * fresh gesture after all: stop trying from events and let the next click
 * unlock it (that handler parks it again at once).
 */
function onCueStartTimeout(): void {
  pendingCue = null
  if (context && context.state !== "running") {
    unlocked = false
    armUnlockOnGesture()
  }
  parkIfIdle()
}

/**
 * Play a tone from a user gesture — the Settings preview buttons.
 *
 * Unlike an event cue this may start a context that was never unlocked: the
 * click that got us here is what allows output to open, so the resume lands
 * within a frame or two. Returns false only when there is nothing to play (no
 * Web Audio, `none`, or zero volume).
 */
export function previewTone(tone: SoundToneId, volume: number): boolean {
  const prepared = prepareTone(tone, volume)
  if (!prepared) return false
  // Keep listening in case the engine doesn't count this gesture.
  if (!unlocked) armUnlockOnGesture()
  startCue(prepared)
  return true
}

// ── Event → cue ──

/**
 * Which sound event (if any) an ACP envelope stands for. Mirrors the
 * backend's `parse_acp_event` so the Settings rows mean the same thing here
 * as they do for channel pushes — including the `end_turn` gate, which keeps
 * intermediate turn completions (cancelled, refusal, …) silent.
 */
export function soundEventIdForEnvelope(e: EventEnvelope): SoundEventId | null {
  switch (e.type) {
    case "turn_complete":
      return e.stop_reason === "end_turn" ? "turn_complete" : null
    case "permission_request":
      return "permission_request"
    case "question_request":
      return "question_request"
    case "error":
      return "error"
    case "user_prompt_sent":
      return "user_prompt_sent"
    default:
      return null
  }
}

// ── Gating ──

const lastPlayedAt = new Map<SoundEventId, number>()
let lastAnyPlayedAt = 0
let suppressDepth = 0

/**
 * Run `fn` with event cues muted. Used for snapshot replay: catching up on a
 * gap after a reconnect re-delivers events that already happened, and history
 * should not make noise.
 */
export function withEventSoundsSuppressed<T>(fn: () => T): T {
  suppressDepth += 1
  try {
    return fn()
  } finally {
    suppressDepth -= 1
  }
}

/** Whether the window is currently focused; used by the background-only gate. */
function windowFocused(): boolean {
  if (typeof document === "undefined") return false
  return typeof document.hasFocus === "function" ? document.hasFocus() : true
}

/**
 * Play the cue configured for `envelope`, if any. Safe to call for every ACP
 * event: non-cue events, a disabled master switch and `none` tones all return
 * false without touching the audio device.
 */
export function playEventSound(envelope: EventEnvelope): boolean {
  if (suppressDepth > 0) return false
  const eventId = soundEventIdForEnvelope(envelope)
  if (!eventId) return false

  // Memoized in the prefs module and invalidated on write, so this stays a
  // map lookup on the hot ACP event path rather than a JSON parse per event.
  const settings = getNotificationSoundPrefs()
  if (!settings.enabled) return false
  const tone = settings.tones[eventId]
  if (!tone || tone === "none") return false
  if (settings.onlyWhenUnfocused && windowFocused()) return false

  const now = Date.now()
  const last = lastPlayedAt.get(eventId)
  if (last !== undefined && now - last < PER_EVENT_COOLDOWN_MS) return false
  if (now - lastAnyPlayedAt < GLOBAL_MIN_GAP_MS) return false

  const prepared = prepareTone(tone, settings.volume)
  if (!prepared) return false

  // Output has not been unlocked yet (autoplay policy). Resuming now would
  // leave a cue pending against a frozen clock that fires on the user's next
  // click — long after the turn it belongs to. Wait for a gesture instead, and
  // report "not played" so no cooldown is spent on a sound nobody heard.
  if (!unlocked) {
    armUnlockOnGesture()
    return false
  }

  if (!startCue(prepared)) return false
  lastPlayedAt.set(eventId, now)
  lastAnyPlayedAt = now
  return true
}

/**
 * Play the critical session alert's tone (the triple-beep `alert`) at the
 * user's volume. Gated by the critical sessions' own sound switch, which the
 * caller checks — not by the event-sound master switch, which is off by
 * default and is about ordinary events.
 */
export function playCriticalAlertSound(): boolean {
  if (suppressDepth > 0) return false
  const prepared = prepareTone("alert", getNotificationSoundPrefs().volume)
  if (!prepared) return false
  if (!unlocked) {
    armUnlockOnGesture()
    return false
  }
  return startCue(prepared)
}

/** Test seam: drop the cached preferences, the cooldown history and output. */
export function resetNotificationSoundStateForTests(): void {
  resetNotificationSoundPrefsCacheForTests()
  lastPlayedAt.clear()
  lastAnyPlayedAt = 0
  suppressDepth = 0
  disarmUnlock()
  dropPendingCue()
  clearParkTimer()
  scheduledNotes.clear()
  context = null
  unlocked = false
  parked = false
  parking = null
  notesEndAt = 0
}

/** Test seam: the grace and start-timeout durations the player uses. */
export const NOTIFICATION_SOUND_TIMINGS_FOR_TESTS = {
  parkGraceMs: PARK_GRACE_MS,
  cueStartTimeoutMs: CUE_START_TIMEOUT_MS,
} as const
