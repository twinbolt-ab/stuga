/**
 * Label Store
 *
 * The only place that writes labels on entities and areas. Home Assistant replaces
 * the whole label list on every update, so writing back a cached list would erase
 * labels added elsewhere (the HA UI, another phone). Every write therefore reads the
 * current list first and changes only the labels it owns.
 */

import type { AreaRegistryEntry, EntityRegistryEntry, HALabel } from '@/types/ha'
import { isHALabel } from '@/types/ha'
import type { HAWebSocketState } from './types'
import { notifyRegistryHandlers } from './message-router'
import { HARequestError, request } from './request'

export type LabelTarget = { kind: 'entity'; id: string } | { kind: 'area'; id: string }

/** Receives the current label ids and returns the ones to store. Must not mutate its input. */
export type LabelChange = (current: string[]) => string[]

interface UpdateLabelsOptions {
  /** Show the change locally before HA confirms it, and undo it if HA refuses. */
  optimistic?: boolean
  /** Skip the registry notification, for batches that notify once at the end. */
  silent?: boolean
}

function findLabelId(state: HAWebSocketState, name: string): string | undefined {
  for (const [labelId, label] of state.labels) {
    if (label.name === name) return labelId
  }
  return undefined
}

async function createLabel(state: HAWebSocketState, name: string): Promise<string> {
  try {
    const label = await request(state, { type: 'config/label_registry/create', name })
    if (!isHALabel(label)) throw new Error(`Failed to create label ${name}`)
    state.labels.set(label.label_id, label)
    return label.label_id
  } catch (error) {
    if (error instanceof HARequestError && error.code === 'not_connected') throw error
    // Another client may have created it since our last registry load
    const labels = await request<HALabel[]>(state, { type: 'config/label_registry/list' })
    const existing = labels.find((label) => label.name === name)
    if (!existing) throw error
    state.labels.set(existing.label_id, existing)
    return existing.label_id
  }
}

/** Returns the id of the label with this name, creating it once even under concurrent calls. */
export async function ensureLabel(state: HAWebSocketState, name: string): Promise<string> {
  const existing = findLabelId(state, name)
  if (existing) return existing

  const pending = state.pendingLabels.get(name)
  if (pending) return pending

  const creation = createLabel(state, name).finally(() => state.pendingLabels.delete(name))
  state.pendingLabels.set(name, creation)
  return creation
}

/** Drops the labels whose name matches. Labels we have no name for are always kept. */
export function withoutLabels(
  state: HAWebSocketState,
  labelIds: string[],
  matches: (name: string) => boolean
): string[] {
  return labelIds.filter((id) => {
    const name = state.labels.get(id)?.name
    return name === undefined || !matches(name)
  })
}

function getCachedLabels(state: HAWebSocketState, target: LabelTarget): string[] | undefined {
  const registry = target.kind === 'entity' ? state.entityRegistry : state.areaRegistry
  const entry = registry.get(target.id)
  return entry && (entry.labels ?? [])
}

function setCachedLabels(state: HAWebSocketState, target: LabelTarget, labels: string[]): void {
  // Look the entry up again: a registry reload may have replaced it while we waited
  const registry = target.kind === 'entity' ? state.entityRegistry : state.areaRegistry
  const entry = registry.get(target.id)
  if (entry) entry.labels = labels
}

async function readLabels(state: HAWebSocketState, target: LabelTarget): Promise<string[]> {
  let entry: EntityRegistryEntry | AreaRegistryEntry | undefined
  if (target.kind === 'entity') {
    entry = await request<EntityRegistryEntry>(state, {
      type: 'config/entity_registry/get',
      entity_id: target.id,
    })
  } else {
    // HA has no command to read a single area
    const areas = await request<AreaRegistryEntry[]>(state, { type: 'config/area_registry/list' })
    entry = areas.find((area) => area.area_id === target.id)
  }
  // Without a known list, a write could erase labels, so refuse
  if (!Array.isArray(entry?.labels)) {
    throw new HARequestError('labels_unavailable', `Could not read labels of ${target.id}`)
  }
  return entry.labels
}

async function writeLabels(
  state: HAWebSocketState,
  target: LabelTarget,
  labels: string[]
): Promise<void> {
  await request(
    state,
    target.kind === 'entity'
      ? { type: 'config/entity_registry/update', entity_id: target.id, labels }
      : { type: 'config/area_registry/update', area_id: target.id, labels }
  )
}

function isSameSet(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id) => b.includes(id))
}

/**
 * Change the labels of an entity or area without touching labels owned by others.
 *
 * Updates to the same target run one after another. HA offers no compare-and-set, so
 * an edit made elsewhere between our read and our write can still be lost.
 */
export async function updateLabels(
  state: HAWebSocketState,
  target: LabelTarget,
  change: LabelChange,
  { optimistic = false, silent = false }: UpdateLabelsOptions = {}
): Promise<void> {
  const before = getCachedLabels(state, target)
  const shown = optimistic && before ? change(before) : undefined
  if (shown) {
    setCachedLabels(state, target, shown)
    notifyRegistryHandlers(state)
  }

  const run = async () => {
    const current = await readLabels(state, target)
    const next = change(current)
    if (!isSameSet(current, next)) await writeLabels(state, target, next)
    setCachedLabels(state, target, next)
  }

  const key = `${target.kind}:${target.id}`
  const previous = state.labelQueues.get(key) ?? Promise.resolve()
  const task = previous.then(run, run)
  state.labelQueues.set(key, task)

  try {
    await task
  } catch (error) {
    // Undo only our own preview, not a newer value that arrived meanwhile
    if (shown && before && getCachedLabels(state, target) === shown) {
      setCachedLabels(state, target, before)
      notifyRegistryHandlers(state)
    }
    throw error
  } finally {
    if (state.labelQueues.get(key) === task) state.labelQueues.delete(key)
  }

  if (!silent) notifyRegistryHandlers(state)
}
