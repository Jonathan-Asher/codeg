import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { EventEnvelope } from "./types"
import {
  NOTIFICATION_SOUND_TIMINGS_FOR_TESTS,
  playCriticalAlertSound,
  playEventSound,
  previewTone,
  primeNotificationSoundOutput,
  resetNotificationSoundStateForTests,
  soundEventIdForEnvelope,
  withEventSoundsSuppressed,
} from "./notification-sound"
import {
  DEFAULT_NOTIFICATION_SOUND_PREFS,
  saveNotificationSoundPrefs,
  type NotificationSoundPrefs,
} from "./notification-sound-prefs"

// ── Web Audio stub ──
// jsdom ships no AudioContext. This records how many oscillators were actually
// started, which is what "a cue played" means for these tests.

let startedOscillators = 0

class FakeAudioParam {
  value = 0
  setValueAtTime() {
    return this
  }
  linearRampToValueAtTime() {
    return this
  }
  exponentialRampToValueAtTime() {
    return this
  }
}

/**
 * The engine's audio output state, so a test can model the autoplay policy:
 * `"running"` is the permissive engine, `"suspended"` the one that only opens
 * output from inside a user gesture.
 */
let audioState: "running" | "suspended" = "running"
/** When true, `resume()` rejects and leaves output closed. */
let resumeRejects = false
/**
 * When true, `resume()` neither opens output nor settles until the test calls
 * `releaseHungResume` — a device that is slow (or refuses) to start.
 */
let resumeHangs = false
let releaseHungResume: (() => void) | null = null
let resumeCalls = 0
let suspendCalls = 0
let contextsCreated = 0
/** Notes started and not yet stopped — a cue still audible, in other words. */
let liveOscillators = 0
/** The same notes, in start order, so a test can let them play out. */
let liveNotes: Array<{ end(): void }> = []
let stateListeners: Array<() => void> = []

/** The fake audio clock, frozen — nothing here needs time to advance. */
const FAKE_CURRENT_TIME = 0

class FakeAudioContext {
  currentTime = FAKE_CURRENT_TIME
  destination = {}
  constructor() {
    contextsCreated += 1
  }
  get state() {
    return audioState
  }
  addEventListener(type: string, listener: () => void) {
    if (type === "statechange") stateListeners.push(listener)
  }
  createOscillator() {
    let live = false
    const finish = () => {
      live = false
      liveOscillators -= 1
      liveNotes = liveNotes.filter((n) => n !== handle)
    }
    // `endNotes` plays a note out: it ends and fires `onended`, as a real
    // engine does once the scheduled stop time passes.
    const handle = {
      end: () => {
        if (!live) return
        finish()
        oscillator.onended?.()
      },
    }
    const oscillator = {
      type: "sine",
      frequency: { value: 0 },
      onended: null as (() => void) | null,
      connect: () => {},
      disconnect: () => {},
      start: () => {
        startedOscillators += 1
        liveOscillators += 1
        live = true
        liveNotes.push(handle)
      },
      // Mirrors the real contract: `stop(when)` with a future time only
      // *schedules* the end, so the note stays audible until then. A bare
      // `stop()` — what cancellation uses — ends it now. The fake clock never
      // advances past FAKE_CURRENT_TIME, so a scheduled end only arrives when
      // a test calls `endNotes`.
      stop: (when?: number) => {
        if (!live) return
        if (when !== undefined && when > FAKE_CURRENT_TIME) return
        finish()
      },
    }
    return oscillator
  }
  createGain() {
    return {
      gain: new FakeAudioParam(),
      connect: () => {},
      disconnect: () => {},
    }
  }
  resume() {
    resumeCalls += 1
    if (resumeRejects) return Promise.reject(new Error("blocked"))
    if (resumeHangs) {
      return new Promise<void>((resolve) => {
        releaseHungResume = () => {
          releaseHungResume = null
          setOutputState("running")
          resolve()
        }
      })
    }
    setOutputState("running")
    return Promise.resolve()
  }
  suspend() {
    suspendCalls += 1
    setOutputState("suspended")
    return Promise.resolve()
  }
}

/** Let the first `count` live notes play out (all of them by default). */
function endNotes(count = Infinity) {
  for (const note of liveNotes.slice(0, count)) note.end()
}

