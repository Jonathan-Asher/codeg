import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  type ReactNode,
  type Ref,
} from "react"
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it, vi } from "vitest"

// The same three stand-ins as `ModelOptionList`'s suite: the zoom level (the
// panes are sized in rem), a Virtualizer that renders every row (virtua renders
// none without layout), and a ScrollArea that reports its viewport.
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
import {
  PROVIDER_PREF_STORAGE_KEY,
  providerPanes,
} from "@/lib/model-provider-panes"
import type { ModelOptionGroup } from "@/lib/model-config-groups"
import {
  ProviderModelPicker,
  type ProviderModelPickerProps,
} from "./provider-model-picker"

const opt = (value: string, name: string) => ({
  value,
  name,
  description: null,
})

// Pi with four providers, as the composer hands it over.
const GROUPS: ModelOptionGroup[] = [
  {
    key: "mistral",
    name: "Mistral",
    options: [
      opt("mistral/zai-glm-5-3", "GLM 5.3"),
      opt("mistral/devstral-2512", "Devstral 2"),
    ],
  },
  {
    key: "fireworks",
    name: "Fireworks",
    options: [
      opt("fireworks/glm-5p3", "GLM 5.3"),
      opt("fireworks/kimi-k3", "Kimi K3"),
      opt("fireworks/qwen-4", "Qwen 4"),
    ],
  },
  {
    key: "baseten",
    name: "BaseTen",
    options: [
      opt("baseten/zai-org/GLM-5.3", "GLM 5.3"),
      opt("baseten/zai-org/GLM-5.3-Fast", "GLM 5.3 Fast"),
    ],
  },
  {
    key: "inco",
    name: "Inco",
    options: [
      opt("inco/glm-5.3", "GLM 5.3"),
      opt("inco/glm-5.3:fast", "GLM 5.3 FAST"),
    ],
  },
]
const PANES = providerPanes(GROUPS)!
const MSG = enMessages.ModelPicker

afterEach(() => {
  cleanup()
  localStorage.clear()
})

function renderPicker(overrides: Partial<ProviderModelPickerProps> = {}) {
  const onSelect = vi.fn()
  const props: ProviderModelPickerProps = {
    panes: PANES,
    currentValue: "baseten/zai-org/GLM-5.3",
    onSelect,
    agentType: "pi",
    searchPlaceholder: "Search models...",
    searchAriaLabel: "Search models",
    listAriaLabel: "Model",
    emptyLabel: "No models found",
    ...overrides,
  }
  const view = render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <ProviderModelPicker {...props} />
    </NextIntlClientProvider>
  )
  return { onSelect, view }
}

const search = () => screen.getByRole("combobox", { name: "Search models" })
const providerList = () => screen.getByRole("listbox", { name: MSG.providers })
const modelList = () => screen.getByRole("listbox", { name: "Model" })
const providerNames = () =>
  within(providerList())
    .getAllByRole("option")
    .map((option) => option.title)
const chosenProvider = () =>
  within(providerList())
    .getAllByRole("option")
    .find((option) => option.getAttribute("aria-selected") === "true")?.title
const modelNames = () =>
  within(modelList())
    .getAllByRole("option")
    .map((option) => option.textContent)
const activeName = () =>
  document.getElementById(search().getAttribute("aria-activedescendant") ?? "")
    ?.textContent

describe("ProviderModelPicker — the panes", () => {
  it("lists the providers by name, with how many models each has", () => {
    renderPicker()
    expect(providerNames()).toEqual(["Mistral", "Fireworks", "BaseTen", "Inco"])
    const fireworks = within(providerList()).getByRole("option", {
      name: "Fireworks, 3 models",
    })
    expect(fireworks).toHaveTextContent("3")
  })

  it("opens on the provider of the current model, with that model checked", () => {
    renderPicker()
    expect(chosenProvider()).toBe("BaseTen")
    expect(modelNames()).toEqual(["GLM 5.3", "GLM 5.3 Fast"])
    expect(
      within(modelList()).getByRole("option", { name: /^GLM 5\.3$/ })
    ).toHaveAttribute("aria-selected", "true")
    // The cursor starts on it: Enter right away keeps the model.
    expect(activeName()).toBe("GLM 5.3")
    // The provider serving it stays marked while another is browsed.
    expect(
      within(providerList()).getByRole("option", { name: /BaseTen/ })
    ).toHaveAttribute("aria-current", "true")
  })

  it("shows another provider's models on a click, and picks from them", async () => {
    const user = userEvent.setup()
    const { onSelect } = renderPicker()
    await user.click(
      within(providerList()).getByRole("option", { name: /Fireworks/ })
    )
    expect(chosenProvider()).toBe("Fireworks")
    expect(modelNames()).toEqual(["GLM 5.3", "Kimi K3", "Qwen 4"])
    // The current model's provider keeps its mark.
    expect(
      within(providerList()).getByRole("option", { name: /BaseTen/ })
    ).toHaveAttribute("aria-current", "true")
    await user.click(
      within(modelList()).getByRole("option", { name: "Kimi K3" })
    )
    expect(onSelect).toHaveBeenCalledWith("fireworks/kimi-k3")
  })

  it("remembers the provider last looked at, per agent", async () => {
    const user = userEvent.setup()
    renderPicker()
    await user.click(
      within(providerList()).getByRole("option", { name: /Inco/ })
    )
    expect(
      JSON.parse(localStorage.getItem(PROVIDER_PREF_STORAGE_KEY) ?? "{}")
    ).toEqual({ pi: "inco" })
    cleanup()
    // With no model in use, the picker opens where it was left.
    renderPicker({ currentValue: null })
    expect(chosenProvider()).toBe("Inco")
    cleanup()
    // The current model's provider still comes first.
    renderPicker()
    expect(chosenProvider()).toBe("BaseTen")
    cleanup()
    // Another agent has its own.
    renderPicker({ currentValue: null, agentType: "open_code" })
    expect(chosenProvider()).toBe("Mistral")
  })
})

