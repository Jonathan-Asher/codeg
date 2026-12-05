/**
 * A workspace window's title: what it shows, so two windows of the same
 * workspace read apart wherever the system lists windows (the Window menu,
 * ⌘`, Mission Control, the Dock, the taskbar). The desktop app copies the
 * document title into the native one.
 *
 *   <space> — <active tab> — <folder> · <server>
 *
 * The space only when the window shows one by name (see the workspace
 * layout); the server only for a remote workspace; the tab only when one is
 * open.
 */
export function workspaceWindowTitle(parts: {
  spaceName?: string | null
  tabTitle?: string | null
  folderName?: string | null
  serverName?: string | null
}): string {
  const space = parts.spaceName?.trim() || null
  const tab = parts.tabTitle?.trim() || null
  const folder = parts.folderName?.trim() || null
  const server = parts.serverName?.trim() || null
  const place = [folder, server].filter(Boolean).join(" · ")
  const rest = tab && place ? `${tab} — ${place}` : (tab ?? place)
  if (space) return rest ? `${space} — ${rest}` : space
  return rest || "codeg"
}
