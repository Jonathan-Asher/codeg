import { create } from "zustand"

/** The session the "Move to another computer" dialog is open for, and where
 *  to. One dialog for the whole window (`MoveToServerHost`), opened from any
 *  session menu. */
export interface MoveToServerRequest {
  conversationId: number
  connectionId: number
  serverName: string
}

interface MoveToServerState {
  request: MoveToServerRequest | null
  open: (request: MoveToServerRequest) => void
  close: () => void
}

export const useMoveToServerStore = create<MoveToServerState>((set) => ({
  request: null,
  open: (request) => set({ request }),
  close: () => set({ request: null }),
}))

/** Open the dialog for moving `conversationId` to a saved server. */
export function openMoveToServer(request: MoveToServerRequest): void {
  useMoveToServerStore.getState().open(request)
}
