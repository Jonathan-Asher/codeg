import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
  type RefObject,
} from "react"
import { useTranslations } from "next-intl"

import type { AdaptedContentPart } from "@/lib/adapters/ai-elements-adapter"
import type { MessageRole } from "@/lib/types"
import { buildActivity } from "@/lib/activity/build-activity"
import type { ActivityModel } from "@/lib/activity/types"
import { contextCompactionSummary } from "@/lib/context-compaction"
import {
  findHtmlFileMentions,
  hasCodexVisualizeRef,
  splitCodexVisualizeRefs,
} from "@/lib/codex-visualize"
import { MessageResponse } from "@/components/ai-elements/message"
import { useChatMotion } from "@/hooks/use-chat-motion"
import { useWindowIdle } from "@/hooks/use-window-idle"
import { useOverlayHostHidden } from "@/components/ui/overlay-host-hidden"
import { JsonRenderScope } from "@/components/ai-elements/json-render-pre"
import { ActivityTimeline } from "./activity/activity-timeline"
import type { ActivityFoot } from "./activity/timeline-foot"
import { CodexVisualizeCard } from "./codex-visualize-card"
import {
  ContextCompactionCard,
  isContextCompactionMeta,
} from "./context-compaction-card"
import { GeneratedImagesBlock } from "./generated-images-block"
import { HookFeedbackMarker } from "./hook-feedback-marker"
import { HtmlFilePreviews } from "./html-file-previews"
import { PlainTextWithBadges } from "./plain-text-with-badges"
import { PlanMarkdownCard } from "./plan-mode-card"
import { ProviderErrorNotice } from "./provider-error-notice"
import { TurnErrorPart } from "./turn-error-part"
import { AutoModeBlockPart } from "./auto-mode-block-part"
import { parsePeerMessages } from "@/lib/peer-message"
import { findTextId } from "./find-in-chat"
import { PeerMessageText } from "./peer-message-card"
import { detectProviderError } from "@/lib/provider-errors"

/**
 * Draws a turn's parts. An agent's reply goes to the activity timeline
 * (`ActivityTimeline`), which draws its steps as rows; this file draws what
 * the timeline hands back — the prose, proposed plans, images and turn errors
 * between and after the steps, and the few tool calls whose own cards sit on
 * its rail — plus the user's and the system's turns.
 */

// ── Part components ───────────────────────────────────────────────────

const TextPart = memo(function TextPart({
  text,
  isUser = false,
  isStreaming = false,
  live = false,
}: {
  text: string
  // User messages render as plain text + inline reference badges (no Markdown),
  // matching the plain-text composer. Assistant / system text keeps full Markdown.
  isUser?: boolean
  isStreaming?: boolean
  /** The prose the agent is writing right now: its words fade in. */
  live?: boolean
}) {
  // Which part of its turn this block draws, for find in chat: the fold, the
  // timeline and the answer each draw a slice of the turn, so where a block
  // sits does not say.
  const findId = useMemo(() => findTextId(text), [text])
  // What another session wrote into this one, by its name instead of its tag.
  const peers = useMemo(
    () => (isUser ? parsePeerMessages(text) : null),
    [isUser, text]
  )
  if (isUser) {
    return (
      <div className="break-words text-sm" data-find-text={findId}>
        {peers ? (
          <PeerMessageText segments={peers} />
        ) : (
          <PlainTextWithBadges text={text} />
        )}
      </div>
    )
  }
  return (
    <AssistantText
      text={text}
      isStreaming={isStreaming}
      live={live}
      findId={findId}
    />
  )
})

/**
 * Assistant text, with its inline HTML previews:
 * - explicit references — Codex's `visualize{…}` marker, Hermes'
 *   `::preview{file=…}` — are cut out of the Markdown and rendered in place,
 *   expanded;
 * - any other local HTML file the reply mentions gets an on-demand "Preview"
 *   row under it (not while streaming, so rows do not flicker in and out).
 */
