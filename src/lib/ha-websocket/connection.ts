import type { WebSocketMessage } from '@/types/ha'
import type { HAWebSocketState } from './types'
import { RECONNECT_DELAY, RESUME_PING_TIMEOUT } from '@/lib/constants'
import { getValidAccessToken } from '@/lib/ha-oauth'
import { logger } from '@/lib/logger'
import {
  notifyConnectionHandlers,
  clearPendingCallbacks,
  registerCallback,
  notifyConnectionErrorHandlers,
  notifyMessageHandlers,
  notifyRegistryHandlers,
} from './message-router'
import { runConnectionDiagnostics, type DiagnosticResult } from '@/lib/connection-diagnostics'
import { logError, log, setUserContext, getConnectionType } from '@/lib/crashlytics'
import { Capacitor } from '@capacitor/core'

type MessageCallback = (message: WebSocketMessage) => void

export function configure(
  state: HAWebSocketState,
  url: string,
  token: string,
  useOAuth = false
): void {
  const socketUrl = url.replace('http', 'ws') + '/api/websocket'
  if (state.url && state.url !== socketUrl) clearHomeData(state)
  state.url = socketUrl
  state.token = token
  state.useOAuth = useOAuth
}

/** Forget everything loaded from the previous server, so two homes never mix. */
function clearHomeData(state: HAWebSocketState): void {
  state.config = null
  state.entities.clear()
  state.entityAreas.clear()
  state.optimisticOverrides.clear()
  state.areaRegistry.clear()
  state.entityRegistry.clear()
  state.deviceRegistry.clear()
  state.labels.clear()
  state.floors.clear()
  notifyMessageHandlers(state)
  notifyRegistryHandlers(state)
}

export function connect(state: HAWebSocketState, onMessage: MessageCallback): void {
  const readyState = state.ws?.readyState
  if (readyState === WebSocket.OPEN || readyState === WebSocket.CONNECTING) return

  clearReconnectTimeout(state)
  state.wantsConnection = true
  const connectionId = ++state.connectionId
  const isCurrent = () => state.connectionId === connectionId

  try {
    const socket = new WebSocket(state.url)
    state.ws = socket

    socket.onopen = () => {
      logger.debug('HA WS', 'Connected')
    }

    socket.onmessage = (event) => {
      if (!isCurrent()) return
      state.lastMessageAt = Date.now()
      onMessage(JSON.parse(event.data as string) as WebSocketMessage)
    }

    socket.onclose = () => {
      // A socket we closed or replaced on purpose must not trigger a reconnect
      if (!isCurrent()) return
      logger.debug('HA WS', 'Disconnected')
      endSession(state)
      void handleConnectionFailure(state, onMessage)
    }

    socket.onerror = (error) => {
      if (!isCurrent()) return
      logger.error('HA WS', 'Error:', error)
      void logError(new Error('WebSocket error event'), 'websocket-error')
    }
  } catch (error) {
    logger.error('HA WS', 'Connection failed:', error)
    void logError(error instanceof Error ? error : new Error(String(error)), 'websocket-connect')
    void handleConnectionFailure(state, onMessage)
  }
}

/** Drop everything tied to one socket and fail its unanswered requests right away. */
function endSession(state: HAWebSocketState): void {
  state.ws = null
  state.isAuthenticated = false
  for (const timer of state.registryReloadTimers.values()) clearTimeout(timer)
  state.registryReloadTimers.clear()
  clearPendingCallbacks(state)
  notifyConnectionHandlers(state, false)
}

async function handleConnectionFailure(
  state: HAWebSocketState,
  onMessage: MessageCallback
): Promise<void> {
  const connectionId = state.connectionId

  // Run diagnostics only on initial connection failure
  if (state.isInitialConnection && state.url && state.token) {
    logger.debug('HA WS', 'Running connection diagnostics...')
    void log('WebSocket connection failed, running diagnostics')
    const httpUrl = state.url.replace(/^ws/, 'http').replace('/api/websocket', '')
    const diagnostic = await runConnectionDiagnostics(httpUrl, state.token)

    // Disconnected or reconnected while diagnostics ran
    if (state.connectionId !== connectionId) return

    state.lastDiagnostic = diagnostic
    notifyConnectionErrorHandlers(state, diagnostic)

    // Log the diagnostic result if there's a failure
    if (!diagnostic.httpsReachable || !diagnostic.websocketReachable || !diagnostic.authValid) {
      void logError(
        new Error(
          `Connection diagnostic: https=${diagnostic.httpsReachable}, ws=${diagnostic.websocketReachable}, auth=${diagnostic.authValid}, error=${diagnostic.errorType}`
        ),
        'websocket-diagnostic'
      )
    }
  }

  scheduleReconnect(state, onMessage)
}

