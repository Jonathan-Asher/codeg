import { describe, expect, it } from "vitest"

import type { ContentBlock, MessageTurn } from "@/lib/types"
import {
  commandFolder,
  mediaRefsInText,
  mediaRefsInToolCall,
  mentionsHome,
  replyMediaRefs,
  resolveMediaPath,
  type MediaRef,
} from "./detect"
import { mediaFormat } from "./formats"

// The same cases the iPhone app's MediaDetectionTests check, so both apps show
// the same files.

const context = { folder: "/Users/j/proj", home: "/Users/j" }

const paths = (refs: MediaRef[]) => refs.map((ref) => ref.path)
const inText = (text: string) => paths(mediaRefsInText(text, context))

function turn(id: string, blocks: ContentBlock[]): MessageTurn {
  return {
    id,
    role: "assistant",
    blocks,
    timestamp: "2026-10-18T10:00:00Z",
  }
}

function call(
  id: string,
  name: string,
  input: unknown,
  output: string,
  isError = false
): ContentBlock[] {
  return [
    {
      type: "tool_use",
      tool_use_id: id,
      tool_name: name,
      input_preview: typeof input === "string" ? input : JSON.stringify(input),
    },
    {
      type: "tool_result",
      tool_use_id: id,
      output_preview: output,
      is_error: isError,
    },
  ]
}

const bash = (id: string, command: string, output: string) =>
  call(id, "Bash", { command }, output)

const ofCommand = (command: string, output: string) =>
  paths(replyMediaRefs([turn("t", bash("b", command, output))], context))

describe("media in a reply's text", () => {
  it("resolves links and paths written out in full", () => {
    expect(
      inText(
        "See [the clip](out/clip%20one.mov), <file:///tmp/a.wav>,\n" +
          "/tmp/render/final.mp4:12, ~/Music/song.flac, `~/Movies/my take.mov` and file:///Users/j/proj/x%20y.mp3."
      )
    ).toEqual([
      "/Users/j/proj/out/clip one.mov",
      "/tmp/a.wav",
      "/Users/j/Movies/my take.mov",
      "/tmp/render/final.mp4",
      "/Users/j/Music/song.flac",
      "/Users/j/proj/x y.mp3",
    ])
  })

  it("finds the paths of a reply that ends in code spans", () => {
    expect(
      inText(
        "Both are ready:\n\n- `/Users/j/proj-media/renders/reel-he.mp4`\n- `/Users/j/proj-media/renders/still-he.png`\n"
      )
    ).toEqual([
      "/Users/j/proj-media/renders/reel-he.mp4",
      "/Users/j/proj-media/renders/still-he.png",
    ])
  })

  it("leaves out bare and relative names", () => {
    expect(
      inText(
        "I saved clip.mp4, out/demo.mov and `chart.png`; ../shared/loop.gif is older.\n" +
          "The guides are `Manual-EN-v2.pdf` and `Manual-HE-v2.pdf`."
      )
    ).toEqual([])
  })

  it("leaves out templates", () => {
    expect(
      inText(
        'Each shot goes to `~/out/${name}.png`, `/tmp/{a,b}.png`, /tmp/*.png or f"{f}-short.png";\n' +
          "[x](/tmp/${n}.mp4)"
      )
    ).toEqual([])
  })

  it("leaves out web links, fenced code and lookalikes", () => {
    expect(
      inText(
        "https://example.com/pic.png and [site](https://example.com/v.mp4), codeg://session/12,\n" +
          "/tmp/backup.png.bak, the .png format, v1.2, PNG.\n" +
          "```\nffmpeg -i /tmp/in.mov /tmp/out.mp4\n```\n" +
          "~~~sh\ncp /tmp/a.png /tmp/b.png"
      )
    ).toEqual([])
  })

  it("reads a path after a Hebrew prefix letter", () => {
    expect(
      inText("שמרתי את הסרטון ב-/tmp/clip.mp4 ואת ההקלטה ב־~/rec.mp3.")
    ).toEqual(["/tmp/clip.mp4", "/Users/j/rec.mp3"])
    expect(inText("התמונה: `/tmp/תמונות/שולחן.png`")).toEqual([
      "/tmp/תמונות/שולחן.png",
    ])
  })

  it("does not show a Markdown picture again that the text draws", () => {
    expect(inText("![chart](./charts/b.png) and [c](charts/c.png)")).toEqual([
      "/Users/j/proj/charts/c.png",
    ])
    // Named once more in full: still drawn once.
    expect(inText("![x](/tmp/x.png)\n\nSaved at `/tmp/x.png`.")).toEqual([])
    // A video is not something the text draws, however it is linked.
    expect(inText("![demo](out/demo.mp4)")).toEqual([
      "/Users/j/proj/out/demo.mp4",
    ])
  })

  it("drops what it has no place for", () => {
    expect(
      paths(
        mediaRefsInText("[a](out/a.mp4) ~/b.mp4 /abs/c.mp4", {
          folder: null,
          home: null,
        })
      )
    ).toEqual(["/abs/c.mp4"])
  })

  it("shows at most twenty-four files", () => {
    const text = Array.from(
      { length: 30 },
      (_, i) => `/tmp/shots/shot${i}.png`
    ).join(" ")
    expect(inText(text)).toHaveLength(24)
  })
})

