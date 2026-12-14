import type { TtlAuditSnapshot } from "../domain/ttl-target.js";

export interface TtlAuditor {
  audit(): Promise<TtlAuditSnapshot>;
}