/** Close the connection and stay disconnected until connect() is called again. */
export function disconnect(state: HAWebSocketState): void {
  state.wantsConnection = false
  clearReconnectTimeout(state)
  abandonSocket(state)
}

function abandonSocket(state: HAWebSocketState): void {
  state.connectionId++
  const socket = state.ws
  endSession(state)
  socket?.close()
}

/**
 * Make sure the connection really works, and replace it if not.
 *
 * A socket can die without a close event, typically while a phone sleeps, and then looks
 * open until the OS gives up minutes later. Does nothing after disconnect().
 */
export function checkConnection(
  state: HAWebSocketState,
  onMessage: MessageCallback,
  timeoutMs = RESUME_PING_TIMEOUT
): void {
  if (!state.wantsConnection || state.isPinging) return
  if (!state.isAuthenticated || state.ws?.readyState !== WebSocket.OPEN) {
    connect(state, onMessage) // Skips the reconnect delay; no-op if already connecting
    return
  }

  const { connectionId } = state
  const sentAt = Date.now()
  const id = state.messageId++
  state.isPinging = true
  registerCallback(
    state,
    id,
    (success) => {
      state.isPinging = false
      // Any message since the ping proves the socket is alive
      if (success || state.connectionId !== connectionId || state.lastMessageAt > sentAt) return
      if (!state.isAuthenticated) return // Closed normally, which reconnects by itself
      logger.warn('HA WS', 'Connection stopped responding, reconnecting')
      abandonSocket(state)
      connect(state, onMessage)
    },
    timeoutMs
  )
  state.ws.send(JSON.stringify({ id, type: 'ping' }))
}

/**
 * Stop after HA refused our credentials. Retrying the same ones cannot succeed, and
 * repeated failed logins can get the user's IP banned by HA.
 */
export function handleAuthRejected(state: HAWebSocketState): void {
  disconnect(state)
  const diagnostic: DiagnosticResult = {
    httpsReachable: true,
    websocketReachable: true,
    authValid: false,
    errorType: 'auth',
    timestamp: Date.now(),
  }
  state.lastDiagnostic = diagnostic
  notifyConnectionErrorHandlers(state, diagnostic)
}

function clearReconnectTimeout(state: HAWebSocketState): void {
  if (!state.reconnectTimeout) return
  clearTimeout(state.reconnectTimeout)
  state.reconnectTimeout = null
}

function scheduleReconnect(state: HAWebSocketState, onMessage: MessageCallback): void {
  if (state.reconnectTimeout) return

  state.reconnectTimeout = setTimeout(() => {
    state.reconnectTimeout = null
    logger.debug('HA WS', 'Attempting reconnect...')
    connect(state, onMessage)
  }, RECONNECT_DELAY)
}

/** For OAuth, refreshes the access token before sending auth message. */
export async function authenticate(state: HAWebSocketState): Promise<void> {
  const socket = state.ws

  // If using OAuth, get a fresh token (handles refresh automatically)
  if (state.useOAuth) {
    void log('Authenticating with OAuth')
    const result = await getValidAccessToken()
    if (state.ws !== socket) return // Replaced or closed while the token refreshed

    if (result.status === 'valid') {
      state.token = result.token
    } else if (result.status === 'network-error') {
      // Credentials are still valid: closing the socket schedules a normal reconnect
      logger.warn('HA WS', 'Network error getting token, will retry on reconnect')
      void logError(
        new Error('OAuth network error during authentication'),
        'websocket-auth-network'
      )
      socket?.close()
      return
    } else {
      logger.error('HA WS', 'OAuth token unavailable:', result.status)
      void logError(new Error(`OAuth token unavailable: ${result.status}`), 'websocket-auth-failed')
      handleAuthRejected(state)
      return
    }
  }

  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: 'auth', access_token: state.token }))
  }
}

/** Call after successful authentication to set user context for crash reporting */
export function setConnectionContext(state: HAWebSocketState): void {
  if (!state.url) return

  const httpUrl = state.url.replace(/^ws/, 'http').replace('/api/websocket', '')
  const platform = Capacitor.getPlatform() as 'web' | 'ios' | 'android'
  const connectionType = getConnectionType(httpUrl)
  const authMethod = state.useOAuth ? 'oauth' : 'token'

  void setUserContext({
    platform,
    connectionType,
    authMethod,
    entityCount: state.entities?.size,
    areaCount: state.areaRegistry?.size,
    floorCount: state.floors?.size,
  })
}

export function isConnected(state: HAWebSocketState): boolean {
  return state.isAuthenticated
}
