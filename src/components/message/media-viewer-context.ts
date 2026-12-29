"use client"

/**
 * How the text of a reply asks for its picture and video viewer, apart from
 * the provider that draws it (`reply-media-context.tsx`): the Markdown
 * components only need to ask.
 */

import { createContext, useContext } from "react"

export const MediaViewerContext = createContext<
  ((path: string) => void) | null
>(null)

/** Opens a picture or video by its path. Null outside a reply, where there is
 *  no viewer to open, and in one that is still being written: the files it
 *  names may not be there yet. */
export function useOpenMediaViewer(): ((path: string) => void) | null {
  return useContext(MediaViewerContext)
}
