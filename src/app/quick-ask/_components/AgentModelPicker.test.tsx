import {
  forwardRef,
  useEffect,
  useImperativeHandle,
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
import type { AgentType, SessionConfigOptionInfo } from "@/lib/types"
import { AgentModelPicker } from "./AgentModelPicker"

afterEach(() => {
  cleanup()
  localStorage.clear()
})

function modelOption(
  current: string,
  values: [string, string][]
): SessionConfigOptionInfo {
  return {
    id: "model",
    name: "Model",
    description: null,
    category: "model",
    kind: {
      type: "select",
      current_value: current,
      options: values.map(([value, name]) => ({
        value,
        name,
        description: null,
      })),
      groups: [],
    },
  }
}

const PI_MODELS: [string, string][] = [
  ["mistral/zai-glm-5-3", "mistral/GLM 5.3"],
  ["mistral/devstral-2512", "mistral/Devstral 2"],
  ["fireworks/glm-5p3", "fireworks/GLM 5.3"],
  ["fireworks/kimi-k3", "fireworks/Kimi K3"],
  ["fireworks/qwen-4", "fireworks/Qwen 4"],
  ["baseten/zai-org/GLM-5.3", "baseten/GLM 5.3 (BaseTen)"],
  ["baseten/zai-org/GLM-5.3-Fast", "baseten/GLM 5.3 Fast (BaseTen)"],
  ["inco/glm-5.3", "inco/GLM 5.3 (Inco)"],
  ["inco/glm-5.3:fast", "inco/GLM 5.3 FAST (Inco)"],
]

function renderPicker(
  agentType: AgentType,
  options: SessionConfigOptionInfo[]
) {
  const onValueChange = vi.fn()
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <AgentModelPicker
        agentType={agentType}
        agents={[{ agentType, name: "Agent" }]}
        onAgentChange={vi.fn()}
        agentLocked={false}
        configOptions={options}
        savedValues={{}}
        onValueChange={onValueChange}
        readOnly={false}
        loading={false}
        onOpen={vi.fn()}
      />
    </NextIntlClientProvider>
  )
  return { onValueChange }
}

describe("Quick Ask's model picker", () => {
  it("picks a Pi model provider first", async () => {
    const user = userEvent.setup()
    const { onValueChange } = renderPicker("pi", [
      modelOption("baseten/zai-org/GLM-5.3", PI_MODELS),
    ])
    // The chip names the provider, once.
    expect(screen.getByTestId("qa-model-picker")).toHaveTextContent(
      /GLM 5\.3 · BaseTen$/
    )
    await user.click(screen.getByTestId("qa-model-picker"))
    const list = await screen.findByTestId("qa-model-list")
    const providers = within(list).getByRole("listbox", {
      name: enMessages.ModelPicker.providers,
    })
    expect(
      within(providers).getByRole("option", { selected: true })
    ).toHaveAccessibleName("BaseTen, 2 models")
    await user.click(within(providers).getByRole("option", { name: /^Inco/ }))
    const models = within(list).getByRole("listbox", {
      name: enMessages.QuickAsk.picker.model,
    })
    await user.click(
      within(models).getByRole("option", { name: "GLM 5.3 FAST" })
    )
    expect(onValueChange).toHaveBeenCalledWith("model", "inco/glm-5.3:fast")
  })

  it("keeps the plain list for an agent with one provider", async () => {
    const user = userEvent.setup()
    renderPicker("claude_code", [
      modelOption("opus", [
        ["opus", "Opus 5.5"],
        ["sonnet", "Sonnet 5.5"],
      ]),
    ])
    await user.click(screen.getByTestId("qa-model-picker"))
    const list = await screen.findByTestId("qa-model-list")
    expect(within(list).queryByRole("listbox")).toBeNull()
    expect(
      within(list).getByRole("button", { name: "Sonnet 5.5" })
    ).toBeInTheDocument()
  })
})
