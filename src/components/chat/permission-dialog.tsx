"use client"

import { useId, useMemo, useRef, type KeyboardEvent } from "react"
import { useLocale, useTranslations } from "next-intl"
import {
  ShieldAlert,
  ShieldX,
  Terminal,
  ListTodo,
  Compass,
  FileText,
  Globe,
  GlobeLock,
  Search,
  KeyRound,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Keycap } from "@/components/chat/keycap"
import { PromptCardResizeHandle } from "@/components/chat/prompt-card-resize-handle"
import { CodeBlock } from "@/components/ai-elements/code-block"
import { UnifiedDiffPreview } from "@/components/diff/unified-diff-preview"
import { MessageResponse } from "@/components/ai-elements/message"
import type { PendingPermission } from "@/contexts/acp-connections-context"
import {
  parsePermissionOptionChanges,
  parsePermissionToolCall,
  type PermissionChangeScope,
  type PermissionOptionChange,
} from "@/lib/permission-request"
import { useAgentVocabulary } from "@/hooks/use-agent-vocabulary"
import {
  AUTO_MODE_BLOCK_OPTION_IDS,
  parseAutoModeBlockRequest,
  type AutoModeBlockRule,
} from "@/lib/auto-mode-block"
import {
  useCardArrivalFocus,
  useCardKeyGuard,
  useComposerHandoff,
} from "@/hooks/use-card-focus"
import {
  promptCardBodyStyle,
  usePromptCardResize,
  type PromptCardDock,
} from "@/hooks/use-prompt-card-resize"
import {
  focusComposerAfterAnswer,
  focusComposerFrom,
  isTypingTarget,
} from "@/lib/card-focus"
import {
  CHAT_TEXT_BADGE_CLASS,
  CHAT_TEXT_SCOPE_CLASS,
} from "@/lib/chat-text-scale"
import { isImeCompositionKey } from "@/lib/ime-composition"
import { detectTextDirection, localeDirection } from "@/lib/text-direction"
import type { AgentType } from "@/lib/types"
import { cn } from "@/lib/utils"

interface PermissionDialogProps {
  permission: PendingPermission | null
  onRespond: (requestId: string, optionId: string) => void
  /**
   * Which agent asked. Only used to localise option labels an agent hardcodes
   * in one language (`deepseek-acp` ships Simplified Chinese with no locale
   * switch); optional so a caller with no agent in scope keeps today's verbatim
   * rendering.
   */
  agentType?: AgentType | null
  /** Take keyboard focus when a request arrives — never from someone typing
   *  (see `canCardTakeFocus`). A conversation not in front passes false. */
  autoFocus?: boolean
  /** Where the card is docked: the transcript it can take height from (see
   *  `usePromptCardResize`). Without one (Quick Ask) its body keeps its
   *  automatic height and the card shows no resize handle. */
  dock?: PromptCardDock | null
}

const DIGIT = /^[1-9]$/

const isRejectOption = (opt: { kind: string }) => opt.kind.startsWith("reject")

/**
 * The option bare Enter answers with: the one the card already emphasises —
 * the first decline on a `defaultToNo` ask, the leading option of Claude's
 * plan card — else a one-time approval, never an "always" grant that outlives
 * this request. -1 when none qualifies.
 */
export function defaultPermissionOptionIndex(
  options: readonly { kind: string }[],
  defaultToNo: boolean,
  isPlanApproval: boolean
): number {
  if (defaultToNo) return options.findIndex(isRejectOption)
  if (isPlanApproval) return options[0] && !isRejectOption(options[0]) ? 0 : -1
  const once = options.findIndex((opt) => opt.kind === "allow_once")
  return once >= 0 ? once : options.findIndex((opt) => !isRejectOption(opt))
}

function formatKindLabel(kind: string, fallbackLabel: string): string {
  const normalized = kind.replace(/_/g, " ").trim()
  return normalized.length > 0 ? normalized : fallbackLabel
}

