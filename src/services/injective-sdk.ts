/**
 * Subpath imports of @injectivelabs/sdk-ts. The package root pulls the
 * indexer websocket stack, abacus, and every message type into the process.
 * Balance reads only need the chain and indexer clients; broadcasts load
 * the tx modules the first time a send actually happens.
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