function AssistantText({
  text,
  isStreaming,
  live,
  findId,
}: {
  text: string
  isStreaming: boolean
  live: boolean
  /** `data-find-text` for the block that holds all of it. */
  findId: string
}) {
  const segments = useMemo(
    () => (hasCodexVisualizeRef(text) ? splitCodexVisualizeRefs(text) : null),
    [text]
  )
  const mentions = useMemo(() => {
    if (isStreaming) return []
    const shown =
      segments?.flatMap((s) => (s.kind === "visualize" ? [s.ref.path] : [])) ??
      []
    return findHtmlFileMentions(text, { exclude: shown })
  }, [text, segments, isStreaming])

  const hasInline = segments?.some((s) => s.kind === "visualize") ?? false
  if (!hasInline && mentions.length === 0) {
    return (
      <MarkdownText
        text={text}
        isStreaming={isStreaming}
        live={live}
        findId={findId}
      />
    )
  }
  return (
    <div className="space-y-2" data-find-text={findId}>
      {hasInline && segments ? (
        segments.map((segment, index) =>
          segment.kind === "visualize" ? (
            <CodexVisualizeCard
              key={`viz-${index}-${segment.ref.path}`}
              path={segment.ref.path}
              mode={segment.ref.mode}
            />
          ) : (
            <MarkdownText
              key={`md-${index}`}
              text={segment.text}
              isStreaming={isStreaming}
              live={live && index === segments.length - 1}
            />
          )
        )
      ) : (
        <MarkdownText text={text} isStreaming={isStreaming} live={live} />
      )}
      {mentions.length > 0 ? <HtmlFilePreviews paths={mentions} /> : null}
    </div>
  )
}

/**
 * How the prose being written arrives: a word at a time — and in Chinese or
 * Japanese, which have no spaces, a character at a time — each fading in
 * (globals.css, `[data-word-fade]`), a chunk's words one after another so a
 * burst of text flows in rather than landing at once. Streamdown wraps each
 * new word in a span and spaces their delays (its word split breaks at every
 * Han, kana or full-width character, so a run of Chinese still fades
 * character by character); the fade itself is ours, a transition from
 * `@starting-style`, which a later render cannot cut short the way it re-times
 * Streamdown's own keyframes.
 *
 * Not a span per character in every language: every span of the block being
 * written is drawn again on each update, and per character a reply streaming
 * in English held about three times the elements — on a machine a quarter as
 * fast, the difference between 49 and 57 frames a second.
 */
export const LIVE_TEXT_ANIMATION = { sep: "word", stagger: 8 } as const

/**
 * Arms the fade a frame after the text mounts, so only words that arrive
 * after that fade in. Text that mounts already written — the prose being
 * written, remounted as it moves onto or off the rail, or brought back by the
 * virtual list — stays as it is instead of fading in all over again. (A
 * starting style applies to an element's first style only: the words
 * already there were styled before the fade was armed.)
 */
function useFadeArmed(fade: boolean): boolean {
  const [armed, setArmed] = useState(false)
  const [wasFading, setWasFading] = useState(fade)
  if (wasFading !== fade) {
    setWasFading(fade)
    if (!fade) setArmed(false)
  }
  useEffect(() => {
    if (!fade || armed) return
    const frame = requestAnimationFrame(() => setArmed(true))
    return () => cancelAnimationFrame(frame)
  }, [fade, armed])
  return fade && armed
}