/**
 * i18n key naming how long a change lasts (see `PermissionChangeScope`).
 * `as const` keeps the literal key types `t()` requires; `satisfies` keeps the
 * map exhaustive as scopes are added.
 */
const CHANGE_SCOPE_LABEL_KEYS = {
  session: "changeScopeSession",
  process: "changeScopeProcess",
  user: "changeScopeUser",
  project: "changeScopeProject",
  project_local: "changeScopeProjectLocal",
  persistent: "changeScopePersistent",
} as const satisfies Record<PermissionChangeScope, string>

/** Claude Code's plan approval (ExitPlanMode): its options carry `exit-plan-*`
 *  ids. */
export function isClaudePlanApproval(
  options: readonly { option_id: string }[]
): boolean {
  return options.some((opt) => opt.option_id.startsWith("exit-plan-"))
}

/** The longest command an "Always allow" label quotes. */
const MAX_RULE_COMMAND_CHARS = 80

function clipRuleCommand(command: string): string {
  const line = command.replace(/\s+/g, " ").trim()
  return line.length <= MAX_RULE_COMMAND_CHARS
    ? line
    : `${line.slice(0, MAX_RULE_COMMAND_CHARS - 1)}…`
}

type PermissionDialogT = ReturnType<
  typeof useTranslations<"Folder.chat.permissionDialog">
>

/** What an auto mode block's "Always allow" covers, in the reader's words. */
function autoModeRuleText(rule: AutoModeBlockRule, t: PermissionDialogT) {
  switch (rule.kind) {
    case "fileEdits":
      return t("autoModeRuleFileEdits", { dir: rule.dir })
    case "command":
      return t("autoModeRuleCommand", {
        command: clipRuleCommand(rule.command),
      })
    case "webHost":
      return t("autoModeRuleWebHost", { host: rule.host })
    case "mcpTool":
      return t("autoModeRuleMcpTool", { tool: rule.toolName })
  }
}

