"use client"

import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react"
import { Dialog as DialogPrimitive } from "radix-ui"
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  Loader2,
  X,
} from "lucide-react"
import { cn } from "@/lib/utils"

/** Several pictures looked through in one preview. */
export interface ImagePreviewGallery {
  /** Which of how many, as shown ("2 of 5"). */
  position: string
  previousLabel: string
  nextLabel: string
  /** Absent at the first one. */
  onPrevious?: () => void
  /** Absent at the last one. */
  onNext?: () => void
}

interface ImagePreviewDialogProps {
  src: string
  alt: string
  open: boolean
  onOpenChange: (open: boolean) => void
  /**
   * When provided, render a download icon button next to the close button.
   * The handler is invoked on click; the dialog stays open so the caller
   * can show its own progress/toast feedback.
   */
  onDownload?: () => void
  downloadLabel?: string
  onCopy?: () => void
  copyLabel?: string
  /**
   * Wrap the image element — used to hang a right-click menu off it, so the
   * blown-up picture offers the same actions as its thumbnail did. A render
   * prop keeps this ui/ component free of message-specific imports.
   */
  renderImage?: (image: ReactNode) => ReactNode
  /** Previous and next, by button and by arrow key. */
  gallery?: ImagePreviewGallery
  /**
   * When provided, a click on the picture shows it at its full size around
   * that point, to scroll about in, and another click fits it to the window
   * again. Without it a click on the picture does nothing.
   */
  zoomLabels?: { zoomIn: string; zoomOut: string }
  /** Shown in the picture's place: a player, or why there is no picture. */
  children?: ReactNode
  /** Announced while `src` is still empty and the picture on its way. */
  loadingLabel?: string
}

/** Where a zoomed picture was clicked, as a share of its size. */
interface ZoomPoint {
  src: string
  /** Pixels wide it is drawn at. */
  width: number
  x: number
  y: number
}

/** Enlarged, a picture is drawn at a pixel of its own per pixel of the screen,
 *  the largest it stays sharp at; one that is about that large fitted already,
 *  at twice the size. */
function zoomWidth(natural: number, fitted: number): number {
  const sharp = natural / (window.devicePixelRatio || 1)
  return sharp > fitted * 1.2 ? sharp : fitted * 2
}

function PreviewImage({
  src,
  alt,
  zoomLabels,
  renderImage,
}: Pick<
  ImagePreviewDialogProps,
  "src" | "alt" | "zoomLabels" | "renderImage"
>) {
  const [zoom, setZoom] = useState<ZoomPoint | null>(null)
  const viewRef = useRef<HTMLDivElement>(null)
  // Another picture starts fitted to the window.
  const point = zoom?.src === src ? zoom : null

  useLayoutEffect(() => {
    const view = viewRef.current
    if (!view || !point) return
    view.scrollLeft = point.x * view.scrollWidth - view.clientWidth / 2
    view.scrollTop = point.y * view.scrollHeight - view.clientHeight / 2
  }, [point])

  const handleClick = (event: MouseEvent<HTMLImageElement>) => {
    event.stopPropagation()
    if (!zoomLabels) return
    if (point) {
      setZoom(null)
      return
    }
    const picture = event.currentTarget
    const box = picture.getBoundingClientRect()
    if (box.width === 0 || box.height === 0) return
    setZoom({
      src,
      width: zoomWidth(picture.naturalWidth, box.width),
      x: (event.clientX - box.left) / box.width,
      y: (event.clientY - box.top) / box.height,
    })
  }

  const image = (
    /* eslint-disable-next-line @next/next/no-img-element */
    <img
      src={src}
      alt={alt}
      title={zoomLabels && (point ? zoomLabels.zoomOut : zoomLabels.zoomIn)}
      onClick={handleClick}
      style={point ? { width: point.width } : undefined}
      className={cn(
        "rounded-lg object-contain",
        point
          ? "m-auto max-w-none cursor-zoom-out"
          : "max-h-[90vh] max-w-[90vw]",
        zoomLabels && !point && "cursor-zoom-in"
      )}
    />
  )
  const drawn = renderImage ? renderImage(image) : image
  if (!point) return drawn
  return (
    <div ref={viewRef} className="grid size-full overflow-auto">
      <div className="m-auto">{drawn}</div>
    </div>
  )
}

