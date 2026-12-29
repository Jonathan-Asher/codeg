import { describe, expect, it } from "vitest"

import { pathInCodeSpan } from "./markdown-code-path"

const path = (text: string) => pathInCodeSpan(text)?.path ?? null

describe("pathInCodeSpan", () => {
  it("reads a path, and the line it points at", () => {
    expect(pathInCodeSpan("/w/out/a b.png")).toEqual({
      path: "/w/out/a b.png",
      line: null,
    })
    expect(pathInCodeSpan(" ~/notes/today.md ")).toEqual({
      path: "~/notes/today.md",
      line: null,
    })
    expect(pathInCodeSpan("src/app.ts:12:3")).toEqual({
      path: "src/app.ts",
      line: 12,
    })
    expect(pathInCodeSpan("src/app.ts#L40-52")).toEqual({
      path: "src/app.ts",
      line: 40,
    })
    expect(path("file:///w/a.pdf")).toBe("file:///w/a.pdf")
    expect(path("/etc/hosts")).toBe("/etc/hosts")
    expect(path("app/(home)/page.tsx")).toBe("app/(home)/page.tsx")
    expect(path("clip.mp4")).toBe("clip.mp4")
    expect(path("package.json")).toBe("package.json")
  })

  it("leaves out what names no file", () => {
    for (const text of [
      "",
      "/",
      "/clear",
      "//host/share/a.png",
      "~/",
      "..",
      "npm run build",
      "object.method",
      "run()",
      "v1.2",
      "origin/main",
      "src/**/*.ts",
      "out/${name}.png",
      "a | b.md",
      "https://example.com/a.png",
      "x".repeat(1100) + ".png",
    ]) {
      expect(path(text), text).toBeNull()
    }
  })
})
