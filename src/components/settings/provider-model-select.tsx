"use client"

import { useId, useState, type Ref } from "react"
import { Check, ChevronDownIcon } from "lucide-react"
import { useTranslations } from "next-intl"

import { ProviderModelPicker } from "@/components/chat/provider-model-picker"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { useScrollbarSafeDismiss } from "@/hooks/use-scrollbar-safe-dismiss"
import type { ProviderPane } from "@/lib/model-provider-panes"
import { cn } from "@/lib/utils"

export interface ProviderModelSelectProps {
  panes: ProviderPane[]
  /** The picked model, or `null` for none (the default item, or nothing yet). */
  value: string | null
  /** The agent's own model, whose provider the picker opens on while nothing
   *  is picked. */
  defaultValue?: string | null
  onChange: (value: string | null) => void
  /** What the trigger shows for `value`. */
  valueLabel: string | null
  /** The `override` variant's first item ("Default (GLM 5.3 · Mistral)"):
   *  picking it stores nothing. Omitted, nothing can be un-picked. */
  defaultLabel?: string | null
  /** The trigger's text while nothing is picked and there is no default. */
  placeholder: string
  /** The row's name, the trigger's accessible name. */
  label: string
  agentType?: string | null
  recommendedValue?: string | null
  recommendedLabel?: string
  className?: string
  disabled?: boolean
  invalid?: boolean
  triggerRef?: Ref<HTMLButtonElement>
}

/** Whether the device has a precise pointer: there, a picker opened to search
 *  can take the keyboard straight away; on touch, focusing its search box would
 *  raise the on-screen keyboard over the list. */
function hasFinePointer(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return true
  return !window.matchMedia("(pointer: coarse)").matches
}

/**
 * A settings row's model control for an agent that serves models through
 * several providers: a trigger drawn like the other rows' `Select`, opening the
 * two-pane `ProviderModelPicker` (providers, then their models) instead of one
 * long list of every provider's models. A pick closes it, as a Select's does.
 */
export function ProviderModelSelect({
  panes,
  value,
  defaultValue = null,
  onChange,
  valueLabel,
  defaultLabel = null,
  placeholder,
  label,
  agentType = null,
  recommendedValue = null,
  recommendedLabel,
  className,
  disabled,
  invalid,
  triggerRef,
}: ProviderModelSelectProps) {
  const t = useTranslations("Folder.chat.messageInput")
  const [open, setOpen] = useState(false)
  const contentId = useId()
  const { contentRef, onPointerDownOutside, onFocusOutside } =
    useScrollbarSafeDismiss()
  const choose = (next: string | null) => {
    setOpen(false)
    if (next !== value) onChange(next)
  }
  const shown =
    value !== null ? (valueLabel ?? value) : (defaultLabel ?? placeholder)
  const muted = value === null

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          ref={triggerRef}
          type="button"
          // A combobox, like the `Select` triggers of the rows around it.
          role="combobox"
          aria-expanded={open}
          aria-controls={contentId}
          data-slot="select-trigger"
          data-size="sm"
          aria-label={label}
          aria-invalid={invalid ? true : undefined}
          disabled={disabled}
          className={cn(
            "flex h-8 w-fit items-center justify-between gap-1.5 rounded-4xl border border-input bg-input/30 px-3 py-2 text-sm whitespace-nowrap transition-colors outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-[3px] aria-invalid:ring-destructive/20 dark:hover:bg-input/50 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40",
            className
          )}
        >
          <span
            data-slot="select-value"
            className={cn("min-w-0 truncate", muted && "text-muted-foreground")}
          >
            {shown}
          </span>
          <ChevronDownIcon className="pointer-events-none size-4 shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        ref={contentRef}
        id={contentId}
        align="end"
        aria-label={label}
        onPointerDownOutside={onPointerDownOutside}
        onFocusOutside={onFocusOutside}
        onOpenAutoFocus={(event) => {
          // The search box takes focus (autoFocus) where typing is cheap; on
          // touch the panel itself does.
          if (hasFinePointer()) return
          event.preventDefault()
          if (event.currentTarget instanceof HTMLElement) {
            event.currentTarget.focus({ preventScroll: true })
          }
        }}
        tabIndex={-1}
        className="max-h-(--radix-popover-content-available-height) w-[34rem] max-w-[calc(100vw-1rem)] gap-0 overflow-hidden p-0"
      >
        {defaultLabel !== null ? (
          <div className="border-b p-1">
            <button
              type="button"
              aria-pressed={value === null}
              onClick={() => choose(null)}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
            >
              <span className="flex size-4 shrink-0 items-center justify-center">
                {value === null ? <Check className="size-4" /> : null}
              </span>
              <span className="min-w-0 truncate">{defaultLabel}</span>
            </button>
          </div>
        ) : null}
        <ProviderModelPicker
          panes={panes}
          currentValue={value}
          fallbackValue={defaultValue}
          recommendedValue={recommendedValue}
          recommendedLabel={recommendedLabel}
          onSelect={choose}
          agentType={agentType}
          searchPlaceholder={t("searchModel")}
          searchAriaLabel={t("searchModelAria")}
          listAriaLabel={label}
          emptyLabel={t("noModels")}
          autoFocus={hasFinePointer()}
          maxHeightRem={20}
        />
      </PopoverContent>
    </Popover>
  )
}
