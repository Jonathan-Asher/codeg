import type { JSONContent } from "@tiptap/core"
import { describe, expect, it, vi } from "vitest"

import type { RefineDictationResult } from "@/lib/types"

import { textToInlineContent } from "./plain-text-content"
import {
  hasProse,
  isUsableTranslation,
  translateSource,
  translationParts,
  translationSource,
  UnusableTranslationError,
} from "./translate-message"

const badge = (label: string, refType = "file"): JSONContent => ({
  type: "reference",
  attrs: { refType, id: label, label, uri: `file:///w/${label}`, meta: null },
})

/** A composer document: strings are typed text, objects badges. */
const doc = (...inline: (string | JSONContent)[]): JSONContent => ({
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: inline.flatMap((part) =>
        typeof part === "string" ? textToInlineContent(part) : [part]
      ),
    },
  ],
})

const answer = (text: string, keptOriginal = false): RefineDictationResult => ({
  text,
  provider: "groq",
  model: "m",
  elapsedMs: 1,
  keptOriginal,
})

/** The marked text of a document, and what its marks stand for as text. */
function apart(value: JSONContent) {
  const source = translationSource(value)
  return {
    lead: source.lead,
    text: source.text,
    kept: source.kept.map(({ content }) =>
      content
        .map((node) =>
          node.type === "hardBreak" ? "\n" : (node.text ?? node.attrs?.label)
        )
        .join("")
    ),
  }
}

describe("translationSource", () => {
  it("takes code, links and paths out of the text", () => {
    expect(
      apart(
        doc(
          "תריץ `pnpm test` ואז תפתח את src/lib/api.ts, ~/notes/a.md ו-https://x.dev/a?b=1."
        )
      )
    ).toEqual({
      lead: "",
      text: "תריץ ⟦1⟧ ואז תפתח את ⟦2⟧, ⟦3⟧ ו-⟦4⟧.",
      kept: [
        "`pnpm test`",
        "src/lib/api.ts",
        "~/notes/a.md",
        "https://x.dev/a?b=1",
      ],
    })
  })

  it("finds a path behind a Hebrew prefix, and one with Hebrew in it", () => {
    expect(
      apart(doc("תסתכל ב-src/a/b.ts,וב/w/x/y וגם /w/מסמכים/קובץ.pdf")).kept
    ).toEqual(["src/a/b.ts", "/w/x/y", "/w/מסמכים/קובץ.pdf"])
  })

  it.each([
    "זה כן ו/או לא",
    "yes and/or no",
    "9%/0% on 12/10/2026",
    "is a / b fine?",
  ])("leaves the slash in %j to the text", (text) => {
    expect(apart(doc(text))).toEqual({ lead: "", text, kept: [] })
  })

  it("keeps mail addresses, @names, variables and file names", () => {
    expect(
      apart(doc("ask dana@x.dev or @types/node about $HOME and README.md!"))
    ).toEqual({
      lead: "",
      text: "ask ⟦1⟧ or ⟦2⟧ about ⟦3⟧ and ⟦4⟧!",
      kept: ["dana@x.dev", "@types/node", "$HOME", "README.md"],
    })
  })

  it("keeps a closed fenced block whole, and translates after an open one", () => {
    expect(apart(doc("קודם:\n```ts\n// שלום\nrun()\n```\nואז זה"))).toEqual({
      lead: "",
      text: "קודם:\n⟦1⟧\nואז זה",
      kept: ["```ts\n// שלום\nrun()\n```"],
    })
    expect(apart(doc("קודם:\n```\nואז זה")).text).toBe("קודם:\n```\nואז זה")
  })

  it("marks badges, inside kept code too", () => {
    const a = badge("a.ts")
    const b = badge("b.ts")
    const source = translationSource(doc("למה ", a, " נשבר? ראה `cat ", b, "`"))
    expect(source.text).toBe("למה ⟦1⟧ נשבר? ראה ⟦2⟧")
    expect(source.kept[0].content).toEqual([a])
    expect(source.kept[1].content).toEqual([
      { type: "text", text: "`cat " },
      b,
      { type: "text", text: "`" },
    ])
  })

  it("leaves the commands that open a message out of its sentence", () => {
    const skill = badge("review", "skill")
    expect(apart(doc(skill, " תבדוק את זה"))).toMatchObject({
      lead: "⟦1⟧",
      text: " תבדוק את זה",
    })
    expect(apart(doc("/btw מה זה?"))).toMatchObject({
      lead: "⟦1⟧",
      text: " מה זה?",
    })
    // Anywhere else it belongs to the sentence.
    expect(apart(doc("תריץ ", skill))).toMatchObject({
      lead: "",
      text: "תריץ ⟦1⟧",
    })
  })

  it("does not take the user's own brackets for a mark", () => {
    expect(apart(doc("ראה ⟦1⟧"))).toEqual({
      lead: "",
      text: "ראה ⟦1⟧1⟦2⟧",
      kept: ["⟦", "⟧"],
    })
  })

  it("knows a message without words", () => {
    expect(hasProse(translationSource(doc("`ls` ", badge("a"), " 12?")))).toBe(
      false
    )
    expect(hasProse(translationSource(doc("`ls` כן")))).toBe(true)
  })
})

