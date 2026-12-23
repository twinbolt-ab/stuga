/**
 * Home Assistant WebSocket Module
 *
 * Provides a WebSocket connection to Home Assistant for real-time
 * entity state updates and registry management.
 *
 * Usage:
 *   import { configure, connect, getEntities, callService } from '@/lib/ha-websocket'
 */

import type {
  HAEntity,
  WebSocketMessage,
  HALabel,
  HAFloor,
  AreaRegistryEntry,
  EntityRegistryEntry,
} from '@/types/ha'
import { createInitialState } from './types'
import type {
  MessageHandler,
  ConnectionHandler,
  RegistryHandler,
  ConnectionErrorHandler,
} from './types'
import type { DiagnosticResult } from '@/lib/connection-diagnostics'
import * as conn from './connection'
import * as router from './message-router'
import * as registry from './registry-manager'
import * as areaSvc from './area-service'
import * as floorSvc from './floor-service'
import * as entitySvc from './entity-service'
import * as labelSvc from './label-service'
import * as favoritesSvc from './favorites-service'
import * as coverSvc from './cover-service'
import { logger } from '@/lib/logger'
import { PING_TIMEOUT } from '@/lib/constants'
import { getConnectionType } from '@/lib/crashlytics'
import { logConnectionSuccess, logConnectionFailure } from '@/lib/analytics'

// Module-private singleton state
const state = createInitialState()

// Internal message handler
function handleMessage(message: WebSocketMessage): void {
  switch (message.type) {
    case 'auth_required':
      void conn.authenticate(state)
      break

    case 'auth_ok': {
      logger.debug('HA WS', 'Authenticated')
      state.isAuthenticated = true
      state.isInitialConnection = false // Successful connection, future failures are reconnects
      state.lastDiagnostic = null // Clear any previous diagnostic
      router.notifyConnectionHandlers(state, true)
      registry.startSync(state)
      // Set user context for crash reporting (counts may be 0 initially, updated later)
      conn.setConnectionContext(state)
      // Log analytics event
      const httpUrl = state.url.replace(/^ws/, 'http').replace('/api/websocket', '')
      void logConnectionSuccess(
        getConnectionType(httpUrl),
        state.useOAuth ? 'oauth' : 'token',
        state.entities?.size,
        state.areaRegistry?.size
      )
      break
    }

    case 'auth_invalid': {
      logger.error('HA WS', 'Authentication failed')
      // Log analytics event
      const httpUrlInvalid = state.url.replace(/^ws/, 'http').replace('/api/websocket', '')
      void logConnectionFailure(
        getConnectionType(httpUrlInvalid),
        state.useOAuth ? 'oauth' : 'token',
        'auth_invalid'
      )
      conn.handleAuthRejected(state)
      break
    }

    case 'result':
      if (message.id) {
        if (!message.success && message.error) {
          logger.error('HA WS', 'Command failed:', message.error.code, message.error.message)
        }
        router.handlePendingCallback(
          state,
          message.id,
          message.success ?? false,
          message.result,
          message.error
        )
      }
      break

    case 'pong':
      if (message.id) router.handlePendingCallback(state, message.id, true)
      break

    case 'event':
      if (message.event?.event_type === 'state_changed') {
        const { entity_id, new_state } = message.event.data
        registry.handleStateChange(state, entity_id, new_state)
      } else if (message.event) {
        registry.handleRegistryEvent(state, message.event.event_type)
      }
      break
  }
}

state.slowRequestHandler = () => {
  // While a large load is arriving, a late answer says nothing about the connection
  if (state.pendingLoads === 0) conn.checkConnection(state, handleMessage, PING_TIMEOUT)
}

// Connection
export const configure = (url: string, token: string, useOAuth = false) => {
  conn.configure(state, url, token, useOAuth)
}
export const connect = () => {
  conn.connect(state, handleMessage)
}
export const disconnect = () => {
  conn.disconnect(state)
}
/** Call when the app returns to the foreground. */
export const checkConnection = () => {
  conn.checkConnection(state, handleMessage)
}
export const isConnected = () => conn.isConnected(state)
export const getUrl = () => state.url
export const isUsingOAuth = () => state.useOAuth
export const updateToken = (token: string) => {
  state.token = token
}