describe("ProviderModelPicker — search", () => {
  it("searches every provider, under the providers' names", async () => {
    const user = userEvent.setup()
    renderPicker()
    await user.type(search(), "glm 5.3 fast")
    const rows = within(modelList()).getAllByRole("option")
    expect(rows.map((row) => row.textContent)).toEqual([
      "GLM 5.3 Fast",
      "GLM 5.3 FAST",
    ])
    // Grouped under their providers.
    expect(within(modelList()).getByText("BaseTen")).toBeInTheDocument()
    expect(within(modelList()).getByText("Inco")).toBeInTheDocument()
    // The provider pane counts the matches.
    expect(
      within(providerList()).getByRole("option", { name: "Inco, 1 match" })
    ).toBeInTheDocument()
    expect(
      within(providerList()).getByRole("option", {
        name: "Mistral, no matches",
      })
    ).toHaveAttribute("aria-disabled", "true")
  })

  it("finds a provider's models by the provider's name", async () => {
    const user = userEvent.setup()
    renderPicker()
    await user.type(search(), "fireworks")
    expect(modelNames()).toEqual(["GLM 5.3", "Kimi K3", "Qwen 4"])
  })

  it("goes back to the browsed provider when the query is cleared", async () => {
    const user = userEvent.setup()
    renderPicker()
    await user.click(
      within(providerList()).getByRole("option", { name: /Mistral/ })
    )
    await user.type(search(), "kimi")
    expect(modelNames()).toEqual(["Kimi K3"])
    // While searching, the provider shown is the one of the match.
    expect(chosenProvider()).toBe("Fireworks")
    await user.clear(search())
    expect(chosenProvider()).toBe("Mistral")
    expect(modelNames()).toEqual(["GLM 5.3", "Devstral 2"])
  })

  it("picks the first match with Enter", async () => {
    const user = userEvent.setup()
    const { onSelect } = renderPicker()
    await user.type(search(), "qwen{Enter}")
    expect(onSelect).toHaveBeenCalledWith("fireworks/qwen-4")
  })

  it("says so when nothing matches", async () => {
    const user = userEvent.setup()
    renderPicker()
    await user.type(search(), "zzzz")
    expect(screen.getByText("No models found")).toBeInTheDocument()
    expect(screen.queryByRole("listbox", { name: "Model" })).toBeNull()
  })
})