export function PermissionDialog({
  permission,
  onRespond,
  agentType,
  autoFocus = true,
  dock,
}: PermissionDialogProps) {
  const t = useTranslations("Folder.chat.permissionDialog")
  const dir = localeDirection(useLocale())
  const hintId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const vocabulary = useAgentVocabulary(agentType)
  const parsed = useMemo(
    () => parsePermissionToolCall(permission?.tool_call),
    [permission?.tool_call]
  )
  // Claude Code's auto mode classifier blocked the call, and the adapter asks
  // whether to let it through (see `@/lib/auto-mode-block`).
  const autoModeBlock = useMemo(
    () => parseAutoModeBlockRequest(permission?.tool_call),
    [permission?.tool_call]
  )
  const autoModeRule = autoModeBlock?.rule
    ? autoModeRuleText(autoModeBlock.rule, t)
    : null
  // Both the grant list and the buttons below read this, so the two never
  // disagree about what an option is called. An auto mode block's options get
  // their names in the reader's language: the adapter's are English.
  const options = useMemo(() => {
    const named = vocabulary.permissionOptions(permission?.options ?? [])
    if (!autoModeBlock) return named
    return named.map((opt) => {
      switch (opt.option_id) {
        case AUTO_MODE_BLOCK_OPTION_IDS.keepBlocked:
          return { ...opt, name: t("autoModeKeepBlocked") }
        case AUTO_MODE_BLOCK_OPTION_IDS.allowOnce:
          return { ...opt, name: t("autoModeAllowOnce") }
        case AUTO_MODE_BLOCK_OPTION_IDS.allowAlways:
          return autoModeRule
            ? { ...opt, name: t("autoModeAllowAlways", { rule: autoModeRule }) }
            : opt
        case AUTO_MODE_BLOCK_OPTION_IDS.allowProject:
          return autoModeRule && autoModeBlock.project
            ? {
                ...opt,
                name: t("autoModeAllowProject", {
                  rule: autoModeRule,
                  file: autoModeBlock.project.file,
                }),
              }
            : opt
        default:
          return opt
      }
    })
  }, [permission?.options, vocabulary, autoModeBlock, autoModeRule, t])
  // What each option would actually grant, keyed by option id. Empty for every
  // agent that ships no option-level `_meta.permission` — which, on the pinned
  // adapter versions, is ALL of them: codex dropped `changes[]` in 1.7.0 and
  // claude in 0.73.0, both moving the grant text into the option name and the
  // reason into a request-level block (hoisted onto the tool call by the
  // backend, and read as `_meta.permission.title` below). Non-empty only for a
  // user-pinned codex 1.1.8–1.6.2 or claude 0.64.1–0.72.0.
  const optionChanges = useMemo(() => {
    const out: Record<string, PermissionOptionChange[]> = {}
    for (const opt of permission?.options ?? []) {
      const changes = parsePermissionOptionChanges(opt.meta)
      if (changes.length > 0) out[opt.option_id] = changes
    }
    return out
  }, [permission?.options])
  // Keyboard: focus lands on the default option when a request arrives (never
  // from someone typing), and ↑ in an empty composer comes back here. Off
  // screen (a background tab) it takes neither focus nor keys.
  useCardArrivalFocus(rootRef, permission?.request_id ?? null, autoFocus)
  useComposerHandoff(rootRef, permission != null)
  const guardKeys = useCardKeyGuard(rootRef)
  // The height the user dragged permission requests to (docked) caps the
  // body.
  const {
    active: resizable,
    height: chosenHeight,
    bodyRef,
    handleProps: resizeHandle,
  } = usePromptCardResize({
    kind: "permission",
    dock,
    cardRef: rootRef,
    sizing: "content",
    enabled: permission != null,
  })
  if (!permission) return null

  // Approvals are surfaced one at a time (backend FIFO), so the count of the
  // ones still behind this card has to be visible or they read as a hang.
  const queued = permission.queued ?? 0
  const hasOptionChanges = Object.keys(optionChanges).length > 0
  const isPlanApproval = isClaudePlanApproval(options)

  const hasFileChanges = parsed.fileChanges.length > 0
  const hasPlan =
    parsed.planEntries.length > 0 || Boolean(parsed.planExplanation)
  const hasPlanMarkdown = Boolean(parsed.planMarkdown)
  const hasAllowedPrompts = parsed.allowedPrompts.length > 0
  const hasWeb = Boolean(parsed.url) || Boolean(parsed.query)
  // A Claude Code sandbox asking to let a command reach a host. The request
  // is only that host, so it gets the CLI's own framing rather than a dump of
  // the request: what is being asked, and of which host.
  const networkHost = parsed.networkHost
  const hasOtherStructured =
    Boolean(networkHost) ||
    Boolean(parsed.command) ||
    hasFileChanges ||
    hasPlan ||
    hasPlanMarkdown ||
    hasAllowedPrompts ||
    Boolean(parsed.modeTarget) ||
    hasWeb
  // Agent-provided description (ACP `content` text). Shown only when no richer
  // structured view exists, so it replaces the raw-JSON fallback for agents
  // like Kimi Code that carry the request text in `content` rather than
  // `rawInput`, while leaving command/diff/plan dialogs untouched.
  const hasContentText = Boolean(parsed.contentText)
  const hasStructured = hasOtherStructured || hasContentText

  const defaultIndex = defaultPermissionOptionIndex(
    options,
    parsed.defaultToNo,
    isPlanApproval
  )
  // Where the keyboard enters: the default option, else the first one —
  // except on a defaultToNo ask with no decline to land on.
  const entryIndex =
    defaultIndex >= 0 ? defaultIndex : parsed.defaultToNo ? -1 : 0

  const respond = (optionId: string) => {
    // With the last request answered the keyboard goes back to the composer;
    // while more are queued it stays here for the next one.
    const returnFocus =
      queued > 0 ? null : focusComposerAfterAnswer(rootRef.current)
    onRespond(permission.request_id, optionId)
    returnFocus?.()
  }

  // 1-9 answer with that option, arrows move between the options, Enter and
  // Space press the focused one (natively), Esc goes back to the composer and
  // never answers.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || isImeCompositionKey(e)) return
    if (e.key === "Escape") {
      if (focusComposerFrom(rootRef.current)) {
        e.preventDefault()
        e.stopPropagation()
      }
      return
    }
    if (e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target)) return
    // A held key repeats; one press must never answer this request and then
    // the next one in the queue.
    if (e.repeat && (e.key === "Enter" || e.key === " " || DIGIT.test(e.key))) {
      e.preventDefault()
      return
    }
    const buttons = Array.from(
      rootRef.current?.querySelectorAll<HTMLButtonElement>(
        "[data-permission-option]"
      ) ?? []
    )
    if (DIGIT.test(e.key)) {
      const index = Number(e.key) - 1
      const opt = options[index]
      if (!opt) return
      e.preventDefault()
      // A defaultToNo ask must not be approvable by one stray key: the number
      // of an approval only moves to it, and Enter there confirms.
      if (parsed.defaultToNo && !isRejectOption(opt)) buttons[index]?.focus()
      else respond(opt.option_id)
      return
    }
    const horizontal = e.key === "ArrowLeft" || e.key === "ArrowRight"
    if (!horizontal && e.key !== "ArrowUp" && e.key !== "ArrowDown") return
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement)
    // Focus in the body (a code block, a link) keeps its own arrows.
    if (at < 0) return
    const forward = horizontal
      ? (e.key === "ArrowRight") === (dir === "ltr")
      : e.key === "ArrowDown"
    e.preventDefault()
    buttons[(at + (forward ? 1 : -1) + buttons.length) % buttons.length].focus()
  }

  return (
    // What the agent wants to run or change is read like the transcript, so
    // the card follows the chat text size (see `.chat-text-scope`).
    <div
      ref={rootRef}
      role="group"
      aria-label={parsed.description ?? parsed.title}
      aria-describedby={hintId}
      onKeyDownCapture={guardKeys}
      onKeyDown={onKeyDown}
      className={cn(
        CHAT_TEXT_SCOPE_CLASS,
        "mx-4 mb-3 rounded-xl border border-border/70 bg-card/95 p-3 shadow-sm",
        resizable && "relative"
      )}
    >
      {resizable && <PromptCardResizeHandle {...resizeHandle} />}
      <p id={hintId} className="sr-only">
        {t("keyboardHint")}
      </p>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-1.5 text-sm font-medium">
            {autoModeBlock ? (
              <ShieldX
                className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400"
                data-testid="auto-mode-block-icon"
              />
            ) : (
              <ShieldAlert className="h-4 w-4 shrink-0 text-amber-500" />
            )}
            {/* Prefer the human-readable description (claude-agent-acp
                0.63–0.72 `_meta.claudeCode.title`, else `_meta.permission.title`
                — codex ≥1.7.0 and claude ≥0.73.0, whose permission tool calls
                carry no `claudeCode` block at all) over the raw title (the
                shell command, which the command block below already shows).
                `parsePermissionToolCall` also drops a description that IS that
                command, which is what claude-agent-acp ≥0.79.0 puts there. */}
            <span
              dir={
                networkHost
                  ? undefined
                  : detectTextDirection(parsed.description ?? parsed.title)
              }
              className="truncate"
            >
              {networkHost
                ? t("networkRequest")
                : (parsed.description ?? parsed.title)}
            </span>
          </div>
          {/* The agent's own reason for asking, when it gave one — strictly
              more informative than the boilerplate subtitle it replaces, and
              the only place codex-acp ≥1.7.0 still carries it. Wraps rather
              than truncating: this is the sentence the decision rests on. */}
          <p
            dir={detectTextDirection(parsed.reason)}
            className="text-xs text-muted-foreground"
          >
            {autoModeBlock
              ? t("autoModeBlockedSubtitle", { reason: autoModeBlock.reason })
              : (parsed.reason ??
                (networkHost ? t("networkQuestion") : t("subtitle")))}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {/* Only one card shows at a time, so without this the remaining
              approvals look like the agent has stopped responding. */}
          {queued > 0 ? (
            <Badge
              variant="secondary"
              className={cn("text-3xs tabular-nums", CHAT_TEXT_BADGE_CLASS)}
            >
              {t("queuedCount", { count: queued })}
            </Badge>
          ) : null}
          <Badge
            variant="outline"
            className={cn("text-3xs", CHAT_TEXT_BADGE_CLASS)}
          >
            {autoModeBlock
              ? t("kindAutoModeBlock")
              : networkHost
                ? t("kindNetwork")
                : formatKindLabel(parsed.normalizedKind, t("kindFallbackTool"))}
          </Badge>
        </div>
      </div>

      <div
        ref={bodyRef}
        style={promptCardBodyStyle(chosenHeight, "content")}
        className={cn(
          "mt-3 space-y-2 overflow-y-auto pr-1",
          chosenHeight === null && "max-h-[min(36vh,18rem)]"
        )}
      >
        {/* What each answer to an auto mode block does: the buttons alone
            cannot say that "Allow once" means a retry, or how long "Always
            allow" lasts. */}
        {autoModeBlock && (
          <ul
            data-testid="auto-mode-block-explainer"
            className="space-y-1 rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-xs text-foreground/90"
          >
            <li>{t("autoModeExplainKeep")}</li>
            <li>{t("autoModeExplainOnce")}</li>
            {autoModeRule && (
              <li>{t("autoModeExplainAlways", { rule: autoModeRule })}</li>
            )}
            {autoModeRule && autoModeBlock.project && (
              <li data-testid="auto-mode-block-project">
                {t("autoModeExplainProject", { rule: autoModeRule })}{" "}
                <span className="font-mono break-all" dir="ltr">
                  {autoModeBlock.project.file}
                </span>{" "}
                <span className="font-mono break-all" dir="ltr">
                  ({autoModeBlock.project.rule})
                </span>
              </li>
            )}
          </ul>
        )}

        {networkHost && (
          <div className="flex items-center gap-2 rounded-md border border-border/60 bg-muted/20 p-2 text-xs">
            <GlobeLock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="text-muted-foreground">{t("networkHost")}</span>
            <span className="break-all font-mono text-foreground/90" dir="ltr">
              {networkHost}
            </span>
          </div>
        )}

        {parsed.command && (
          <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2">
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <Terminal className="h-3.5 w-3.5" />
              <span>{t("command")}</span>
            </div>
            <CodeBlock code={parsed.command} language="bash" />
            {parsed.cwd && (
              <div className="break-all text-xs text-muted-foreground">
                {t("cwd", { cwd: parsed.cwd })}
              </div>
            )}
          </div>
        )}

        {hasFileChanges && parsed.diffPreview && (
          <UnifiedDiffPreview diffText={parsed.diffPreview} />
        )}

        {hasPlan && (
          <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2">
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <ListTodo className="h-3.5 w-3.5" />
              <span>{t("plan")}</span>
            </div>
            {parsed.planExplanation && (
              <p className="text-xs text-foreground/90">
                {parsed.planExplanation}
              </p>
            )}
            {parsed.planEntries.length > 0 && (
              <div className="space-y-1 rounded-md bg-muted/40 p-2">
                {parsed.planEntries.map((entry, index) => (
                  <div key={`${entry.text}-${index}`} className="text-xs">
                    <span
                      dir={detectTextDirection(entry.text)}
                      className="text-foreground/90"
                    >
                      {entry.text}
                    </span>
                    {entry.status && (
                      <span className="ml-2 text-muted-foreground">
                        ({entry.status})
                      </span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {hasPlanMarkdown && (
          <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2">
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <FileText className="h-3.5 w-3.5" />
              <span>{t("plan")}</span>
            </div>
            <div className="text-sm prose prose-sm dark:prose-invert max-w-none [&_ul]:list-inside [&_ol]:list-inside">
              <MessageResponse>{parsed.planMarkdown!}</MessageResponse>
            </div>
          </div>
        )}

        {hasAllowedPrompts && (
          <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2">
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <Terminal className="h-3.5 w-3.5" />
              <span>{t("allowedActions")}</span>
            </div>
            <div className="space-y-1 rounded-md bg-muted/40 p-2">
              {parsed.allowedPrompts.map((item, index) => (
                <div
                  key={`${item.prompt}-${index}`}
                  className="flex items-center gap-2 text-xs"
                >
                  {item.tool && (
                    <Badge
                      variant="outline"
                      className={cn("shrink-0 text-3xs", CHAT_TEXT_BADGE_CLASS)}
                    >
                      {item.tool}
                    </Badge>
                  )}
                  <span className="text-foreground/90">{item.prompt}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {parsed.modeTarget && (
          <div className="rounded-md border border-border/60 bg-muted/20 p-2 text-xs">
            <div className="flex items-center gap-1 text-muted-foreground">
              <Compass className="h-3.5 w-3.5" />
              <span>{t("targetMode", { mode: parsed.modeTarget })}</span>
            </div>
          </div>
        )}

        {hasWeb && (
          <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2">
            {parsed.url && (
              <div className="flex items-center gap-2 text-xs">
                <Globe className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="break-all font-mono text-foreground/90">
                  {parsed.url}
                </span>
              </div>
            )}
            {parsed.query && (
              <div className="flex items-center gap-2 text-xs">
                <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="break-all text-foreground/90">
                  {parsed.query}
                </span>
              </div>
            )}
            {parsed.prompt && (
              <div className="mt-1 text-xs text-muted-foreground">
                <MessageResponse>{parsed.prompt}</MessageResponse>
              </div>
            )}
          </div>
        )}

        {/* What the buttons below would actually grant (codex-acp ≥1.1.8 /
            claude-agent-acp ≥0.64.1 `_meta.permission.changes`). Kept OUT of the
            buttons: a grant list inside a filled button turns every option into
            a full-width block of small text on the accent colour, and claude
            attaches one to every request. As the last body section it sits
            directly above the options it describes, and a pathological list
            scrolls with the rest instead of pushing the buttons off screen. */}
        {hasOptionChanges && (
          <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2">
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <KeyRound className="h-3.5 w-3.5" />
              <span>{t("optionGrants")}</span>
            </div>
            <div className="space-y-2 rounded-md bg-muted/40 p-2">
              {options.map((opt) => {
                const changes = optionChanges[opt.option_id] ?? []
                if (changes.length === 0) return null
                return (
                  <div key={opt.option_id} className="space-y-1">
                    {/* Names the button, since only some options carry a list
                        (claude tags the always-allow one alone). */}
                    <div className="text-xs font-medium text-foreground/90">
                      {opt.name}
                    </div>
                    {changes.map((change, index) => (
                      <div
                        key={index}
                        className="flex items-start gap-2 text-xs"
                      >
                        {/* Duration first, so it reads as a scannable column —
                            only codex states it in its own sentences, and
                            "Always Allow" alone never says whether the rule
                            dies with the session or lands in committed
                            settings. */}
                        {change.scope && (
                          <Badge
                            variant="outline"
                            className={cn(
                              "shrink-0 text-3xs",
                              CHAT_TEXT_BADGE_CLASS
                            )}
                          >
                            {t(CHANGE_SCOPE_LABEL_KEYS[change.scope])}
                          </Badge>
                        )}
                        <span
                          dir={detectTextDirection(change.description)}
                          className="min-w-0 break-words text-foreground/90"
                        >
                          {change.description}
                        </span>
                      </div>
                    ))}
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {!hasOtherStructured && parsed.contentText && (
          <div className="rounded-md border border-border/60 bg-muted/20 p-2 text-xs text-foreground/90">
            <MessageResponse>{parsed.contentText}</MessageResponse>
          </div>
        )}

        {/* Nothing above applies (an MCP tool's call, say): its parameters
            one by one, a long text with its line breaks — not the whole call
            as escaped JSON. Every input field is listed, a nested one under
            its parent's name; the whole request's JSON (what lies outside the
            input too) stays one click away below. */}
        {!hasStructured && parsed.inputFields.length > 0 && (
          <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2 text-xs">
            {parsed.inputNote && (
              <p className="text-muted-foreground">{parsed.inputNote}</p>
            )}
            <dl className="space-y-1.5">
              {parsed.inputFields.map((field) => (
                <div
                  key={JSON.stringify(field.path)}
                  className={
                    field.multiline ? "space-y-0.5" : "flex items-start gap-2"
                  }
                >
                  <dt
                    className="shrink-0 font-mono text-muted-foreground"
                    dir="ltr"
                  >
                    {field.path.map((name, index) => (
                      <span key={index}>
                        {index > 0 && (
                          <span aria-hidden className="px-0.5 opacity-60">
                            ›
                          </span>
                        )}
                        {name}
                      </span>
                    ))}
                  </dt>
                  <dd
                    className={
                      field.multiline
                        ? "whitespace-pre-wrap break-words rounded bg-muted/40 p-1.5 text-foreground/90"
                        : "min-w-0 whitespace-pre-wrap break-words text-foreground/90"
                    }
                  >
                    {field.value}
                  </dd>
                </div>
              ))}
            </dl>
            <details>
              <summary className="cursor-pointer text-muted-foreground">
                JSON
              </summary>
              <pre className="mt-1 whitespace-pre-wrap break-all text-foreground/90">
                {parsed.jsonPreview}
              </pre>
            </details>
          </div>
        )}

        {!hasStructured && parsed.inputFields.length === 0 && (
          <pre className="rounded-md border border-border/60 bg-muted/20 p-2 text-xs whitespace-pre-wrap break-all text-foreground/90">
            {parsed.jsonPreview}
          </pre>
        )}
      </div>

      {/* `_meta.permission.defaultToNo` (claude-agent-acp ≥0.77.0) marks an ask
          that "must not be approvable by a stray keystroke". The keyboard
          honours it — focus and bare Enter land on the decline, and an
          approval's number only moves to it — and so does the emphasis, which
          otherwise puts the filled button on "Allow". Inverting it keeps every
          option one click away while making the decline the one the eye lands
          on. */}
      <div className="mt-3 flex flex-wrap gap-2">
        {options.map((opt, index) => {
          const isReject = isRejectOption(opt)
          // Claude Code's plan card offers several approvals that leave the
          // session in different modes. The backend leads with the mode to
          // continue in, so that one alone is the primary button.
          const emphasized = parsed.defaultToNo
            ? isReject
            : isPlanApproval
              ? index === 0 && !isReject
              : !isReject
          return (
            <Button
              key={opt.option_id}
              data-permission-option=""
              data-card-entry={index === entryIndex ? "" : undefined}
              variant={emphasized ? "default" : "outline"}
              className="h-auto min-h-9 whitespace-normal break-words text-left"
              onClick={() => respond(opt.option_id)}
            >
              {opt.name}
              {index < 9 && <Keycap className="ms-1">{index + 1}</Keycap>}
              {index === defaultIndex && <Keycap>↵</Keycap>}
            </Button>
          )
        })}
      </div>
    </div>
  )
}