// Subscriptions
export const onMessage = (handler: MessageHandler) => router.addMessageHandler(state, handler)
export const onConnection = (handler: ConnectionHandler) =>
  router.addConnectionHandler(state, handler)
export const onRegistryUpdate = (handler: RegistryHandler) =>
  router.addRegistryHandler(state, handler)
export const onConnectionError = (handler: ConnectionErrorHandler) =>
  router.addConnectionErrorHandler(state, handler)

// Diagnostics
export const getLastDiagnostic = (): DiagnosticResult | null => state.lastDiagnostic
export const clearDiagnostic = () => {
  state.lastDiagnostic = null
}
export const resetInitialConnection = () => {
  state.isInitialConnection = true
}

// Entities
export const getEntities = () => entitySvc.getEntities(state)
export const getEntity = (entityId: string) => entitySvc.getEntity(state, entityId)
export const getEntityRegistry = () => entitySvc.getEntityRegistry(state)
export const getLabels = () => entitySvc.getLabels(state)
export const getEntityIcon = (entityId: string) => entitySvc.getEntityIcon(state, entityId)
export const getEntityOrder = (entityId: string) => entitySvc.getEntityOrder(state, entityId)
export const setEntityOrder = (entityId: string, order: number) =>
  entitySvc.setEntityOrder(state, entityId, order)
export const updateEntity = (
  entityId: string,
  updates: {
    name?: string | null
    area_id?: string | null
    icon?: string | null
    device_class?: string | null
  }
) => entitySvc.updateEntity(state, entityId, updates)
export const isEntityHidden = (entityId: string) => entitySvc.isEntityHidden(state, entityId)
export const isEntityAuxiliary = (entityId: string) => entitySvc.isEntityAuxiliary(state, entityId)
export const getHiddenEntities = () => entitySvc.getHiddenEntities(state)
export const setEntityHidden = (entityId: string, hidden: boolean) =>
  entitySvc.setEntityHidden(state, entityId, hidden)
export const isEntityHiddenInStuga = (entityId: string) =>
  entitySvc.isEntityHiddenInStuga(state, entityId)
export const getStugaHiddenEntities = () => entitySvc.getStugaHiddenEntities(state)
export const setEntityHiddenInStuga = (entityId: string, hidden: boolean, alsoHideInHA = false) =>
  entitySvc.setEntityHiddenInStuga(state, entityId, hidden, alsoHideInHA)
export const syncStugaHiddenToHA = (hideInHA: boolean) =>
  entitySvc.syncStugaHiddenToHA(state, hideInHA)
export const deleteScene = (entityId: string) => entitySvc.deleteScene(state, entityId)
export const callService = (domain: string, service: string, data?: Record<string, unknown>) =>
  entitySvc.callService(state, domain, service, data)
export const setOptimisticState = (entityId: string, newState: string, brightness?: number) => {
  entitySvc.setOptimisticState(state, entityId, newState, brightness)
}

// Areas
export const getAreaRegistry = () => state.areaRegistry
export const getAreaIcon = (areaId: string) => areaSvc.getAreaIcon(state, areaId)
export const getAreaOrder = (areaId: string) => areaSvc.getAreaOrder(state, areaId)
export const setAreaOrder = (areaId: string, order: number) =>
  areaSvc.setAreaOrder(state, areaId, order)
export const getAreaTemperatureSensor = (areaId: string) =>
  areaSvc.getAreaTemperatureSensor(state, areaId)
export const setAreaTemperatureSensor = (areaId: string, sensorEntityId: string | null) =>
  areaSvc.setAreaTemperatureSensor(state, areaId, sensorEntityId)
export const updateArea = (
  areaId: string,
  updates: { name?: string; floor_id?: string | null; icon?: string | null }
) => areaSvc.updateArea(state, areaId, updates)
export const createArea = (name: string, floorId?: string) =>
  areaSvc.createArea(state, name, floorId)
export const deleteArea = (areaId: string) => areaSvc.deleteArea(state, areaId)

