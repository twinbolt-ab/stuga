import type { HAWebSocketState } from './types'
import { registerCallback } from './message-router'

/** A Home Assistant command that failed, was refused, or never reached the server. */
export class HARequestError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'HARequestError'
    this.code = code
  }
}

/**
 * Send a command and wait for its result.
 *
 * Rejects at once when there is no authenticated connection, and as soon as the
 * socket closes, so callers never sit out the full timeout while offline.
 */
export function request<T = unknown>(
  state: HAWebSocketState,
  command: { type: string } & Record<string, unknown>,
  timeoutMs?: number
): Promise<T> {
  return new Promise((resolve, reject) => {
    const socket = state.ws
    if (!state.isAuthenticated || socket?.readyState !== WebSocket.OPEN) {
      reject(new HARequestError('not_connected', 'Not connected to Home Assistant'))
      return
    }

    // Home Assistant requires increasing ids, so take the id and send in one step
    const id = state.messageId++
    registerCallback(
      state,
      id,
      (success, result, error) => {
        if (success) {
          resolve(result as T)
        } else {
          reject(
            new HARequestError(
              error?.code ?? 'unknown_error',
              error?.message ?? `${command.type} failed`
            )
          )
        }
      },
      timeoutMs
    )
    socket.send(JSON.stringify({ ...command, id }))
  })
}
