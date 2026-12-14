import type { RpcPool } from "../../shared/stellar/rpc-pool.js";
import { loadTtlReviewedInventorySeed } from "../config/inventory-seed.js";
import type { TtlAppConfig } from "../config/types.js";
import { StellarTtlPersistentEventSource } from "../stellar/persistent-event-source.js";
import { StellarPersistentInventoryReader } from "../stellar/persistent-inventory-reader.js";
import type { TtlSqliteStore } from "../storage/sqlite-store.js";
import { TtlInventoryEventReplay } from "./inventory-event-replay.js";
import { TtlPersistentInventoryService } from "./persistent-inventory-service.js";

export function createTtlPersistentInventoryRuntime(
  config: TtlAppConfig,
  rpcPool: RpcPool,
  store: TtlSqliteStore,
): TtlPersistentInventoryService {
  const { inventorySeedFile, inventorySeedSha256 } = config.runtime;
  if (inventorySeedFile && inventorySeedSha256) {
    store.initializeInventorySeed(
      loadTtlReviewedInventorySeed(inventorySeedFile, inventorySeedSha256, config.deployment),
    );
  } else if (store.getInventorySeed()) {
    throw new Error(
      "TTL database contains an inventory seed but its configured file and digest are missing",
    );
  }
  const events = new StellarTtlPersistentEventSource(rpcPool, config.runtime.eventPageSize);
  const replay = new TtlInventoryEventReplay(events, store, config.runtime.eventReplayMaxPages);
  const reader = new StellarPersistentInventoryReader(
    rpcPool,
    config.runtime.rpcBatchSize,
    config.runtime.maxPersistentTroveIds,
  );
  return new TtlPersistentInventoryService(
    config.deployment,
    store,
    replay,
    reader,
    config.runtime.maxInventoryProofAgeLedgers,
  );
}
