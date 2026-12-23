import type { HAEntity, HALabel, HAFloor, AreaRegistryEntry, EntityRegistryEntry } from '@/types/ha'
import type { DiagnosticResult } from '@/lib/connection-diagnostics'

// Optimistic state override for immediate UI feedback
export interface OptimisticOverride {
  state: string
  brightness?: number // 0-255 for lights
  expiresAt: number
}

// Handler types
export type MessageHandler = (entities: Map<string, HAEntity>) => void
export type ConnectionHandler = (connected: boolean) => void
export type RegistryHandler = () => void
export type ConnectionErrorHandler = (diagnostic: DiagnosticResult) => void

// Callback for pending WebSocket requests
export interface PendingCallback {
  callback: (success: boolean, result?: unknown, error?: { code: string; message: string }) => void
  timeout: NodeJS.Timeout
}

// Home Assistant unit system from config
export interface HAUnitSystem {
  length: string
  mass: string
  temperature: string // "°C" or "°F"
  volume: string
}

// Home Assistant config response
export interface HAConfig {
  unit_system: HAUnitSystem
  location_name?: string
  time_zone?: string
  version?: string
}

export type RegistryKind = 'label' | 'floor' | 'area' | 'device' | 'entity'

// The parts of a device registry entry we use
export interface DeviceRegistryEntry {
  id: string
  area_id?: string | null
  parent_device_id?: string | null
}

// Shared state interface - internal state accessible by all modules
export interface HAWebSocketState {
  // Connection
  ws: WebSocket | null
  url: string
  token: string
  useOAuth: boolean
  messageId: number
  isAuthenticated: boolean
  reconnectTimeout: NodeJS.Timeout | null
  /** Bumped on every connect and disconnect, so events from an old socket can be ignored */
  connectionId: number
  /** True from connect() until disconnect(), including while waiting to reconnect */
  wantsConnection: boolean
  lastMessageAt: number
  isPinging: boolean
  /** Large registry and state loads in progress; other answers queue up behind them */
  pendingLoads: number
  /** Called when a command has gone unanswered for a while */
  slowRequestHandler: (() => void) | null
  isInitialConnection: boolean
  lastDiagnostic: DiagnosticResult | null

  // HA config (unit system, etc.)
  config: HAConfig | null

  // Entities
  entities: Map<string, HAEntity>
  entityAreas: Map<string, string>
  optimisticOverrides: Map<string, OptimisticOverride>

  // Registries
  areaRegistry: Map<string, AreaRegistryEntry>
  entityRegistry: Map<string, EntityRegistryEntry>
  deviceRegistry: Map<string, DeviceRegistryEntry>
  labels: Map<string, HALabel>
  floors: Map<string, HAFloor>

  // Sync bookkeeping
  registryReloadTimers: Map<RegistryKind, NodeJS.Timeout>
  pendingLabels: Map<string, Promise<string>>
  labelQueues: Map<string, Promise<void>>

  // Handlers
  messageHandlers: Set<MessageHandler>
  connectionHandlers: Set<ConnectionHandler>
  registryHandlers: Set<RegistryHandler>
  connectionErrorHandlers: Set<ConnectionErrorHandler>
  pendingCallbacks: Map<number, PendingCallback>
}

// Create initial state
export function createInitialState(): HAWebSocketState {
  return {
    ws: null,
    url: '',
    token: '',
    useOAuth: false,
    messageId: 1,
    isAuthenticated: false,
    reconnectTimeout: null,
    connectionId: 0,
    wantsConnection: false,
    lastMessageAt: 0,
    isPinging: false,
    pendingLoads: 0,
    slowRequestHandler: null,
    isInitialConnection: true,
    lastDiagnostic: null,

    config: null,

    entities: new Map(),
    entityAreas: new Map(),
    optimisticOverrides: new Map(),

    areaRegistry: new Map(),
    entityRegistry: new Map(),
    deviceRegistry: new Map(),
    labels: new Map(),
    floors: new Map(),

    registryReloadTimers: new Map(),
    pendingLabels: new Map(),
    labelQueues: new Map(),

    messageHandlers: new Set(),
    connectionHandlers: new Set(),
    registryHandlers: new Set(),
    connectionErrorHandlers: new Set(),
    pendingCallbacks: new Map(),
  }
}