function MarkdownText({
  text,
  isStreaming,
  live = false,
  findId,
}: {
  text: string
  isStreaming: boolean
  live?: boolean
  /** `data-find-text` when this block is a whole text part. */
  findId?: string
}) {
  const motion = useChatMotion()
  // A reply written in a background tab, or in a window the user is not in,
  // doesn't fade in: each word it wraps is a transition of its own, and
  // dozens of them run at once while a reply streams. It fades again from
  // the first words after the tab or the window comes back.
  const offscreen = useOverlayHostHidden()
  const windowIdle = useWindowIdle()
  const fade = live && isStreaming && motion && !offscreen && !windowIdle
  const armed = useFadeArmed(fade)
  return (
    <div
      className='break-words text-sm prose prose-sm dark:prose-invert max-w-none [&_ul]:list-inside [&_ol]:list-inside [&_[data-streamdown="code-block-body"]]:max-h-96 [&_[data-streamdown="code-block-body"]]:overflow-auto'
      data-word-fade={armed ? "" : undefined}
      data-find-text={findId}
    >
      {/* An assistant reply's own text: the one place a ```spec fence may
          render as a json-render card. */}
      <JsonRenderScope>
        <MessageResponse
          mode={isStreaming ? "streaming" : "static"}
          parseIncompleteMarkdown={isStreaming}
          animated={fade ? LIVE_TEXT_ANIMATION : undefined}
          isAnimating={fade}
        >
          {text}
        </MessageResponse>
      </JsonRenderScope>
    </div>
  )
}

// Codex Plan-mode `<proposed_plan>` block: free-form markdown plan document
// rendered inside card chrome (distinct from the TodoWrite checklist).
//
// Renders through the SAME <PlanMarkdownCard> the live `plan_review` tool call
// uses. The two carriers of a codex plan — this lifted block on reload, that
// tool call live — previously had their own chrome, so the reloaded plan lost
// the prose styling and the clamp/expand footer the live one had.
const ProposedPlanPart = memo(function ProposedPlanPart({
  part,
}: {
  part: Extract<AdaptedContentPart, { type: "proposed-plan" }>
}) {
  const t = useTranslations("Folder.chat.proposedPlan")
  return (
    <PlanMarkdownCard
      markdown={part.markdown.trim()}
      label={t("title")}
      emptyLabel={t("planning")}
    />
  )
})

type ToolCallPart = Extract<AdaptedContentPart, { type: "tool-call" }>

/**
 * The tool call whose own card the timeline hosts on its rail: codex-acp's
 * context compaction (tagged by `_meta.contextCompaction`, not by name).
 */
const HostedToolCall = memo(function HostedToolCall({
  part,
}: {
  part: ToolCallPart
}) {
  if (isContextCompactionMeta(part.meta)) {
    return (
      <ContextCompactionCard
        state={part.state}
        meta={part.meta}
        summary={contextCompactionSummary(part.meta, part.output)}
      />
    )
  }
  return null
})

// ── Main renderer ─────────────────────────────────────────────────────

interface ContentPartsRendererProps {
  parts: AdaptedContentPart[]
  role?: MessageRole
  isStreaming?: boolean
}

/**
 * Draw one part outside the timeline's own rows. Module-level so the timeline
 * can be handed it as its `renderPart`: the prose between steps, the reply's
 * answer, the images and plans it shows in place, and the tool calls it hosts.
 */