describe("translationParts", () => {
  it("leaves a message of ordinary length whole", () => {
    expect(translationParts("שלום\n\nעולם")).toEqual(["שלום\n\nעולם"])
  })

  it("cuts a long one between paragraphs and loses nothing", () => {
    const paragraph = `${"מילה ".repeat(120)}סוף.\n\n`
    const text = paragraph.repeat(20)
    const parts = translationParts(text)
    expect(parts.length).toBeGreaterThan(3)
    expect(parts.join("")).toBe(text)
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(2500)
      expect(part.endsWith("סוף.\n\n") || part === "").toBe(true)
    }
  })

  it("never cuts through a mark", () => {
    const text = `${"字".repeat(2498)}⟦12⟧${"字".repeat(100)}`
    const parts = translationParts(text)
    expect(parts.join("")).toBe(text)
    expect(parts[1].startsWith("⟦12⟧")).toBe(true)
  })
})

describe("isUsableTranslation", () => {
  it("wants every mark back once, in any order", () => {
    const source = "תעביר את ⟦1⟧ אל ⟦2⟧"
    expect(isUsableTranslation(source, "Into ⟦2⟧ move ⟦1⟧")).toBe(true)
    expect(isUsableTranslation(source, "Move ⟦1⟧ there")).toBe(false)
    expect(isUsableTranslation(source, "Move ⟦1⟧ to ⟦2⟧, ⟦2⟧")).toBe(false)
    expect(isUsableTranslation(source, "Move ⟦1⟧ to ⟦3⟧")).toBe(false)
    expect(isUsableTranslation(source, "Move ⟦1⟧ to ⟦2⟧ ⟧")).toBe(false)
  })

  it("refuses text handed back in its own language", () => {
    expect(isUsableTranslation("תמחק את הענף", "תמחק את הענף")).toBe(false)
    expect(
      isUsableTranslation("תמחק את הענף הישן", "Delete את הענף הישן")
    ).toBe(false)
    expect(isUsableTranslation("删除旧分支", "删除旧分支")).toBe(false)
  })

  it("accepts English that is already English, and a quoted label", () => {
    expect(isUsableTranslation("Delete it", "Delete it")).toBe(true)
    expect(
      isUsableTranslation(
        "תשנה את הכפתור 'שמור' לצבע כחול",
        "Change the 'שמור' button to blue"
      )
    ).toBe(true)
    // A message that mixes both, translated to Hebrew.
    expect(isUsableTranslation("please תבדוק this", "בבקשה תבדוק את זה")).toBe(
      true
    )
  })

  it("refuses a long text that came back mostly missing", () => {
    const long = "תבדוק את הטעינה של הדף הראשי. ".repeat(12)
    expect(isUsableTranslation(long, "Check the loading.")).toBe(false)
    expect(
      isUsableTranslation(long, "Check how the main page loads. ".repeat(12))
    ).toBe(true)
    // Chinese needs far fewer characters for the same text.
    expect(isUsableTranslation(long, "检查主页的加载。".repeat(12))).toBe(true)
  })
})

describe("translateSource", () => {
  it("puts everything back where the translation has it", async () => {
    const file = badge("a.ts")
    const skill = badge("review", "skill")
    const translate = vi.fn(async () => answer("In ⟦3⟧, run ⟦2⟧:\nthen stop"))
    const result = await translateSource(
      translationSource(doc(skill, " תריץ `ls` ב-", file, ":\nואז תעצור")),
      translate
    )
    expect(translate).toHaveBeenCalledWith("תריץ ⟦2⟧ ב-⟦3⟧:\nואז תעצור")
    expect(result?.content?.[0].content).toEqual([
      skill,
      { type: "text", text: " In " },
      file,
      { type: "text", text: ", run `ls`:" },
      { type: "hardBreak" },
      { type: "text", text: "then stop" },
    ])
  })

  it("keeps a fenced block on lines of its own", async () => {
    const result = await translateSource(
      translationSource(doc("קודם:\n```\nrun\n```\nואז זה")),
      async () => answer("First:  \n⟦1⟧ then this")
    )
    const text = result?.content?.[0].content
      ?.map((node) => (node.type === "hardBreak" ? "\n" : node.text))
      .join("")
    expect(text).toBe("First:\n```\nrun\n```\n then this")
  })

  it("says when there was nothing to change", async () => {
    await expect(
      translateSource(translationSource(doc("All good")), async (text) =>
        answer(text)
      )
    ).resolves.toBeNull()
  })

  it.each([
    ["the service kept the original", answer("Delete it", true)],
    ["a mark is lost", answer("Delete the branch")],
  ])("refuses when %s", async (_, result) => {
    await expect(
      translateSource(
        translationSource(doc("תמחק את `old`")),
        async () => result
      )
    ).rejects.toBeInstanceOf(UnusableTranslationError)
  })

  it("translates a very long message in parts, all or nothing", async () => {
    const paragraph = Array(120).fill("מילה").join(" ")
    const text = Array(16).fill(paragraph).join("\n\n")
    let running = 0
    let most = 0
    const translate = vi.fn(async (part: string) => {
      most = Math.max(most, ++running)
      await Promise.resolve()
      running -= 1
      return answer(part.replace(/מילה/g, "word"))
    })
    const source = translationSource(doc(text))
    const result = await translateSource(source, translate)
    expect(translate.mock.calls.length).toBeGreaterThan(3)
    expect(most).toBeLessThanOrEqual(3)
    expect(translationSource(result as JSONContent).text).toBe(
      text.replace(/מילה/g, "word")
    )

    await expect(
      translateSource(source, async (part) => {
        if (source.text.endsWith(part)) throw new Error("rate limited")
        return translate(part)
      })
    ).rejects.toThrow("rate limited")
  })
})
