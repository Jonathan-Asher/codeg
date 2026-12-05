import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useState,
  type ReactNode,
  type Ref,
} from "react"
import { cleanup, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it, vi } from "vitest"

// The provider picker's stand-ins, as in its own suite.
vi.mock("@/hooks/use-appearance", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-appearance")>()),
  useZoomLevel: () => ({ zoomLevel: 100, setZoomLevel: () => {} }),
}))

vi.mock("virtua", () => ({
  Virtualizer: forwardRef(function VirtualizerMock(
    props: { children?: ReactNode },
    ref: Ref<{ scrollToIndex: (i: number) => void }>
  ) {
    useImperativeHandle(ref, () => ({ scrollToIndex: vi.fn() }))
    return <>{props.children}</>
  }),
}))

vi.mock("@/components/ui/scroll-area", () => ({
  ScrollArea: ({
    children,
    onViewportRef,
  }: {
    children?: ReactNode
    onViewportRef?: (el: HTMLElement | null) => void
  }) => {
    useEffect(() => {
      onViewportRef?.(document.createElement("div"))
    }, [onViewportRef])
    return <div data-slot="scroll-area">{children}</div>
  },
}))

import enMessages from "@/i18n/messages/en.json"
import type { AgentOptionsSnapshot, SessionConfigOptionInfo } from "@/lib/types"
import {
  findModelRow,
  OverrideOptionRow,
  RequiredOptionRow,
  optionValueLabel,
  useOptionRows,
  type OptionRow,
} from "./agent-options-editor"

const MULTI = enMessages.AcpAgentSettings.multiAgent
const PANES = enMessages.ModelPicker

afterEach(() => {
  cleanup()
  localStorage.clear()
})

// pi-acp's model selector: `provider/model-id` values, `provider/Name` names,
// ten models under four providers.
function piModel(current: string): SessionConfigOptionInfo {
  const model = (value: string, name: string) => ({
    value,
    name,
    description: null,
  })
  return {
    id: "model",
    name: "Model",
    description: null,
    category: "model",
    kind: {
      type: "select",
      current_value: current,
      options: [
        model("mistral/zai-glm-5-3", "mistral/GLM 5.3"),
        model("mistral/devstral-2512", "mistral/Devstral 2"),
        model("fireworks/glm-5p3", "fireworks/GLM 5.3"),
        model("fireworks/kimi-k3", "fireworks/Kimi K3"),
        model("fireworks/qwen-4", "fireworks/Qwen 4"),
        model("baseten/zai-org/GLM-5.3", "baseten/GLM 5.3 (BaseTen)"),
        model("baseten/zai-org/GLM-5.3-Fast", "baseten/GLM 5.3 Fast (BaseTen)"),
        model("inco/glm-5.3", "inco/GLM 5.3 (Inco)"),
        model("inco/glm-5.3:fast", "inco/GLM 5.3 FAST (Inco)"),
        model("inco/glm-5.2", "inco/GLM 5.2 (Inco)"),
      ],
      groups: [],
    },
  }
}

const snapshot = (option: SessionConfigOptionInfo): AgentOptionsSnapshot =>
  ({ config_options: [option], modes: null }) as unknown as AgentOptionsSnapshot

function Rows({
  agentType,
  option,
  children,
}: {
  agentType: string
  option: SessionConfigOptionInfo
  children: (row: OptionRow) => ReactNode
}) {
  const rows = useOptionRows(agentType, snapshot(option))
  const model = rows ? findModelRow(rows) : null
  return model ? <>{children(model)}</> : null
}

function renderWith(node: ReactNode) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {node}
    </NextIntlClientProvider>
  )
}

function OverrideHarness({
  agentType = "pi",
  option = piModel("mistral/zai-glm-5-3"),
  onChange,
}: {
  agentType?: string
  option?: SessionConfigOptionInfo
  onChange: (value: string | null) => void
}) {
  const [value, setValue] = useState<string | null>(null)
  return (
    <Rows agentType={agentType} option={option}>
      {(row) => (
        <OverrideOptionRow
          row={row}
          value={value}
          onChange={(next) => {
            setValue(next)
            onChange(next)
          }}
        />
      )}
    </Rows>
  )
}

