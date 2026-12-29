/**
 * How large the pictures of a session on this Mac are, from their headers
 * (Rust `picture_sizes`), so a card is laid out at its own size the first time
 * too. A remote's pictures are measured as they are first drawn.
 */

import type { PathStat } from "@/lib/api"
import { isLocalDesktop } from "@/lib/platform"
import { mediaFormat } from "./formats"
import { knownFile, noteKnownFile } from "./known"

export async function measurePictures(
  files: readonly PathStat[]
): Promise<void> {
  const paths = files.flatMap(({ path, size, modifiedMs }) => {
    const format = mediaFormat(path)
    if (format?.kind !== "image" || format.vector) return []
    const known = knownFile(path)
    const measured =
      known?.width && known.size === size && known.modifiedMs === modifiedMs
    return measured ? [] : [path]
  })
  if (paths.length === 0 || !isLocalDesktop()) return
  const { invoke } = await import("@tauri-apps/api/core")
  // An app that can't measure them (it may be older than its interface) leaves
  // them to be measured as they are drawn.
  const sizes = await invoke<([number, number] | null)[]>("picture_sizes", {
    paths,
  }).catch(() => [])
  paths.forEach((path, i) => {
    const size = sizes[i]
    if (size && size[0] > 0 && size[1] > 0) {
      noteKnownFile(path, { width: size[0], height: size[1] })
    }
  })
}