describe("media in a reply's tool calls", () => {
  it("reads no names out of commands and scripts", () => {
    const crop = [
      'cd ~/site/manual && ffmpeg -y -i ~/shots/raw.png -vf "crop=800:100" strip.png && python3 - <<EOF',
      'WIDTH = {"composer.png": "60%", "strip.png": "100%"}',
      'Image.open(f"/Users/j/site/manual/{f}.png").save(f"/Users/j/site/{f}-tight.png")',
      "EOF",
    ].join("\n")
    expect(ofCommand(crop, "800 100\nlogin-en -> login-en-tight.png")).toEqual(
      []
    )
    for (const command of [
      "for f in a b; do convert $f.png out.png; done",
      "pdfinfo Guide-$l.pdf",
      "sed -i '' 's/\"in-en.png\"/\"in-short.png\"/' build.py",
      "ffmpeg -i ~/in/listing.png -vf crop=1:1:0:0 listing-crop.png",
      "cat > /tmp/render.py <<'EOF'\nimg.save('/tmp/out/hero.png')\nEOF",
    ]) {
      expect(ofCommand(command, ""), command).toEqual([])
    }
    expect(ofCommand("cd /tmp/shots && ls", "a.png\nb.png\nc.mp4")).toEqual([])
  })

  it("resolves a printed save against the command's own folder", () => {
    const refs = replyMediaRefs(
      [
        turn(
          "t",
          bash(
            "b",
            "cd ~/site/manual && python3 build.py && node render.mjs",
            "wrote /Users/j/site/manual/guide-en.html\nwrote Manual-EN.pdf\nwrote Manual-HE.pdf\n730385 Manual-EN.pdf"
          )
        ),
      ],
      context
    )
    expect(paths(refs)).toEqual([
      "/Users/j/site/manual/Manual-EN.pdf",
      "/Users/j/site/manual/Manual-HE.pdf",
    ])
    expect(refs.map((ref) => ref.origin)).toEqual(["printed", "printed"])
  })

  it("leaves out a relative save without a certain folder", () => {
    expect(ofCommand("python3 make.py", "Saved chart.png")).toEqual([])
    expect(
      ofCommand("cd /tmp/a && make && cd /tmp/b && ./shoot", "Saved shot.png")
    ).toEqual([])
    expect(ofCommand("cd $OUT && ./shoot", "Saved shot.png")).toEqual([])
    expect(
      ofCommand("python3 make.py", "Saved chart to /tmp/charts/q3.png")
    ).toEqual(["/tmp/charts/q3.png"])
    // "shot 1.png" is not "1.png".
    expect(
      ofCommand(
        'cd "/tmp/my renders" && ./shoot',
        "Screenshot saved to: shot 1.png"
      )
    ).toEqual([])
    expect(
      ofCommand(
        'cd "/tmp/my renders" && ./shoot',
        "Screenshot saved to: shot.png"
      )
    ).toEqual(["/tmp/my renders/shot.png"])
    expect(
      ofCommand(
        "cd ~/out; ffmpeg -i in.mov out.mp4",
        "Output #0, mp4, to 'clips/out.mp4':"
      )
    ).toEqual(["/Users/j/out/clips/out.mp4"])
  })

  it("takes nothing from a line that reports a failure, or a failed call", () => {
    expect(
      ofCommand(
        "cd /tmp/v && ./frames.sh",
        "Error opening output file frames/f01.png.\nFailed to write /tmp/v/x.png"
      )
    ).toEqual([])
    expect(
      mediaRefsInToolCall(
        {
          name: "Write",
          input: '{"file_path":"/tmp/a.png"}',
          output: "EACCES",
          isError: true,
        },
        context
      )
    ).toEqual([])
  })

  it("reads the files a write or a patch names", () => {
    const written = (name: string, input: string) =>
      paths(
        mediaRefsInToolCall(
          { name, input, output: null, isError: false },
          context
        )
      )
    expect(
      written(
        "apply_patch",
        JSON.stringify({
          input:
            "*** Begin Patch\n*** Add File: art/x.svg\n+<svg/>\n*** Update File: src/a.ts\n*** End Patch",
        })
      )
    ).toEqual(["/Users/j/proj/art/x.svg"])
    expect(
      written(
        "mcp__acp__Write",
        '{"arguments":{"path":"/Users/j/proj/docs/manual.pdf"}}'
      )
    ).toEqual(["/Users/j/proj/docs/manual.pdf"])
    expect(written("Write", '{"file_path":"/tmp/${x}.png"}')).toEqual([])
    // Cut short by the transcript.
    expect(
      written("Write", '{"file_path":"/tmp/art/logo.svg","content":"<svg xml')
    ).toEqual(["/tmp/art/logo.svg"])
  })

  it("shows nothing for a read or a search, and another tool's saved file", () => {
    const of = (name: string, input: string, output: string | null) =>
      paths(
        mediaRefsInToolCall({ name, input, output, isError: false }, context)
      )
    expect(of("Read", '{"file_path":"/a/b.png"}', null)).toEqual([])
    expect(of("Glob", '{"pattern":"**/*.png"}', "Saved /a/b.png")).toEqual([])
    expect(
      of(
        "mcp__imagegen__generate",
        '{"prompt":"a cat"}',
        "Saved image to /Users/j/proj/gen/cat.webp"
      )
    ).toEqual(["/Users/j/proj/gen/cat.webp"])
    expect(
      of("mcp__imagegen__generate", "{}", "Saved image to gen/cat.webp")
    ).toEqual([])
  })

  it("knows the folder a command says it runs in", () => {
    const folder = (command: string) => commandFolder(command, context)
    expect(folder("cd ~/a/b && make")).toBe("/Users/j/a/b")
    expect(folder("cd /tmp/x; ./run")).toBe("/tmp/x")
    expect(folder("cd '/tmp/a b' && ./run")).toBe("/tmp/a b")
    expect(folder("cd sub && ./run")).toBeNull()
    expect(folder("make && cd /tmp/x")).toBeNull()
    expect(folder("cd /tmp/x && (cd y && ./run)")).toBeNull()
    expect(folder("cd `mktemp -d` && ./run")).toBeNull()
  })
})