function renderPart(
  part: AdaptedContentPart,
  keyId: string,
  role: MessageRole | undefined,
  isStreaming: boolean,
  live = false
): ReactNode {
  switch (part.type) {
    case "text":
      // An empty text part renders nothing but still earns a `space-y-4` gap
      // below, which reads as a blank band inside the bubble. A user turn is
      // final by the time it is rendered, so an empty one is always residue —
      // never a stream that has not produced its first token yet, which is why
      // this is scoped to `user` and assistant text is left to render as-is.
      if (role === "user" && part.text.trim().length === 0) return null
      // The agent's own API-error line (a client that gets it as transcript
      // text rather than as a typed failure): a compact stopped state, the
      // provider's message under "Details" — not a reply-sized blob.
      if (role !== "user") {
        const providerError = detectProviderError(part.text)
        if (providerError) {
          return (
            <ProviderErrorNotice
              key={`provider-error-${keyId}`}
              error={providerError}
              scope="turn"
            />
          )
        }
      }
      return (
        <TextPart
          key={`text-${keyId}`}
          text={part.text}
          isUser={role === "user"}
          isStreaming={isStreaming}
          live={live}
        />
      )
    case "tool-call":
      return (
        <HostedToolCall key={`tc-${part.toolCallId ?? keyId}`} part={part} />
      )
    case "proposed-plan":
      return <ProposedPlanPart key={`proposed-plan-${keyId}`} part={part} />
    case "generated-image":
      return (
        <GeneratedImagesBlock
          key={`gimg-${keyId}`}
          label={part.label}
          revisedPrompt={part.revisedPrompt}
          image={part.image}
          status={part.status}
          outputText={part.outputText}
        />
      )
    case "turn-error":
      return (
        <TurnErrorPart key={`turn-error-${keyId}`} message={part.message} />
      )
    case "auto-mode-block":
      return <AutoModeBlockPart key={`auto-mode-block-${keyId}`} part={part} />
    // A Stop hook that sent the agent back to work: the completed-turn fold
    // cuts the reply at it (`splitAssistantTurnParts`) and draws it between
    // the stretches; anywhere else it is drawn in place.
    case "hook-feedback":
      return <HookFeedbackMarker key={`hook-${keyId}`} part={part} />
    default:
      return null
  }
}

function useAssistantRenderPart(isStreaming: boolean) {
  return useCallback(
    (part: AdaptedContentPart, key: string, live = false) =>
      renderPart(part, key, "assistant", isStreaming, live),
    [isStreaming]
  )
}

/**
 * The activity timeline for an already-built model. `CompletedTurnContent`
 * builds the model once for its header and hands it here for the body.
 */
export const ActivityParts = memo(function ActivityParts({
  model,
  isStreaming,
  pinnedOnly = false,
  foot,
  headed = false,
  revealRef,
}: {
  model: ActivityModel
  isStreaming: boolean
  /** Only the rows still running (see `ActivityTimeline`). */
  pinnedOnly?: boolean
  /** The capsule the rail ends on, which folds the reply's steps away (see
   *  `ActivityTimeline`). */
  foot?: ActivityFoot
  /** Hung under the turn's header (see `ActivityTimeline`). */
  headed?: boolean
  /** Draws a step a long list has not (see `ActivityTimeline`). */
  revealRef?: RefObject<((stepKey: string) => boolean) | null>
}) {
  const render = useAssistantRenderPart(isStreaming)
  return (
    <ActivityTimeline
      model={model}
      isStreaming={isStreaming}
      renderPart={render}
      pinnedOnly={pinnedOnly}
      foot={foot}
      headed={headed}
      revealRef={revealRef}
    />
  )
})

/** An agent's reply as its timeline, then its answer. */
const AssistantActivity = memo(function AssistantActivity({
  parts,
  isStreaming,
}: {
  parts: AdaptedContentPart[]
  isStreaming: boolean
}) {
  const render = useAssistantRenderPart(isStreaming)
  const model = useMemo(
    () => buildActivity(parts, { isStreaming }),
    [parts, isStreaming]
  )
  return (
    <div className="space-y-4">
      <ActivityTimeline
        model={model}
        isStreaming={isStreaming}
        renderPart={render}
      />
      {model.answer.map((part, i) =>
        // The answer's last part, while the reply is written, is the prose
        // being written.
        render(
          part,
          `answer-${i}`,
          isStreaming && i === model.answer.length - 1
        )
      )}
    </div>
  )
})

export const ContentPartsRenderer = memo(function ContentPartsRenderer({
  parts,
  role,
  isStreaming = false,
}: ContentPartsRendererProps) {
  // Anything the agent produced is drawn as its activity. A "tool" turn (a
  // viewer that passes the transcript's roles through) is agent output too.
  if (role !== "user" && role !== "system") {
    return <AssistantActivity parts={parts} isStreaming={isStreaming} />
  }
  return (
    <div className="space-y-4">
      {parts.map((part, i) => renderPart(part, `${i}`, role, isStreaming))}
    </div>
  )
})
