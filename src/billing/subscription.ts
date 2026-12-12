import type { MetadataStore, Workspace } from "../metadata/types.js";
import { TIER_CONFIGS } from "./types.js";

/**
 * Phase 7: lazy subscription expiry enforcement.
 *
 * A workspace whose paid subscription period has lapsed
 * (`subscriptionExpiresAt` in the past) is downgraded to the free tier on
 * first read — mirroring the ritualdev-web Phase 3 webhook policy, but
 * applied lazily so a missed `subscription.expired` webhook cannot leave a
 * workspace on a paid quota forever. Writes already happened only through
 * verified webhooks; this never upgrades, it only demotes lapsed plans.
 *
 * Free-tier workspaces and workspaces with no expiry recorded are
 * untouched. Unparseable expiry values are treated as expired (fail
 * closed on the paid tier).
 */
export async function applySubscriptionExpiryIfNeeded(
  store: MetadataStore,
  ws: Workspace,
  now: Date = new Date(),
): Promise<Workspace> {
  if (!ws.tier || ws.tier === "free") return ws;
  const expiresAt = ws.subscriptionExpiresAt;
  if (!expiresAt) return ws;
  const expiryMs = Date.parse(expiresAt);
  const expired = Number.isNaN(expiryMs) || expiryMs <= now.getTime();
  if (!expired) return ws;

  const free = TIER_CONFIGS.free;
  const updated = await store.updateWorkspace(ws.id, {
    tier: "free",
    quotaBytes: free.quotaBytes,
    defaultTtlSeconds: free.defaultTtlSeconds,
    subscriptionStatus: "expired",
  });
  return updated ?? ws;
}
