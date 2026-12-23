# lib/ha-websocket — Home Assistant WebSocket

Long-lived WebSocket connection to Home Assistant. Module-private singleton state. Public API is the `index.ts` barrel — **always import from `@/lib/ha-websocket`, never from a sub-file**.

## Files

| File | Role |
|------|------|
| `index.ts` | The public API. The only file outside this folder should import from. |
| `connection.ts` | Open/close the socket, auth, reconnect logic. |
| `message-router.ts` | Dispatches incoming messages, manages pending request callbacks and subscription handlers. |
| `request.ts` | `request(state, command)`: the only way to send a command and await its result. Rejects at once when offline. |
| `label-store.ts` | `ensureLabel` + `updateLabels`: the only code that writes labels on entities and areas. |
| `registry-manager.ts` | Subscribes to state and registry changes; loads the registries on auth and reloads one when HA says it changed. |
| `entity-areas.ts` | Works out which room each entity is in (own area, then device, then parent device). |
| `entity-service.ts` | Entity reads/writes: state, registry, hidden flags, ordering, `callService`. Owns the `stuga-hidden` label. |
| `cover-service.ts` | Per-cover Stuga overrides (inverted direction, custom closed-position). Owns `stuga-cover-inverted` and `stuga-cover-closed-prc-*` labels. |
| `area-service.ts` | Area (room) CRUD + ordering. Owns `stuga-room-order-XX` and `stuga-temp-sensor.<entity_id>` labels. |
| `floor-service.ts` | Floor CRUD + ordering. |
| `favorites-service.ts` | Favorited rooms/scenes/entities. Owns `stuga-favorite-{A,B,C}-XX` labels. |
| `label-service.ts` | Generic label registry operations (delete, etc.) used during cleanup. |
| `types.ts` | Internal types (state, handler signatures, `OptimisticOverride`). |

## Architecture in one paragraph

`index.ts` holds a single `state` (created by `createInitialState()`). It wires `connection.ts` (raw socket) to `message-router.ts` (callback dispatch) to `registry-manager.ts` (state-change events + registry refresh). All `*-service.ts` files take `state` as their first argument — they're functional, not class-based. The barrel re-exports thin wrappers that pre-bind `state`. There is no React in this folder; consumers use `useHAConnection` and friends.

## How requests work

1. Caller invokes a barrel function, e.g. `setAreaOrder(areaId, order)`.
2. The service awaits `request(state, { type, ... })`, which assigns the message id, sends, and returns the result.
3. `message-router.ts` matches HA's reply on `message.id` and settles the promise. Failures reject with `HARequestError` (`code` is HA's error code, or `not_connected` / `disconnected` / `timeout`).
4. The service updates the local cache and calls `notifyRegistryHandlers`.
5. HA also sends a `*_registry_updated` event, for our own writes and everyone else's. `registry-manager.ts` then reloads that registry, so the cache always converges on what HA has.

## Writing labels (CRITICAL)

HA replaces the **whole** label list on every update. Sending a cached list erases labels added elsewhere. Always use `updateLabels(state, target, change)`: it re-reads the list from HA, applies `change`, and runs updates to the same target one at a time. `change` may run twice (preview and real), so keep it pure.

HA has no compare-and-set, so an edit made elsewhere between our read and write can still be lost. Keep that window small: resolve label ids with `ensureLabel` *before* calling `updateLabels`.

## Connection lifecycle

- An unexpected close fails pending requests immediately and reconnects after `RECONNECT_DELAY`.
- A socket can die without a close event (phone asleep). `checkConnection()` pings and replaces it; it runs on app resume and when a command goes unanswered for `SLOW_REQUEST_DELAY`.
- `disconnect()` stays disconnected. `state.connectionId` makes late events from old sockets harmless.
- Rejected credentials stop the loop (`handleAuthRejected`) and surface an `auth` diagnostic. Never retry them automatically: HA can ban the IP.
- `configure()` with a different URL clears all cached data.

## Subscriptions

These are exported from `index.ts`:

- `onConnection(handler)` — connection up/down events
- `onMessage(handler)` — raw messages (debug)
- `onRegistryUpdate(handler)` — registry refreshed (areas/entities/floors changed)
- `onConnectionError(handler)` — connection error with diagnostic info

All return an unsubscribe function.

## HA-state contracts (CRITICAL)

User data lives **inside Home Assistant** as labels. **Never invent a new `stuga-*` label prefix without updating root CLAUDE.md → HA-State Contracts.**

| Label prefix | Owner | Constants |
|--------------|-------|-----------|
| `stuga-room-order-XX` | `area-service.ts` | `ROOM_ORDER_LABEL_PREFIX` (in `lib/constants.ts`) |
| `stuga-temp-sensor.<entity_id>` | `area-service.ts` | `TEMPERATURE_SENSOR_LABEL_PREFIX` |
| `stuga-favorite-A-XX` (scenes) | `favorites-service.ts` | — |
| `stuga-favorite-B-XX` (rooms) | `favorites-service.ts` | — |
| `stuga-favorite-C-XX` (entities) | `favorites-service.ts` | — |
| `stuga-hidden` (single label, applied to entities) | `entity-service.ts` | `STUGA_HIDDEN_LABEL` |
| `stuga-XXX` (per-domain entity order) | `entity-service.ts` | `DEVICE_ORDER_LABEL_PREFIX` |
| `stuga-cover-inverted` (single label, applied to cover entities) | `cover-service.ts` | `COVER_INVERTED_LABEL` |
| `stuga-cover-closed-prc-NN` (per-entity, NN = 0-100) | `cover-service.ts` | `COVER_CLOSED_PRC_PREFIX` |

## Adding a new command

1. Decide which service file owns the data (areas → `area-service.ts`, etc.). If it's a new domain, create `<thing>-service.ts`.
2. Write a function taking `state: HAWebSocketState` first.
3. `await request(state, { type, ... })`. For labels, use `updateLabels`.
4. Re-export from `index.ts` (pre-bind `state`).
5. If it changes registries, call `notifyRegistryHandlers(state, ...)` after the local cache update.

## Don'ts

- **Don't import from a sub-file** (e.g. `@/lib/ha-websocket/area-service`). Always go through the barrel.
- **Don't write to the socket directly.** Use `request()`.
- **Don't hold on to registry entries across an `await`.** A reload replaces them; look them up again by id.
- **Don't bulk-delete labels** in cleanup code without checking the owner table above. Years of user state lives in those labels.
- **Don't add React/hooks here.** This folder is framework-agnostic.
- **Don't store user data in app storage** when it could live in HA labels — labels follow the user across devices.

## Testing

`src/test/fake-home-assistant.ts` is an in-memory HA server that answers commands, replaces labels the way HA does, and emits registry events. Use `fake.editElsewhere(...)` to act as another client. See `__tests__/sync.test.ts`.