describe("Settings — a model row across providers", () => {
  it("names Pi's providers properly and its values with the provider", () => {
    let captured: OptionRow | null = null
    renderWith(
      <Rows agentType="pi" option={piModel("mistral/zai-glm-5-3")}>
        {(row) => {
          captured = row
          return null
        }}
      </Rows>
    )
    const row = captured as unknown as OptionRow
    if (row.kind !== "select") throw new Error("not a select row")
    expect(row.groups.map((group) => group.name)).toEqual([
      "Mistral",
      "Fireworks",
      "BaseTen",
      "Inco",
    ])
    expect(row.providerPanes?.map((pane) => pane.label)).toEqual([
      "Mistral",
      "Fireworks",
      "BaseTen",
      "Inco",
    ])
    expect(
      optionValueLabel(row, "baseten/zai-org/GLM-5.3", { on: "", off: "" })
    ).toBe("GLM 5.3 · BaseTen")
  })

  it("opens the provider picker from the agent-defaults row", async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    renderWith(<OverrideHarness onChange={onChange} />)
    // The agent's own model, named with its provider.
    expect(
      screen.getByText(
        MULTI.agentDefaultHint.replace("{value}", "GLM 5.3 · Mistral")
      )
    ).toBeInTheDocument()
    const trigger = screen.getByRole("combobox", { name: "Model" })
    expect(trigger).toHaveTextContent(
      MULTI.defaultOptionLabel.replace("{value}", "GLM 5.3 · Mistral")
    )
    await user.click(trigger)
    const panel = await screen.findByRole("dialog", { name: "Model" })
    const providers = within(panel).getByRole("listbox", {
      name: PANES.providers,
    })
    // Nothing is overridden: it opens on the agent default's provider.
    expect(
      within(providers).getByRole("option", { selected: true })
    ).toHaveAccessibleName("Mistral, 2 models")
    await user.click(within(providers).getByRole("option", { name: /^Inco/ }))
    const models = within(panel).getByRole("listbox", { name: "Model" })
    await user.click(within(models).getByRole("option", { name: "GLM 5.2" }))
    expect(onChange).toHaveBeenLastCalledWith("inco/glm-5.2")
    // A pick closes the panel, and the trigger names the model and provider.
    expect(screen.queryByRole("dialog", { name: "Model" })).toBeNull()
    expect(trigger).toHaveTextContent("GLM 5.2 · Inco")
    // The Default item clears the override.
    await user.click(trigger)
    const again = await screen.findByRole("dialog", { name: "Model" })
    await user.click(
      within(again).getByRole("button", {
        name: MULTI.defaultOptionLabel.replace("{value}", "GLM 5.3 · Mistral"),
      })
    )
    expect(onChange).toHaveBeenLastCalledWith(null)
  })

  it("asks for a model in the required variant", async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    renderWith(
      <Rows agentType="pi" option={piModel("mistral/zai-glm-5-3")}>
        {(row) => (
          <RequiredOptionRow row={row} value={null} onChange={onChange} />
        )}
      </Rows>
    )
    const trigger = screen.getByRole("combobox", { name: "Model" })
    expect(trigger).toHaveTextContent(MULTI.assistants.selectPlaceholder)
    await user.click(trigger)
    const panel = await screen.findByRole("dialog", { name: "Model" })
    // No "Default" item to fall back to.
    expect(
      within(panel).queryByRole("button", { pressed: true })
    ).not.toBeInTheDocument()
    await user.type(
      within(panel).getByRole("combobox", { name: /search models/i }),
      "kimi{Enter}"
    )
    expect(onChange).toHaveBeenCalledWith("fireworks/kimi-k3")
  })

  it("keeps the plain select for a single provider", () => {
    const flat: SessionConfigOptionInfo = {
      ...piModel("zen/m0"),
      kind: {
        type: "select",
        current_value: "zen/m0",
        options: Array.from({ length: 12 }, (_, i) => ({
          value: `zen/m${i}`,
          name: `Model ${i}`,
          description: null,
        })),
        groups: [],
      },
    }
    renderWith(<OverrideHarness option={flat} onChange={vi.fn()} />)
    const trigger = screen.getByRole("combobox", { name: "Model" })
    // Radix Select's own trigger, not the provider picker's.
    expect(trigger).not.toHaveAttribute("aria-haspopup", "dialog")
  })
})