const { parkGraceMs: PARK_GRACE_MS, cueStartTimeoutMs: CUE_START_TIMEOUT_MS } =
  NOTIFICATION_SOUND_TIMINGS_FOR_TESTS

/** Flip the engine's output state and notify, the way a real context does. */
function setOutputState(next: "running" | "suspended") {
  if (audioState === next) return
  audioState = next
  for (const listener of [...stateListeners]) listener()
}

function installAudioStub() {
  ;(window as unknown as { AudioContext: unknown }).AudioContext =
    FakeAudioContext
}

/** Fire a real user gesture and let the resulting resume promise settle. */
async function userGesture() {
  window.dispatchEvent(new Event("pointerdown"))
  await vi.advanceTimersByTimeAsync(0)
}

function envelope(payload: Record<string, unknown>): EventEnvelope {
  return { seq: 1, connection_id: "conn-a", ...payload } as EventEnvelope
}

const TURN_COMPLETE = envelope({
  type: "turn_complete",
  session_id: "s",
  stop_reason: "end_turn",
})
const PERMISSION = envelope({
  type: "permission_request",
  request_id: "r",
  tool_call: {},
  options: [],
})

function configure(patch: Partial<NotificationSoundPrefs>) {
  saveNotificationSoundPrefs({
    ...DEFAULT_NOTIFICATION_SOUND_PREFS,
    enabled: true,
    ...patch,
  })
  // Drop the module's cached copy so the next call reads what was just stored.
  resetNotificationSoundStateForTests()
}

describe("soundEventIdForEnvelope", () => {
  it("maps the same five events the chat channels push", () => {
    expect(soundEventIdForEnvelope(TURN_COMPLETE)).toBe("turn_complete")
    expect(soundEventIdForEnvelope(PERMISSION)).toBe("permission_request")
    expect(
      soundEventIdForEnvelope(
        envelope({ type: "question_request", question_id: "q", questions: [] })
      )
    ).toBe("question_request")
    expect(
      soundEventIdForEnvelope(
        envelope({ type: "error", message: "boom", agent_type: "claude_code" })
      )
    ).toBe("error")
    expect(
      soundEventIdForEnvelope(
        envelope({ type: "user_prompt_sent", text_preview: "hi" })
      )
    ).toBe("user_prompt_sent")
  })

  it("only counts a real end of turn", () => {
    // Mirrors the backend feed: intermediate completions (cancel, refusal…)
    // also arrive as turn_complete and must stay silent.
    expect(
      soundEventIdForEnvelope(
        envelope({
          type: "turn_complete",
          session_id: "s",
          stop_reason: "cancelled",
        })
      )
    ).toBeNull()
  })

  it("ignores events with no cue", () => {
    expect(
      soundEventIdForEnvelope(envelope({ type: "content_delta", text: "hi" }))
    ).toBeNull()
  })
})

function setUpAudio() {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-08-08T10:00:00Z"))
  localStorage.clear()
  startedOscillators = 0
  liveOscillators = 0
  liveNotes = []
  contextsCreated = 0
  resumeCalls = 0
  suspendCalls = 0
  stateListeners = []
  audioState = "running"
  resumeRejects = false
  resumeHangs = false
  releaseHungResume = null
  installAudioStub()
  resetNotificationSoundStateForTests()
}

function tearDownAudio() {
  vi.useRealTimers()
  resetNotificationSoundStateForTests()
}