describe("a whole reply", () => {
  it("shows what it clearly made or pointed at, in order", () => {
    const refs = replyMediaRefs(
      [
        turn("a", [
          { type: "text", text: "Rendering the demo now." },
          ...call(
            "t1",
            "Write",
            { file_path: "/Users/j/proj/art/logo.svg", content: "<svg/>" },
            "File created"
          ),
          ...call(
            "t2",
            "mcp__browser__screenshot",
            { name: "home" },
            "Screenshot saved to /tmp/shots/home.png"
          ),
          ...call(
            "t3",
            "Write",
            { file_path: "/Users/j/proj/broken.png" },
            "EACCES",
            true
          ),
        ]),
        turn("b", [
          {
            type: "text",
            text: "Done. The video is [here](out/demo.mp4), the voice-over is `/Users/j/proj/out/voice over.m4a`, and the report is at ~/Desktop/report.pdf. Again: /tmp/shots/home.png. Logs: https://ci.example.com/run/1/screenshot.png",
          },
        ]),
      ],
      context
    )
    expect(paths(refs)).toEqual([
      "/Users/j/proj/art/logo.svg",
      "/tmp/shots/home.png",
      "/Users/j/proj/out/demo.mp4",
      "/Users/j/proj/out/voice over.m4a",
      "/Users/j/Desktop/report.pdf",
    ])
    expect(refs.map((ref) => ref.format.kind)).toEqual([
      "image",
      "image",
      "video",
      "audio",
      "document",
    ])
    expect(refs.map((ref) => ref.origin)).toEqual([
      "written",
      "printed",
      "link",
      "mention",
      "mention",
    ])
  })

  it("reads a turn again once the home is known", () => {
    const turns = [turn("a", [{ type: "text", text: "At ~/clip.mp4" }])]
    expect(mentionsHome(turns)).toBe(true)
    expect(replyMediaRefs(turns, { ...context, home: null })).toEqual([])
    expect(paths(replyMediaRefs(turns, context))).toEqual(["/Users/j/clip.mp4"])
    // The same objects while nothing changed.
    expect(replyMediaRefs(turns, context)[0]).toBe(
      replyMediaRefs(turns, context)[0]
    )
  })
})