function ImagePreviewDialog({
  src,
  alt,
  open,
  onOpenChange,
  onDownload,
  downloadLabel,
  onCopy,
  copyLabel,
  renderImage,
  gallery,
  zoomLabels,
  children,
  loadingLabel,
}: ImagePreviewDialogProps) {
  const handleKeyDown = (event: KeyboardEvent) => {
    if (!gallery || event.defaultPrevented) return
    if (event.metaKey || event.ctrlKey || event.altKey) return
    // A player's own keys: the arrows seek there.
    if (event.target instanceof HTMLMediaElement) return
    const go =
      event.key === "ArrowLeft"
        ? gallery.onPrevious
        : event.key === "ArrowRight"
          ? gallery.onNext
          : undefined
    if (!go) return
    event.preventDefault()
    go()
  }
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          className={cn(
            "data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0",
            "fixed inset-0 z-50 bg-black/80 duration-100 supports-backdrop-filter:backdrop-blur-xs"
          )}
        />
        <DialogPrimitive.Content
          className="fixed inset-0 z-50 flex items-center justify-center outline-none"
          aria-describedby={undefined}
          onClick={() => onOpenChange(false)}
          onKeyDown={handleKeyDown}
        >
          <DialogPrimitive.Title className="sr-only">
            {alt}
          </DialogPrimitive.Title>
          <div className="absolute right-4 top-4 z-10 flex items-center gap-2">
            {onCopy && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  onCopy()
                }}
                className="rounded-full bg-background/60 p-1.5 text-foreground/80 hover:bg-background/80 hover:text-foreground"
                aria-label={copyLabel ?? "Copy image"}
                title={copyLabel ?? "Copy image"}
              >
                <Copy className="h-5 w-5" />
              </button>
            )}
            {onDownload && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  onDownload()
                }}
                className="rounded-full bg-background/60 p-1.5 text-foreground/80 hover:bg-background/80 hover:text-foreground"
                aria-label={downloadLabel ?? "Download"}
                title={downloadLabel ?? "Download"}
              >
                <Download className="h-5 w-5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className="rounded-full bg-background/60 p-1.5 text-foreground/80 hover:bg-background/80 hover:text-foreground"
              aria-label="Close"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
          {children ??
            (src ? (
              <PreviewImage
                src={src}
                alt={alt}
                zoomLabels={zoomLabels}
                renderImage={renderImage}
              />
            ) : loadingLabel ? (
              <span role="status" aria-label={loadingLabel}>
                <Loader2 className="size-6 animate-spin text-white/70" />
              </span>
            ) : null)}
          {gallery && (
            <>
              {(
                [
                  ["left-4", gallery.previousLabel, gallery.onPrevious],
                  ["right-4", gallery.nextLabel, gallery.onNext],
                ] as const
              ).map(([side, label, go], i) => (
                <button
                  key={side}
                  type="button"
                  // Not `disabled`: the focus stays, and with it the arrow
                  // keys; and a click past the last one doesn't fall through
                  // to the backdrop, which would close the preview.
                  aria-disabled={!go}
                  onClick={(event) => {
                    event.stopPropagation()
                    go?.()
                  }}
                  className={cn(
                    "absolute top-1/2 z-10 -translate-y-1/2 rounded-full bg-background/60 p-1.5 text-foreground/80 hover:bg-background/80 hover:text-foreground aria-disabled:opacity-30",
                    side
                  )}
                  aria-label={label}
                  title={label}
                >
                  {i === 0 ? (
                    <ChevronLeft className="h-5 w-5" />
                  ) : (
                    <ChevronRight className="h-5 w-5" />
                  )}
                </button>
              ))}
              <span className="absolute bottom-4 left-1/2 -translate-x-1/2 rounded-full bg-background/60 px-2.5 py-1 text-xs tabular-nums text-foreground/80">
                {gallery.position}
              </span>
            </>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

export { ImagePreviewDialog }