describe("playEventSound", () => {
  beforeEach(setUpAudio)
  afterEach(tearDownAudio)

  it("stays silent while the master switch is off", () => {
    saveNotificationSoundPrefs(DEFAULT_NOTIFICATION_SOUND_PREFS)
    resetNotificationSoundStateForTests()

    expect(playEventSound(TURN_COMPLETE)).toBe(false)
    expect(startedOscillators).toBe(0)
  })

  it("plays the configured tone once enabled", () => {
    configure({})

    expect(playEventSound(TURN_COMPLETE)).toBe(true)
    expect(startedOscillators).toBeGreaterThan(0)
  })

  it("stays silent for an event whose tone is none", () => {
    // user_prompt_sent ships as `none`: it fires on the user's own action.
    configure({})

    expect(
      playEventSound(envelope({ type: "user_prompt_sent", text_preview: "hi" }))
    ).toBe(false)
    expect(startedOscillators).toBe(0)
  })

  it("collapses a burst of the same event into one cue", () => {
    configure({})

    expect(playEventSound(TURN_COMPLETE)).toBe(true)
    vi.advanceTimersByTime(500)
    expect(playEventSound(TURN_COMPLETE)).toBe(false)
    // Past the cooldown the next one rings again.
    vi.advanceTimersByTime(2000)
    expect(playEventSound(TURN_COMPLETE)).toBe(true)
  })

  it("does not stack two different events into a chord", () => {
    // A failing turn emits `error` and then `turn_complete` back to back.
    configure({})

    expect(playEventSound(PERMISSION)).toBe(true)
    expect(playEventSound(TURN_COMPLETE)).toBe(false)
    vi.advanceTimersByTime(300)
    expect(playEventSound(TURN_COMPLETE)).toBe(true)
  })

  it("stays silent while replaying history", () => {
    configure({})

    const played = withEventSoundsSuppressed(() =>
      playEventSound(TURN_COMPLETE)
    )
    expect(played).toBe(false)
    expect(startedOscillators).toBe(0)
    // Suppression is scoped to the call, not sticky.
    expect(playEventSound(TURN_COMPLETE)).toBe(true)
  })

  it("honours the background-only gate", () => {
    configure({ onlyWhenUnfocused: true })
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true)

    expect(playEventSound(TURN_COMPLETE)).toBe(false)

    hasFocus.mockReturnValue(false)
    expect(playEventSound(TURN_COMPLETE)).toBe(true)
    hasFocus.mockRestore()
  })

  it("stays silent at zero volume", () => {
    configure({ volume: 0 })

    expect(playEventSound(TURN_COMPLETE)).toBe(false)
    expect(startedOscillators).toBe(0)
  })

  // ── Autoplay policy ──
  // Engines that only open audio from inside a user gesture are the whole
  // reason for the unlock machinery: `currentTime` is frozen while a context
  // is suspended, so anything scheduled then fires whenever it finally
  // resumes — on the user's next click, long after the turn it belonged to.

  it("schedules nothing while audio output is still closed", async () => {
    audioState = "suspended"
    configure({})

    expect(playEventSound(TURN_COMPLETE)).toBe(false)
    expect(startedOscillators).toBe(0)

    // No cooldown was spent on the cue nobody heard, so the next event after
    // the unlock rings rather than being swallowed as a "repeat".
    await userGesture()
    expect(playEventSound(TURN_COMPLETE)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(startedOscillators).toBeGreaterThan(0)
  })

  it("opens output on a gesture that happens before the first event", async () => {
    // The workspace arms this on mount; an ordinary click then unlocks audio
    // ahead of any agent event, so the session's first cue is not lost.
    audioState = "suspended"
    configure({})
    const teardown = primeNotificationSoundOutput()

    await userGesture()
    expect(contextsCreated).toBe(1)
    expect(resumeCalls).toBe(1)

    expect(playEventSound(TURN_COMPLETE)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(startedOscillators).toBeGreaterThan(0)
    teardown()
  })

  it("keeps retrying after a gesture whose resume was refused", async () => {
    // A one-shot listener would burn the unlock on the first failed attempt
    // and leave the window permanently silent.
    audioState = "suspended"
    resumeRejects = true
    configure({})
    const teardown = primeNotificationSoundOutput()

    await userGesture()
    expect(audioState).toBe("suspended")
    expect(playEventSound(TURN_COMPLETE)).toBe(false)

    resumeRejects = false
    await userGesture()
    expect(playEventSound(TURN_COMPLETE)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(startedOscillators).toBeGreaterThan(0)
    teardown()
  })

  it("creates no audio context while sounds are disabled", async () => {
    audioState = "suspended"
    saveNotificationSoundPrefs(DEFAULT_NOTIFICATION_SOUND_PREFS)
    resetNotificationSoundStateForTests()
    const teardown = primeNotificationSoundOutput()

    await userGesture()
    expect(contextsCreated).toBe(0)
    teardown()
  })

  it("silences a cue that output closure interrupted", async () => {
    // `alert` is three pulses over ~0.4s. If the OS takes audio away after the
    // first (a call, a backgrounded tab), the rest must not surface on resume.
    configure({
      tones: {
        ...DEFAULT_NOTIFICATION_SOUND_PREFS.tones,
        turn_complete: "alert",
      },
    })

    expect(playEventSound(TURN_COMPLETE)).toBe(true)
    expect(liveOscillators).toBeGreaterThan(0)

    setOutputState("suspended")
    expect(liveOscillators).toBe(0)
  })

  it("reopens output for the next cue after the engine closed it", async () => {
    // A call or system sleep takes output away mid-session. The context was
    // unlocked once, so the next cue resumes it without waiting for a click.
    configure({})
    expect(playEventSound(TURN_COMPLETE)).toBe(true)

    setOutputState("suspended")
    vi.advanceTimersByTime(2000)
    startedOscillators = 0
    expect(playEventSound(TURN_COMPLETE)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(audioState).toBe("running")
    expect(startedOscillators).toBeGreaterThan(0)
  })

  it("previews from a gesture even when the context starts suspended", async () => {
    // The preview button IS the gesture, so unlike an event cue it may wait
    // for `resume()` and play once output opens.
    audioState = "suspended"
    configure({})

    expect(previewTone("chime", 0.6)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(startedOscillators).toBeGreaterThan(0)
  })

  it("picks up a preference change without a reload", () => {
    configure({})
    expect(playEventSound(TURN_COMPLETE)).toBe(true)

    // Settings window turns it off; the storage notification invalidates the
    // player's cached copy in this window.
    saveNotificationSoundPrefs({
      ...DEFAULT_NOTIFICATION_SOUND_PREFS,
      enabled: false,
    })
    vi.advanceTimersByTime(5000)
    expect(playEventSound(TURN_COMPLETE)).toBe(false)
  })
})

// ── Parking ──
// A running context plays silence non-stop, and on macOS that stream pins the
// speakers to a tiny IO buffer: they crackle, coreaudiod stays busy and the
// machine can't idle-sleep. Output must be open only while a cue plays.

describe("audio output parking", () => {
  beforeEach(setUpAudio)
  afterEach(tearDownAudio)

  /** A workspace window whose output an ordinary first click unlocked. */
  async function unlockedWorkspace() {
    audioState = "suspended"
    configure({})
    const teardown = primeNotificationSoundOutput()
    await userGesture()
    return teardown
  }

  it("parks output right after the first gesture unlocks it", async () => {
    const teardown = await unlockedWorkspace()

    expect(resumeCalls).toBe(1)
    expect(suspendCalls).toBe(1)
    expect(audioState).toBe("suspended")
    // Nothing reopens it while there is nothing to play.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(audioState).toBe("suspended")
    teardown()
  })

  it("reopens parked output for a cue, plays it, then parks again", async () => {
    const teardown = await unlockedWorkspace()

    expect(playEventSound(TURN_COMPLETE)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    // Reopened without a fresh gesture: the first unlock carries over.
    expect(resumeCalls).toBe(2)
    expect(audioState).toBe("running")
    expect(liveOscillators).toBe(2)

    // Parked a short grace period after the last note ends, not before.
    endNotes()
    await vi.advanceTimersByTimeAsync(PARK_GRACE_MS - 1)
    expect(audioState).toBe("running")
    await vi.advanceTimersByTimeAsync(1)
    expect(audioState).toBe("suspended")
    teardown()
  })

  it("keeps output open while an overlapping cue still plays", async () => {
    const teardown = await unlockedWorkspace()

    // `alert`: three pulses over ~0.44 s.
    expect(playEventSound(PERMISSION)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(liveOscillators).toBe(3)

    // A different event lands while the last pulse still sounds; it shares
    // the open output instead of starting it again.
    await vi.advanceTimersByTimeAsync(300)
    expect(playEventSound(TURN_COMPLETE)).toBe(true)
    expect(liveOscillators).toBe(5)
    expect(resumeCalls).toBe(2)

    // The alert finishes first: the chime must not be cut off.
    endNotes(3)
    await vi.advanceTimersByTimeAsync(PARK_GRACE_MS)
    expect(audioState).toBe("running")
    expect(liveOscillators).toBe(2)

    endNotes()
    await vi.advanceTimersByTimeAsync(PARK_GRACE_MS)
    expect(audioState).toBe("suspended")
    teardown()
  })

  it("drops a cue whose output won't start in time instead of playing it late", async () => {
    const teardown = await unlockedWorkspace()
    resumeHangs = true

    expect(playEventSound(TURN_COMPLETE)).toBe(true)
    await vi.advanceTimersByTimeAsync(CUE_START_TIMEOUT_MS)
    expect(startedOscillators).toBe(0)

    // The device finally starts. The stale chime stays dropped, and output
    // does not stay open for it either.
    releaseHungResume?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(startedOscillators).toBe(0)
    await vi.advanceTimersByTimeAsync(PARK_GRACE_MS)
    expect(audioState).toBe("suspended")
    teardown()
  })

  it("asks for a fresh gesture when parked output won't reopen by itself", async () => {
    const teardown = await unlockedWorkspace()
    resumeRejects = true

    expect(playEventSound(TURN_COMPLETE)).toBe(true)
    await vi.advanceTimersByTimeAsync(CUE_START_TIMEOUT_MS)
    expect(startedOscillators).toBe(0)

    // Until a click unlocks it again, events don't keep poking `resume()`.
    vi.advanceTimersByTime(2000)
    const calls = resumeCalls
    expect(playEventSound(TURN_COMPLETE)).toBe(false)
    expect(resumeCalls).toBe(calls)

    // The click unlocks and parks it again; the next cue plays.
    resumeRejects = false
    await userGesture()
    expect(audioState).toBe("suspended")
    expect(playEventSound(PERMISSION)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(startedOscillators).toBeGreaterThan(0)
    teardown()
  })

  it("does not re-arm the gesture listeners after parking output itself", async () => {
    const teardown = await unlockedWorkspace()
    const addListener = vi.spyOn(window, "addEventListener")

    // Clicks after the unlock leave the parked output alone…
    await userGesture()
    await userGesture()
    expect(resumeCalls).toBe(1)
    expect(audioState).toBe("suspended")

    // …and so do clicks after a cue played and output was parked again.
    expect(playEventSound(TURN_COMPLETE)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    endNotes()
    await vi.advanceTimersByTimeAsync(PARK_GRACE_MS)
    expect(audioState).toBe("suspended")
    await userGesture()
    expect(resumeCalls).toBe(2)
    expect(audioState).toBe("suspended")

    const gestureTypes = ["pointerdown", "keydown", "touchstart"]
    expect(
      addListener.mock.calls.filter(([type]) => gestureTypes.includes(type))
    ).toHaveLength(0)
    addListener.mockRestore()
    teardown()
  })

  it("parks output when sounds are switched off, and keeps it parked", async () => {
    const teardown = await unlockedWorkspace()
    expect(playEventSound(TURN_COMPLETE)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(audioState).toBe("running")

    saveNotificationSoundPrefs({
      ...DEFAULT_NOTIFICATION_SOUND_PREFS,
      enabled: false,
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(audioState).toBe("suspended")
    expect(liveOscillators).toBe(0)

    // Neither clicks nor time reopen it.
    const calls = resumeCalls
    await userGesture()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(resumeCalls).toBe(calls)
    expect(audioState).toBe("suspended")
    teardown()
  })

  it("still sounds a critical alert after event sounds are switched off", async () => {
    // The critical-session alert shares the context and has its own switch,
    // which is why switching event sounds off parks output instead of
    // closing it: the unlock survives.
    const teardown = await unlockedWorkspace()
    saveNotificationSoundPrefs({
      ...DEFAULT_NOTIFICATION_SOUND_PREFS,
      enabled: false,
    })

    expect(playCriticalAlertSound()).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(liveOscillators).toBe(3)
    endNotes()
    await vi.advanceTimersByTimeAsync(PARK_GRACE_MS)
    expect(audioState).toBe("suspended")
    teardown()
  })

  it("parks output again after a Settings preview plays", async () => {
    audioState = "suspended"
    configure({})

    expect(previewTone("ding", 0.6)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(audioState).toBe("running")
    expect(liveOscillators).toBe(2)

    endNotes()
    await vi.advanceTimersByTimeAsync(PARK_GRACE_MS)
    expect(audioState).toBe("suspended")
  })
})
