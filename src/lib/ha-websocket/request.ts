import type { HAWebSocketState } from './types'
import { registerCallback } from './message-router'
import { SLOW_REQUEST_DELAY } from '@/lib/constants'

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
 * socket closes. A slow answer triggers a connection check, so a dead socket is noticed
 * long before the timeout, while a command that is merely slow may keep running.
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
    const slowTimer = setTimeout(() => {
      state.slowRequestHandler?.()
    }, SLOW_REQUEST_DELAY)
    registerCallback(
      state,
      id,
      (success, result, error) => {
        clearTimeout(slowTimer)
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