// Floors
export const getFloors = () => floorSvc.getFloors(state)
export const getFloor = (floorId: string) => floorSvc.getFloor(state, floorId)
export const getFloorOrder = (floorId: string) => floorSvc.getFloorOrder(state, floorId)
export const updateFloor = (floorId: string, updates: { name?: string; icon?: string | null }) =>
  floorSvc.updateFloor(state, floorId, updates)
export const setFloorOrder = (floorId: string, order: number) =>
  floorSvc.setFloorOrder(state, floorId, order)
export const saveFloorOrderBatch = (orderedFloors: HAFloor[], originalFloors: HAFloor[]) =>
  floorSvc.saveFloorOrderBatch(state, orderedFloors, originalFloors)
export const createFloor = (name: string) => floorSvc.createFloor(state, name)
export const deleteFloor = (floorId: string) => floorSvc.deleteFloor(state, floorId)

// Labels (for cleanup operations)
export const deleteLabel = (labelId: string) => labelSvc.deleteLabel(state, labelId)
export const removeAreaLabels = (areaId: string, labelIds: ReadonlySet<string>) =>
  labelSvc.removeLabels(state, { kind: 'area', id: areaId }, labelIds)
export const removeEntityLabels = (entityId: string, labelIds: ReadonlySet<string>) =>
  labelSvc.removeLabels(state, { kind: 'entity', id: entityId }, labelIds)

// Favorites
export const hasFavorites = () => favoritesSvc.hasFavorites(state)
export const getEntityFavoriteInfo = (entityId: string) =>
  favoritesSvc.getEntityFavoriteInfo(state, entityId)
export const getAreaFavoriteInfo = (areaId: string) =>
  favoritesSvc.getAreaFavoriteInfo(state, areaId)
export const getAllFavoriteEntityIds = () => favoritesSvc.getAllFavoriteEntityIds(state)
export const getAllFavoriteAreaIds = () => favoritesSvc.getAllFavoriteAreaIds(state)
export const addEntityToFavorites = (entityId: string, section: 'scene' | 'entity') =>
  favoritesSvc.addEntityToFavorites(state, entityId, section)
export const addAreaToFavorites = (areaId: string) => favoritesSvc.addAreaToFavorites(state, areaId)
export const removeEntityFromFavorites = (entityId: string) =>
  favoritesSvc.removeEntityFromFavorites(state, entityId)
export const removeAreaFromFavorites = (areaId: string) =>
  favoritesSvc.removeAreaFromFavorites(state, areaId)
export const updateEntityFavoriteOrder = (entityId: string, newOrder: number) =>
  favoritesSvc.updateEntityFavoriteOrder(state, entityId, newOrder)
export const updateAreaFavoriteOrder = (areaId: string, newOrder: number) =>
  favoritesSvc.updateAreaFavoriteOrder(state, areaId, newOrder)
export const updateEntityFavoriteOrderBatch = (updates: { entityId: string; order: number }[]) =>
  favoritesSvc.updateEntityFavoriteOrderBatch(state, updates)
export const updateAreaFavoriteOrderBatch = (updates: { areaId: string; order: number }[]) =>
  favoritesSvc.updateAreaFavoriteOrderBatch(state, updates)

// Covers
export const getCoverSettings = (entityId: string) => coverSvc.getCoverSettings(state, entityId)
export const setCoverInverted = (entityId: string, inverted: boolean) =>
  coverSvc.setCoverInverted(state, entityId, inverted)
export const setCoverClosedPrc = (entityId: string, prc: number | null) =>
  coverSvc.setCoverClosedPrc(state, entityId, prc)

// State access (for metadata service)
export const getState = () => state

// Config access
export const getConfig = () => state.config
export const getTemperatureUnit = () => state.config?.unit_system?.temperature ?? '°C'

// Re-export types
export type {
  HAWebSocketState,
  MessageHandler,
  ConnectionHandler,
  RegistryHandler,
  ConnectionErrorHandler,
  HAConfig,
  HAUnitSystem,
} from './types'
export type { HAEntity, HALabel, HAFloor, AreaRegistryEntry, EntityRegistryEntry }
export type { DiagnosticResult, ConnectionErrorType } from '@/lib/connection-diagnostics'