describe("ProviderModelPicker — keyboard", () => {
  it("moves within the models with ↑/↓ and picks with Enter", async () => {
    const user = userEvent.setup()
    const { onSelect } = renderPicker()
    await user.click(search())
    await user.keyboard("{ArrowDown}")
    expect(activeName()).toBe("GLM 5.3 Fast")
    await user.keyboard("{ArrowUp}{ArrowUp}")
    expect(activeName()).toBe("GLM 5.3")
    await user.keyboard("{ArrowDown}{Enter}")
    expect(onSelect).toHaveBeenCalledWith("baseten/zai-org/GLM-5.3-Fast")
  })

  it("moves to the providers with ←, through them with ↑/↓, and back with →", async () => {
    const user = userEvent.setup()
    const { onSelect } = renderPicker()
    await user.click(search())
    await user.keyboard("{ArrowLeft}")
    // The combobox now points into the provider list.
    expect(search()).toHaveAttribute("aria-controls", providerList().id)
    expect(activeName()).toContain("BaseTen")
    await user.keyboard("{ArrowUp}")
    expect(chosenProvider()).toBe("Fireworks")
    expect(modelNames()).toEqual(["GLM 5.3", "Kimi K3", "Qwen 4"])
    await user.keyboard("{ArrowRight}")
    expect(search()).toHaveAttribute("aria-controls", modelList().id)
    await user.keyboard("{ArrowDown}{Enter}")
    expect(onSelect).toHaveBeenCalledWith("fireworks/kimi-k3")
  })

  it("moves between the panes with Tab and Shift+Tab, then leaves", () => {
    renderPicker()
    const input = search()
    input.focus()
    // Models → providers.
    expect(fireEvent.keyDown(input, { key: "Tab", shiftKey: true })).toBe(false)
    expect(input).toHaveAttribute("aria-controls", providerList().id)
    // Shift+Tab again leaves the picker (not prevented).
    expect(fireEvent.keyDown(input, { key: "Tab", shiftKey: true })).toBe(true)
    // Providers → models.
    expect(fireEvent.keyDown(input, { key: "Tab" })).toBe(false)
    expect(input).toHaveAttribute("aria-controls", modelList().id)
    // Tab again leaves the picker.
    expect(fireEvent.keyDown(input, { key: "Tab" })).toBe(true)
  })

  it("opens a provider's models with Enter, without picking one", async () => {
    const user = userEvent.setup()
    const { onSelect } = renderPicker()
    await user.click(search())
    await user.keyboard("{ArrowLeft}{End}{Enter}")
    expect(onSelect).not.toHaveBeenCalled()
    expect(chosenProvider()).toBe("Inco")
    expect(search()).toHaveAttribute("aria-controls", modelList().id)
    expect(activeName()).toBe("GLM 5.3")
  })

  it("leaves ←/→ to the caret while there is a query", () => {
    renderPicker()
    const input = search()
    fireEvent.change(input, { target: { value: "glm" } })
    expect(fireEvent.keyDown(input, { key: "ArrowLeft" })).toBe(true)
    expect(input).toHaveAttribute("aria-controls", modelList().id)
  })

  it("leaves Esc to the popover around it", () => {
    renderPicker()
    expect(fireEvent.keyDown(search(), { key: "Escape" })).toBe(true)
  })

  it("sends a letter typed on a row to the search box", () => {
    renderPicker()
    const row = within(modelList()).getByRole("option", {
      name: /^GLM 5\.3$/,
    })
    row.focus()
    fireEvent.keyDown(row, { key: "k" })
    expect(search()).toHaveFocus()
  })

  it("ignores Enter while an IME composition is in flight", () => {
    const { onSelect } = renderPicker()
    fireEvent.keyDown(search(), { key: "Enter", isComposing: true })
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("swaps ← and → in a right-to-left layout", async () => {
    const user = userEvent.setup()
    renderPicker()
    const root = document.querySelector<HTMLElement>(
      '[data-slot="provider-model-picker"]'
    )!
    root.style.direction = "rtl"
    await user.click(search())
    // In RTL the providers sit on the right.
    await user.keyboard("{ArrowRight}")
    expect(search()).toHaveAttribute("aria-controls", providerList().id)
  })
})

describe("ProviderModelPicker — narrow", () => {
  it("puts the providers in a strip above the models", () => {
    renderPicker({ layout: "narrow" })
    expect(
      document.querySelector('[data-slot="provider-model-picker"]')
    ).toHaveAttribute("data-layout", "narrow")
    expect(providerList()).toHaveAttribute("aria-orientation", "horizontal")
    expect(providerNames()).toEqual(["Mistral", "Fireworks", "BaseTen", "Inco"])
    expect(chosenProvider()).toBe("BaseTen")
    // The strip comes before the list.
    expect(
      providerList().compareDocumentPosition(modelList()) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it("steps through the providers with ←/→, the list keeping the keyboard", async () => {
    const user = userEvent.setup()
    const { onSelect } = renderPicker({ layout: "narrow" })
    await user.click(search())
    await user.keyboard("{ArrowRight}")
    expect(chosenProvider()).toBe("Inco")
    await user.keyboard("{ArrowLeft}{ArrowLeft}")
    expect(chosenProvider()).toBe("Fireworks")
    expect(search()).toHaveAttribute("aria-controls", modelList().id)
    await user.keyboard("{ArrowDown}{Enter}")
    expect(onSelect).toHaveBeenCalledWith("fireworks/kimi-k3")
  })

  it("leaves Tab alone", () => {
    renderPicker({ layout: "narrow" })
    expect(fireEvent.keyDown(search(), { key: "Tab", shiftKey: true })).toBe(
      true
    )
  })

  it("is the layout an unmeasured picker does not take", () => {
    // jsdom lays nothing out (width 0): two panes, as on a desktop popover.
    renderPicker()
    expect(
      document.querySelector('[data-slot="provider-model-picker"]')
    ).toHaveAttribute("data-layout", "wide")
  })
})
