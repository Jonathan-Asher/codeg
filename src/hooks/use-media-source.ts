"use client"

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type SyntheticEvent,
} from "react"

import { useOverlayHostHidden } from "@/components/ui/overlay-host-hidden"
import { filePresence } from "@/lib/chat-media/presence"
import {
  hasPicture,
  holdPicture,
  mediaFailure,
  noteMediaSize,
  openMediaStream,
  takeLoadTurn,
  type LoadTurn,
  type MediaFailure,
  type MediaStream,
  type MediaVersion,
  type Picture,
} from "@/lib/chat-media/source"
import { onTransportReady, onTransportReconnect } from "@/lib/platform"

/** Long enough that a card flung past loads nothing. */
const SETTLE_MS = 120
/** A card that stays near a view that keeps moving gets its picture too: at
 *  this speed the chat is being read. */
const SETTLE_MAX_MS = 2000
/** A first frame that takes longer lets the next load start beside it. */
const FIRST_FRAME_MS = 15_000

/** When the user last scrolled, a trackpad's momentum included. Not the chat's
 *  own scrolling: opened, it glides to its end, and shows its pictures there. */
let scrolledAt = -Infinity
let watchingScroll = false

function watchScroll(): void {
  if (watchingScroll) return
  watchingScroll = true
  const note = () => {
    scrolledAt = performance.now()
  }
  for (const type of ["wheel", "touchmove"]) {
    window.addEventListener(type, note, { capture: true, passive: true })
  }
}

/**
 * Whether a card should load what it shows: once it has been near the view for
 * a moment in a tab that is on screen, and the view has come to rest: decoding
 * a large picture or starting a player takes frames from the scrolling. (The
 * thread only mounts rows near the view.) It stays so: a tab switched away
 * from keeps what it has.
 */
export function useNearView(): boolean {
  const hidden = useOverlayHostHidden()
  const [near, setNear] = useState(false)
  useEffect(() => {
    if (near || hidden) return
    watchScroll()
    const since = performance.now()
    let timer: ReturnType<typeof setTimeout>
    const check = () => {
      const now = performance.now()
      const rest = SETTLE_MS - (now - Math.max(since, scrolledAt))
      if (rest <= 0 || now - since >= SETTLE_MAX_MS) setNear(true)
      else timer = setTimeout(check, rest)
    }
    timer = setTimeout(check, SETTLE_MS)
    return () => clearTimeout(timer)
  }, [near, hidden])
  return near
}

/** Try again when the other computer is reachable again. */
function useRetryOnReconnect(away: boolean, retry: () => void): void {
  useEffect(() => {
    if (!away) return
    const stops = [onTransportReconnect(retry), onTransportReady(retry)]
    return () => {
      for (const stop of stops) stop?.()
    }
  }, [away, retry])
}

interface Loaded<T> {
  /** What was asked for: an answer for anything else is not shown. */
  key: string
  value: T | null
  failure: MediaFailure | null
}

const versionKey = (path: string, version: MediaVersion, attempt: number) =>
  `${path}\n${version.size}\n${version.modifiedMs}\n${attempt}`

/** A picture's bytes, held for as long as the caller draws it. `urgent`: the
 *  user asked for it, so it doesn't wait for the ones that load by themselves. */
export function usePicture(
  path: string,
  version: MediaVersion,
  { enabled, urgent = false }: { enabled: boolean; urgent?: boolean }
): {
  picture: Picture | null
  failure: MediaFailure | null
  retry: () => void
} {
  const { size, modifiedMs } = version
  const [attempt, setAttempt] = useState(0)
  const [loaded, setLoaded] = useState<Loaded<Picture> | null>(null)
  const key = versionKey(path, version, attempt)
  // One already in memory is drawn at once: a card scrolled back to.
  const start = enabled || hasPicture(path, version)

  useEffect(() => {
    if (!start) return
    let current = true
    const held = holdPicture(path, { size, modifiedMs }, { urgent })
    held.picture.then(
      (value) => {
        if (current) setLoaded({ key, value, failure: null })
      },
      (error) => {
        if (current) {
          setLoaded({ key, value: null, failure: mediaFailure(error) })
        }
      }
    )
    return () => {
      current = false
      held.release()
    }
  }, [start, urgent, path, size, modifiedMs, key])

  const retry = useCallback(() => setAttempt((n) => n + 1), [])
  const answer = loaded?.key === key ? loaded : null
  useRetryOnReconnect(answer?.failure === "away", retry)
  return {
    picture: answer?.value ?? null,
    failure: answer?.failure ?? null,
    retry,
  }
}

/**
 * Where a video or audio element loads a file from, opened for as long as the
 * caller shows it. `onSettled` gives the load's turn back: called once the
 * element has its first frame, or an error.
 */
