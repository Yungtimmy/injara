/**
 * Subpath imports of @injectivelabs/sdk-ts. The package root pulls the
 * indexer websocket stack, abacus, and every message type into the process.
 * The chain and indexer barrels are themselves large: importing either one
 * commits tens of MB of heap. Balance and height polls stay on the LCD.
 * Broadcasts and tx lookups load a barrel the first time they run.
 */

export function loadChainSdk() {
  return import("@injectivelabs/sdk-ts/client/chain");
}

export function loadIndexerSdk() {
  return import("@injectivelabs/sdk-ts/client/indexer");
}

export function loadAccountsSdk() {
  return import("@injectivelabs/sdk-ts/core/accounts");
}

export function loadTxSdk() {
  return import("@injectivelabs/sdk-ts/core/tx");
}

export function loadModulesSdk() {
  return import("@injectivelabs/sdk-ts/core/modules");
}
