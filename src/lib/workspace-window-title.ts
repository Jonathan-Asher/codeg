/**
 * A workspace window's title: what it shows, so two windows of the same
 * workspace read apart wherever the system lists windows (the Window menu,
 * ⌘`, Mission Control, the Dock, the taskbar). The desktop app copies the
 * document title into the native one.
 *
 *   <active tab> — <folder> · <server>
 *
 * The server only for a remote workspace; the tab only when one is open.
 */
export function workspaceWindowTitle(parts: {
  tabTitle?: string | null
  folderName?: string | null
  serverName?: string | null
}): string {
  const tab = parts.tabTitle?.trim() || null
  const folder = parts.folderName?.trim() || null
  const server = parts.serverName?.trim() || null
  const place = [folder, server].filter(Boolean).join(" · ")
  if (tab && place) return `${tab} — ${place}`
  return tab ?? (place || "codeg")
}
