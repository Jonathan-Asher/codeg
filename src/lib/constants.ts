export const CONNECTION_IDLE_TIMEOUT_MS = 1 * 60 * 1000 // 1 minute
export const IDLE_SWEEP_INTERVAL_MS = 60 * 1000 // 1 minute
// Keepalive cadence for backend idle-sweep protection. Must be tighter
// than the backend's CODEG_ACP_IDLE_TIMEOUT_SECS (default 180s) so each
// open tab gets at least one touch per backend timeout window — 30s
// gives ample safety margin under network jitter.
export const CONNECTION_KEEPALIVE_INTERVAL_MS = 30 * 1000 // 30 seconds
// How long an idle background open tab stays pinned by frontend keepalive
// before handing off to the backend's idle sweep / WarmPolicy (which keeps
// the 3 most recently viewed sessions warm for 20 minutes and reaps older
// idle agents + MCP helpers instead of keeping every open tab alive forever).
export const BACKGROUND_TAB_KEEPALIVE_MS = 2 * 60 * 1000 // 2 minutes
// How long an idle active tab stays pinned while the whole window is unfocused
// or hidden (`getWindowIdle()`), before handing off to the backend's warm
// timeout so unattended sessions and their MCP children don't burn battery
// overnight.
export const IDLE_WINDOW_KEEPALIVE_MS = 10 * 60 * 1000 // 10 minutes