describe("path rules and formats", () => {
  it("resolves the way a link is opened", () => {
    const of = (raw: string, decode = false) =>
      resolveMediaPath(raw, context, { decode })
    expect(of("a/./b/../c.mp4")).toBe("/Users/j/proj/a/c.mp4")
    expect(of("../../../../x.mp4")).toBeNull()
    expect(of("/../etc/x.png")).toBeNull()
    expect(of("file://otherhost/share/x.mp4")).toBeNull()
    expect(of("//otherhost/share/x.mp4")).toBeNull()
    expect(of("file://localhost/tmp/x.mp4")).toBe("/tmp/x.mp4")
    expect(of("C:\\clips\\x.mp4")).toBeNull()
    expect(of("mailto:a@b.c")).toBeNull()
    expect(of("javascript:alert(1)//x.png")).toBeNull()
    expect(of("/tmp/a%00.png", true)).toBeNull()
    expect(of("out/x.mp4#t=10", true)).toBe("/Users/j/proj/out/x.mp4")
    expect(of("/tmp/100%.png", true)).toBe("/tmp/100%.png")
  })

  it("knows each kind by its extension", () => {
    expect(mediaFormat("a.MOV")?.kind).toBe("video")
    expect(mediaFormat("a.avi")?.unsupported).toBe(true)
    expect(mediaFormat("a.ogg")?.kind).toBe("audio")
    expect(mediaFormat("a.heic")?.kind).toBe("image")
    expect(mediaFormat("a.svg")?.vector).toBe(true)
    expect(mediaFormat("a.pdf")?.kind).toBe("document")
    for (const name of ["a.swift", "Makefile", ".png", "a.constructor", "a."]) {
      expect(mediaFormat(name), name).toBeNull()
    }
  })
})
