import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it, vi } from "vitest"

import {
  UserMessageEditor,
  type UserMessageEditorProps,
} from "./user-message-editor"
import enMessages from "@/i18n/messages/en.json"
import { saveKeepOriginalOnEdit } from "@/lib/edit-message-prefs"

const L = enMessages.Folder.chat.messageList

function renderEditor(props: Partial<UserMessageEditorProps> = {}) {
  const onSave = vi.fn()
  const onCancel = vi.fn()
  const rememberDraft = vi.fn()
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <UserMessageEditor
        draftKey="persisted-user-turn-2"
        initialText="original text"
        recallDraft={() => undefined}
        rememberDraft={rememberDraft}
        images={[]}
        startsNewConversation={false}
        saving={false}
        blocked={null}
        onCancel={onCancel}
        onSave={onSave}
        {...props}
      />
    </NextIntlClientProvider>
  )
  const field = screen.getByRole("textbox", { name: L.editMessage })
  return { field, onSave, onCancel, rememberDraft }
}

describe("UserMessageEditor", () => {
  it("picks up a draft typed into an earlier mount", () => {
    // The transcript is virtualized: scrolled out of view, the editor
    // unmounts, and coming back must not start the edit over.
    const { field } = renderEditor({
      recallDraft: (key) =>
        key === "persisted-user-turn-2" ? "half-edited" : undefined,
    })
    expect(field).toHaveValue("half-edited")
  })

  it("takes focus when opened, but not when it only comes back into view", () => {
    // Scrolling back to an open editor remounts it; the user may be typing in
    // the composer by then.
    const { field } = renderEditor({ takeFocus: () => true })
    expect(field).toHaveFocus()
    cleanup()
    const again = renderEditor({ takeFocus: () => false })
    expect(again.field).not.toHaveFocus()
  })

  it("hands every keystroke to the host's draft keeper", async () => {
    const { field, rememberDraft } = renderEditor()
    await userEvent.type(field, "!")
    expect(rememberDraft).toHaveBeenLastCalledWith(
      "persisted-user-turn-2",
      "original text!"
    )
  })

  it("leaves an Enter that confirms an IME candidate to the IME", () => {
    // ⌘/Ctrl+Enter mid-composition commits the candidate; saving on it would
    // send half-typed text — the common case for every CJK input method.
    const { field, onSave } = renderEditor()
    fireEvent.keyDown(field, { key: "Enter", metaKey: true, keyCode: 229 })
    expect(onSave).not.toHaveBeenCalled()
    fireEvent.keyDown(field, { key: "Enter", metaKey: true })
    expect(onSave).toHaveBeenCalledWith("original text")
  })

  it("won't save an empty message, unless it carries images", () => {
    const { field, onSave } = renderEditor({ initialText: "" })
    expect(screen.getByRole("button", { name: L.editSave })).toBeDisabled()
    fireEvent.keyDown(field, { key: "Enter", ctrlKey: true })
    expect(onSave).not.toHaveBeenCalled()
  })

  it("shows the images that go along, and lets them carry an empty text", () => {
    renderEditor({
      initialText: "",
      images: [
        {
          name: "shot.png",
          data: "iVBORw0KGgo=",
          mime_type: "image/png",
          uri: null,
        },
      ],
    })
    expect(
      screen.getByRole("list", { name: L.editImagesKept })
    ).toHaveTextContent("shot.png")
    expect(screen.getByRole("button", { name: L.editSave })).toBeEnabled()
  })

  it("says why saving can't run, and doesn't", () => {
    const { field, onSave } = renderEditor({ blocked: "queued" })
    expect(screen.getByText(L.editQueued)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: L.editSave })).toBeDisabled()
    fireEvent.keyDown(field, { key: "Enter", metaKey: true })
    expect(onSave).not.toHaveBeenCalled()
  })

  it("won't resend an edit that is a /btw side question, in any case", () => {
    const { field, onSave } = renderEditor({ initialText: "/BTW what now?" })
    expect(screen.getByText(L.editSideQuestion)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: L.editSave })).toBeDisabled()
    fireEvent.keyDown(field, { key: "Enter", metaKey: true })
    expect(onSave).not.toHaveBeenCalled()
    // Made an ordinary message again, it saves.
    fireEvent.change(field, { target: { value: "what now?" } })
    expect(screen.queryByText(L.editSideQuestion)).toBeNull()
    fireEvent.keyDown(field, { key: "Enter", metaKey: true })
    expect(onSave).toHaveBeenCalledWith("what now?")
  })

  it("won't cancel mid-save — the edit is already under way", () => {
    const { field, onCancel } = renderEditor({ saving: true })
    fireEvent.keyDown(field, { key: "Escape" })
    expect(onCancel).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: L.editCancel })).toBeDisabled()
  })

  it("keeps Escape to itself, away from find-in-chat and the panes", () => {
    const { field, onCancel } = renderEditor()
    const outer = vi.fn()
    document.addEventListener("keydown", outer)
    try {
      fireEvent.keyDown(field, { key: "Escape" })
    } finally {
      document.removeEventListener("keydown", outer)
    }
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(outer).not.toHaveBeenCalled()
  })

  it("names the new conversation when it's the first message being edited", () => {
    renderEditor({ startsNewConversation: true, saving: true })
    expect(screen.getByText(L.editHintNewConversation)).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: L.editSavingNewConversation })
    ).toBeDisabled()
  })

  describe("switching to the saving state", () => {
    afterEach(() => {
      localStorage.clear()
    })

    /** Whether a class list transitions `opacity` (unprefixed classes only). */
    function easesOpacity(className: string): boolean {
      return className.split(/\s+/).some((name) => {
        if (
          ["transition", "transition-all", "transition-opacity"].includes(name)
        ) {
          return true
        }
        const list = /^transition-\[(.+)\]$/.exec(name)?.[1]
        return list !== undefined && /(^|,)(all|opacity)(,|$)/.test(list)
      })
    }

    function editorProps(
      saving: boolean,
      startsNewConversation: boolean
    ): UserMessageEditorProps {
      return {
        draftKey: "persisted-user-turn-2",
        initialText: "original text",
        recallDraft: () => undefined,
        rememberDraft: () => {},
        images: [],
        startsNewConversation,
        saving,
        blocked: null,
        onCancel: () => {},
        onSave: () => {},
      }
    }

    // Each path's wording: in place (the default), a new branch with the
    // original kept, and the first message (a new conversation).
    it.each([
      ["in place", false, false, L.editSavingInPlace],
      ["as a new branch", true, false, L.editSaving],
      ["into a new conversation", false, true, L.editSavingNewConversation],
    ])(
      "saving %s swaps the one button row without easing its dimming",
      (_path, keepOriginal, startsNewConversation, savingLabel) => {
        // The buttons dim (disabled) as the spinner starts. Eased, that
        // opacity change left WebKit painting the idle row — Cancel and
        // "Save & send" — under the saving one until the edit landed.
        if (keepOriginal) saveKeepOriginalOnEdit(true)
        const { rerender } = render(
          <NextIntlClientProvider locale="en" messages={enMessages}>
            <UserMessageEditor {...editorProps(false, startsNewConversation)} />
          </NextIntlClientProvider>
        )
        rerender(
          <NextIntlClientProvider locale="en" messages={enMessages}>
            <UserMessageEditor {...editorProps(true, startsNewConversation)} />
          </NextIntlClientProvider>
        )
        const editor = screen.getByRole("group", { name: L.editMessage })
        const buttons = within(editor).getAllByRole("button")
        expect(buttons.map((b) => b.textContent?.trim())).toEqual([
          L.editCancel,
          savingLabel,
        ])
        for (const button of buttons) {
          expect(button).toBeDisabled()
          expect(easesOpacity(button.className)).toBe(false)
        }
        // And back: a save that didn't go out restores the idle row, alone.
        rerender(
          <NextIntlClientProvider locale="en" messages={enMessages}>
            <UserMessageEditor {...editorProps(false, startsNewConversation)} />
          </NextIntlClientProvider>
        )
        const idle = within(editor).getAllByRole("button")
        expect(idle).toHaveLength(2)
        expect(idle[1]).toHaveAccessibleName(L.editSave)
        for (const button of idle) {
          expect(easesOpacity(button.className)).toBe(false)
        }
      }
    )
  })

  describe("what saving does to the original", () => {
    afterEach(() => {
      localStorage.clear()
    })

    it("says the edit continues this conversation in place, by default", () => {
      renderEditor({ saving: true })
      expect(screen.getByText(L.editHintInPlace)).toBeInTheDocument()
      expect(
        screen.getByRole("button", { name: L.editSavingInPlace })
      ).toBeDisabled()
      expect(screen.queryByText(L.editHint)).toBeNull()
    })

    it("says the original stays in the sidebar when that is kept", () => {
      saveKeepOriginalOnEdit(true)
      renderEditor({ saving: true })
      expect(screen.getByText(L.editHint)).toBeInTheDocument()
      expect(screen.getByRole("button", { name: L.editSaving })).toBeDisabled()
    })

    it("rewords an open editor when the setting changes elsewhere", () => {
      renderEditor()
      expect(screen.getByText(L.editHintInPlace)).toBeInTheDocument()
      act(() => saveKeepOriginalOnEdit(true))
      expect(screen.getByText(L.editHint)).toBeInTheDocument()
    })
  })
})