function useMediaStream(
  path: string,
  version: MediaVersion,
  { enabled, urgent }: { enabled: boolean; urgent: boolean }
): {
  stream: MediaStream | null
  /** One per time it was opened: an element of its own for each. */
  streamKey: string
  failure: MediaFailure | null
  retry: () => void
  onSettled: () => void
} {
  const { size, modifiedMs } = version
  const [attempt, setAttempt] = useState(0)
  const [loaded, setLoaded] = useState<Loaded<MediaStream> | null>(null)
  const turnRef = useRef<LoadTurn | null>(null)
  const key = versionKey(path, version, attempt)

  useEffect(() => {
    if (!enabled) return
    let current = true
    let opened: MediaStream | null = null
    const turn = takeLoadTurn()
    turnRef.current = turn
    const open = async () => {
      await turn.ready
      if (!current) return
      try {
        const stream = await openMediaStream(path, { size, modifiedMs })
        if (!current) return stream.close()
        opened = stream
        setTimeout(turn.done, FIRST_FRAME_MS)
        setLoaded({ key, value: stream, failure: null })
      } catch (error) {
        turn.done()
        if (current) {
          setLoaded({ key, value: null, failure: mediaFailure(error) })
        }
      }
    }
    void open()
    return () => {
      current = false
      turn.done()
      opened?.close()
    }
  }, [enabled, path, size, modifiedMs, key])
  useEffect(() => {
    if (enabled && urgent) turnRef.current?.hurry()
  }, [enabled, urgent, key])

  const retry = useCallback(() => setAttempt((n) => n + 1), [])
  const onSettled = useCallback(() => turnRef.current?.done(), [])
  const answer = loaded?.key === key ? loaded : null
  return {
    stream: answer?.value ?? null,
    streamKey: key,
    failure: answer?.failure ?? null,
    retry,
    onSettled,
  }
}

type MediaEvent = SyntheticEvent<HTMLMediaElement>

/**
 * A video or audio element's source and the handlers it needs: what it plays
 * is kept where the file is a remote's, an error after it had loaded (a link
 * that ran out, a dropped connection) opens it once more where it was, and
 * any other says whether the computer is away or the file can't be played.
 */
export function useMediaPlayer(
  path: string,
  version: MediaVersion,
  {
    enabled,
    urgent,
    startAt,
  }: {
    enabled: boolean
    /** The user asked for it: it doesn't wait for what loads by itself. */
    urgent: boolean
    startAt?: () => number
  }
) {
  const { stream, streamKey, failure, retry, onSettled } = useMediaStream(
    path,
    version,
    { enabled, urgent }
  )
  const [problem, setProblem] = useState<{
    key: string
    failure: MediaFailure | "unplayable"
  } | null>(null)
  const loadedRef = useRef(false)
  const reopenedRef = useRef(false)
  const resumeRef = useRef<{ time: number; play: boolean } | null>(null)

  const shown = failure ?? (problem?.key === streamKey ? problem.failure : null)
  const again = useCallback(() => {
    reopenedRef.current = false
    loadedRef.current = false
    retry()
  }, [retry])
  useRetryOnReconnect(shown === "away", again)

  const onLoadedMetadata = (event: MediaEvent) => {
    const element = event.currentTarget
    loadedRef.current = true
    if (element instanceof HTMLVideoElement) {
      noteMediaSize(path, {
        width: element.videoWidth,
        height: element.videoHeight,
        duration: element.duration,
      })
    }
    const resume = resumeRef.current
    resumeRef.current = null
    const time = resume?.time ?? startAt?.() ?? 0
    if (time > 0 && time < element.duration - 0.5) element.currentTime = time
    if (resume?.play) void element.play().catch(() => {})
  }

  const onError = (event: MediaEvent) => {
    const element = event.currentTarget
    onSettled()
    if (!stream) return
    if (loadedRef.current && !reopenedRef.current) {
      reopenedRef.current = true
      loadedRef.current = false
      resumeRef.current = { time: element.currentTime, play: !element.paused }
      retry()
      return
    }
    // The element can't say whether it was the format or the connection.
    void filePresence.refresh(path).then((fact) => {
      const reachable = fact !== null && fact.state !== "away"
      setProblem({
        key: streamKey,
        failure: reachable && !filePresence.isAway() ? "unplayable" : "away",
      })
    })
  }

  return {
    stream,
    streamKey,
    failure: shown,
    retry: again,
    mediaProps: {
      onLoadedMetadata,
      onError,
      onLoadedData: onSettled,
      onPlay: (event: MediaEvent) => startsPlaying(event.currentTarget),
    },
  }
}

let playing: HTMLMediaElement | null = null

/** One at a time: starting one stops the one that played. */
function startsPlaying(element: HTMLMediaElement): void {
  if (playing && playing !== element) playing.pause()
  playing = element
}

/**
 * Stop `element` when it is scrolled out of view, or its tab is switched away
 * from. Not while it fills the screen or floats in its own window: then it is
 * what is being looked at.
 */
export function usePauseOutOfView(
  element: HTMLMediaElement | null,
  { scrolledAway }: { scrolledAway: boolean }
): void {
  const hidden = useOverlayHostHidden()
  useEffect(() => {
    if (hidden) element?.pause()
  }, [element, hidden])
  useEffect(() => {
    if (!element || !scrolledAway) return
    if (typeof IntersectionObserver === "undefined") return
    const observer = new IntersectionObserver((entries) => {
      const last = entries[entries.length - 1]
      if (!last || last.isIntersecting || element.paused) return
      if (isDetachedPlayer(element)) return
      element.pause()
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [element, scrolledAway])
}

function isDetachedPlayer(element: HTMLMediaElement): boolean {
  const video = element as HTMLMediaElement & {
    webkitDisplayingFullscreen?: boolean
    webkitPresentationMode?: string
  }
  return (
    document.fullscreenElement === element ||
    document.pictureInPictureElement === element ||
    video.webkitDisplayingFullscreen === true ||
    video.webkitPresentationMode === "picture-in-picture"
  )
}
