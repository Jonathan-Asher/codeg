/**
 * The files a reply shows under its text, by extension. The same table the
 * iPhone app has (`MediaFormats`), so both show the same files.
 */

export type MediaKind = "image" | "video" | "audio" | "document"

export interface MediaFormat {
  kind: MediaKind
  /** What the bytes are announced as; null for a document, which only the
   *  file panel opens. */
  mime: string | null
  /** An SVG: drawn as an image, never as a document of its own. */
  vector?: boolean
  /** No browser engine plays it: offered as a row, not as a player. */
  unsupported?: boolean
}

const image = (mime: string): MediaFormat => ({ kind: "image", mime })
const video = (mime: string): MediaFormat => ({ kind: "video", mime })
const audio = (mime: string): MediaFormat => ({ kind: "audio", mime })
const noPlayer: MediaFormat = { kind: "video", mime: null, unsupported: true }
const doc: MediaFormat = { kind: "document", mime: null }

const FORMATS: Readonly<Record<string, MediaFormat>> = {
  png: image("image/png"),
  jpg: image("image/jpeg"),
  jpeg: image("image/jpeg"),
  gif: image("image/gif"),
  webp: image("image/webp"),
  heic: image("image/heic"),
  heif: image("image/heif"),
  bmp: image("image/bmp"),
  tif: image("image/tiff"),
  tiff: image("image/tiff"),
  ico: image("image/x-icon"),
  svg: { kind: "image", mime: "image/svg+xml", vector: true },

  mp4: video("video/mp4"),
  m4v: video("video/mp4"),
  mov: video("video/mp4"),
  "3gp": video("video/3gpp"),
  webm: video("video/webm"),
  mkv: video("video/x-matroska"),
  ogv: video("video/ogg"),
  avi: noPlayer,
  wmv: noPlayer,
  flv: noPlayer,
  mpg: noPlayer,
  mpeg: noPlayer,

  mp3: audio("audio/mpeg"),
  m4a: audio("audio/mp4"),
  aac: audio("audio/aac"),
  wav: audio("audio/wav"),
  flac: audio("audio/flac"),
  aif: audio("audio/aiff"),
  aiff: audio("audio/aiff"),
  caf: audio("audio/x-caf"),
  ogg: audio("audio/ogg"),
  oga: audio("audio/ogg"),
  opus: audio("audio/ogg"),

  pdf: doc,
  doc,
  docx: doc,
  xls: doc,
  xlsx: doc,
  ppt: doc,
  pptx: doc,
  key: doc,
  pages: doc,
  numbers: doc,
  rtf: doc,
  usdz: doc,
}

/** Every extension, longest first: an alternation tries `jpeg` before `jpe`. */
export const MEDIA_EXTENSIONS: readonly string[] = Object.keys(FORMATS).sort(
  (a, b) => b.length - a.length || (a < b ? -1 : 1)
)

/** The lowercase extension of a path's file name, "" without one. */
export function mediaExtension(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1)
  const dot = name.lastIndexOf(".")
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase()
}

/** What the file at `path` is, null for one that is not media. */
export function mediaFormat(path: string): MediaFormat | null {
  const extension = mediaExtension(path)
  return Object.prototype.hasOwnProperty.call(FORMATS, extension)
    ? FORMATS[extension]
    : null
}

export function mediaName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1)
}

/** The folder a file is in: "/" for one at the root. */
export function mediaDirectory(path: string): string {
  const slash = path.lastIndexOf("/")
  return slash <= 0 ? "/" : path.slice(0, slash)
}