describe("UserMessageEditor while its save waits for the session", () => {
  function renderWaiting() {
    const onCancelWaiting = vi.fn()
    const rendered = renderEditor({
      saving: true,
      waiting: true,
      onCancelWaiting,
    })
    return { ...rendered, onCancelWaiting }
  }

  it("spins and says it is waiting, not that it is saving", () => {
    renderWaiting()
    const save = screen.getByRole("button", { name: L.editWaiting })
    expect(save).toHaveAttribute("title", L.waitingForConnection)
    expect(save).toHaveAttribute("aria-busy", "true")
    expect(save.querySelector(".animate-spin")).not.toBeNull()
    expect(screen.queryByText(L.editSavingInPlace)).not.toBeInTheDocument()
  })

  it("takes the save back on a second click, keeping the editor open", async () => {
    const { onCancelWaiting, onSave, onCancel } = renderWaiting()
    await userEvent.click(screen.getByRole("button", { name: L.editWaiting }))
    expect(onCancelWaiting).toHaveBeenCalledTimes(1)
    expect(onSave).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
  })

  it("takes the save back on Esc first", () => {
    const { field, onCancelWaiting, onCancel } = renderWaiting()
    fireEvent.keyDown(field, { key: "Escape" })
    expect(onCancelWaiting).toHaveBeenCalledTimes(1)
    expect(onCancel).not.toHaveBeenCalled()
  })

  it("lets Cancel close the editor while it waits", async () => {
    const { onCancel } = renderWaiting()
    await userEvent.click(screen.getByRole("button", { name: L.editCancel }))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
})

describe("UserMessageEditor: in place, with a fork beside it", () => {
  function renderInPlace(props: Partial<UserMessageEditorProps> = {}) {
    const onSaveAsFork = vi.fn()
    const view = renderEditor({ inPlace: true, onSaveAsFork, ...props })
    return { ...view, onSaveAsFork }
  }

  it("says the conversation is rewritten from here", () => {
    renderInPlace()
    expect(screen.getByText(L.editHintRewind)).toBeInTheDocument()
    expect(screen.queryByText(L.editHintInPlace)).toBeNull()
  })

  it("saves in place on ⌘↵ and as a fork only from its own button", async () => {
    const { field, onSave, onSaveAsFork } = renderInPlace()
    fireEvent.keyDown(field, { key: "Enter", metaKey: true })
    expect(onSave).toHaveBeenCalledWith("original text")
    expect(onSaveAsFork).not.toHaveBeenCalled()
    await userEvent.click(
      screen.getByRole("button", { name: L.editSaveAsFork })
    )
    expect(onSaveAsFork).toHaveBeenCalledWith("original text")
  })

  it("greys the fork out while the reply before it is still written", () => {
    renderInPlace({ forkBlocked: true })
    expect(
      screen.getByRole("button", { name: L.editSaveAsFork })
    ).toBeDisabled()
    expect(screen.getByRole("button", { name: L.editSave })).toBeEnabled()
  })

  it("names what is running on the button it came from", async () => {
    const { rerender } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <UserMessageEditor
          draftKey="k"
          initialText="original text"
          recallDraft={() => undefined}
          rememberDraft={() => {}}
          images={[]}
          startsNewConversation={false}
          inPlace
          onSaveAsFork={() => {}}
          saving={false}
          blocked={null}
          onCancel={() => {}}
          onSave={() => {}}
        />
      </NextIntlClientProvider>
    )
    await userEvent.click(
      screen.getByRole("button", { name: L.editSaveAsFork })
    )
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <UserMessageEditor
          draftKey="k"
          initialText="original text"
          recallDraft={() => undefined}
          rememberDraft={() => {}}
          images={[]}
          startsNewConversation={false}
          inPlace
          onSaveAsFork={() => {}}
          saving
          blocked={null}
          onCancel={() => {}}
          onSave={() => {}}
        />
      </NextIntlClientProvider>
    )
    expect(screen.getByRole("button", { name: L.editSaving })).toBeDisabled()
    expect(screen.getByRole("button", { name: L.editSave })).toBeDisabled()
    expect(screen.queryByText(L.editSavingRewind)).toBeNull()
  })

  it("puts the fork forward once the in-place edit was declined", () => {
    renderInPlace({ forkOffered: true })
    expect(screen.getByRole("status")).toHaveTextContent(L.editForkOffered)
  })

  it("has no fork button where no fork can take the edit", () => {
    renderEditor({ inPlace: true })
    expect(screen.queryByRole("button", { name: L.editSaveAsFork })).toBeNull()
  })
})

describe("UserMessageEditor: a message the agent can't rewrite in place", () => {
  it("says why saving forks, without offering anything in place", () => {
    renderEditor({ rewindBlocked: "history_format" })
    expect(screen.getByText(L.editForkOnlyHistoryFormat)).toBeInTheDocument()
    expect(screen.queryByText(L.editHintRewind)).toBeNull()
    expect(screen.queryByRole("button", { name: L.editSaveAsFork })).toBeNull()
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("says nothing of the kind for a message it can rewrite", () => {
    renderEditor({ inPlace: true })
    expect(screen.queryByText(L.editForkOnlyHistoryFormat)).toBeNull()
    expect(screen.queryByText(L.editForkOnlyInherited)).toBeNull()
    expect(screen.queryByText(L.editForkOnlyFirstOwnTurn)).toBeNull()
  })
})
