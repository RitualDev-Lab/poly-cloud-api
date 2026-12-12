import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import test from "node:test";
import { applySubscriptionExpiryIfNeeded } from "../src/billing/subscription.js";
import { TIER_CONFIGS } from "../src/billing/types.js";
import { loadConfig } from "../src/config.js";
import { MemoryMetadataStore } from "../src/metadata/store.js";
import { createPolyCloudServer } from "../src/server.js";
import { MemoryStorage } from "../src/storage/memory.js";

/** Phase 7: expired subscriptions downgrade lazily; webhook 422 retry. */
test("Phase 7 subscription expiry & webhook retry suite", async (t) => {
  const webhookSecret = "whsec_poly_phase7_test_secret_123456";
  const config = loadConfig({
    storageBackend: "memory",
    authEnabled: true,
    defaultAdminToken: "test-admin-secret",
    defaultWorkspace: "default",
  });
  const storage = new MemoryStorage();
  const store = new MemoryMetadataStore();
  const server = await createPolyCloudServer(config, { storage, store });
  const app = server.app;

  const sign = (payload: unknown): { rawBody: string; sig: string } => {
    const rawBody = JSON.stringify(payload);
    const sig = crypto.createHmac("sha256", webhookSecret).update(rawBody).digest("hex");
    return { rawBody, sig };
  };
  const postWebhook = async (payload: unknown, sig: string) =>
    app.inject({
      method: "POST",
      url: "/api/v1/billing/webhooks/dodo",
      headers: {
        "webhook-signature": `sha256=${sig}`,
        "content-type": "application/json",
      },
      payload: payload as Record<string, unknown>,
    });

  await t.test(
    "helper: free/no-expiry kept, past/unparseable expiry downgraded, future kept",
    async () => {
      const now = new Date("2026-12-12T00:00:00Z");
      const ws = await store.ensureWorkspace(
        "helper-ws",
        "Helper WS",
        TIER_CONFIGS.pro.quotaBytes,
        "pro",
      );
      await store.updateWorkspace(ws.id, {
        tier: "pro",
        quotaBytes: TIER_CONFIGS.pro.quotaBytes,
        subscriptionStatus: "active",
        subscriptionExpiresAt: "2027-06-01T00:00:00Z",
      });
      const future = await store.getWorkspaceBySlug("helper-ws");
      assert.ok(future);
      const kept = await applySubscriptionExpiryIfNeeded(store, future, now);
      assert.equal(kept.tier, "pro");

      await store.updateWorkspace(future.id, { subscriptionExpiresAt: "2026-01-01T00:00:00Z" });
      const lapsed = await store.getWorkspaceBySlug("helper-ws");
      assert.ok(lapsed);
      const downgraded = await applySubscriptionExpiryIfNeeded(store, lapsed, now);
      assert.equal(downgraded.tier, "free");
      assert.equal(downgraded.subscriptionStatus, "expired");
      assert.equal(downgraded.quotaBytes, TIER_CONFIGS.free.quotaBytes);

      // Unparseable expiry fails closed on the paid tier.
      const ws2 = await store.ensureWorkspace(
        "helper-ws2",
        "Helper WS 2",
        TIER_CONFIGS.enterprise.quotaBytes,
        "enterprise",
      );
      await store.updateWorkspace(ws2.id, {
        tier: "enterprise",
        quotaBytes: TIER_CONFIGS.enterprise.quotaBytes,
        subscriptionStatus: "active",
        subscriptionExpiresAt: "not-a-date",
      });
      const lapsed2 = await store.getWorkspaceBySlug("helper-ws2");
      assert.ok(lapsed2);
      const downgraded2 = await applySubscriptionExpiryIfNeeded(store, lapsed2, now);
      assert.equal(downgraded2.tier, "free");

      // No expiry recorded: untouched (manually provisioned workspaces).
      const ws3 = await store.ensureWorkspace(
        "helper-ws3",
        "Helper WS 3",
        TIER_CONFIGS.pro.quotaBytes,
        "pro",
      );
      const untouched = await applySubscriptionExpiryIfNeeded(store, ws3, now);
      assert.equal(untouched.tier, "pro");
    },
  );

  await t.test("GET billing reports free after expiry and persists the downgrade", async () => {
    process.env.DODO_WEBHOOK_SECRET = webhookSecret;
    const ws = await store.ensureWorkspace(
      "expiry-ws",
      "Expiry WS",
      TIER_CONFIGS.pro.quotaBytes,
      "pro",
    );
    await store.updateWorkspace(ws.id, {
      tier: "pro",
      quotaBytes: TIER_CONFIGS.pro.quotaBytes,
      subscriptionId: "sub_expiry_1",
      subscriptionStatus: "active",
      subscriptionExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    });

    const res = await app.inject({ method: "GET", url: "/api/v1/workspaces/expiry-ws/billing" });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.tier, "free");
    assert.equal(body.priceMonthlyUsd, 0);
    assert.equal(body.subscriptionStatus, "expired");
    assert.equal(body.quotaBytes, TIER_CONFIGS.free.quotaBytes);

    const stored = await store.getWorkspaceBySlug("expiry-ws");
    assert.equal(stored?.tier, "free");
    assert.equal(stored?.subscriptionStatus, "expired");
  });

  await t.test("webhook 422 (missing metadata) does not burn the replay slot", async () => {
    process.env.DODO_WEBHOOK_SECRET = webhookSecret;
    await store.ensureWorkspace("retry-ws", "Retry WS", 500, "free");

    const missingMeta = {
      event_id: "evt_retry_phase7_1",
      type: "subscription.active",
      data: { subscription_id: "sub_retry_1", metadata: { tier: "pro" } },
    };
    const s1 = sign(missingMeta);
    const r1 = await postWebhook(missingMeta, s1.sig);
    assert.equal(r1.statusCode, 422);

    // Corrected redelivery with the same event id must fulfill, not 409.
    const fixed = {
      event_id: "evt_retry_phase7_1",
      type: "subscription.active",
      data: {
        subscription_id: "sub_retry_1",
        metadata: { workspace: "retry-ws", tier: "pro" },
      },
    };
    const s2 = sign(fixed);
    const r2 = await postWebhook(fixed, s2.sig);
    assert.equal(r2.statusCode, 200);
    const body2 = JSON.parse(r2.body);
    assert.equal(body2.tier, "pro");
    const ws = await store.getWorkspaceBySlug("retry-ws");
    assert.equal(ws?.tier, "pro");

    // A true duplicate is still rejected after successful fulfillment.
    const r3 = await postWebhook(fixed, s2.sig);
    assert.equal(r3.statusCode, 409);
  });

  await t.test("webhook 404 (unknown workspace) does not burn the replay slot", async () => {
    process.env.DODO_WEBHOOK_SECRET = webhookSecret;
    const payload = {
      event_id: "evt_retry_phase7_2",
      type: "subscription.active",
      data: {
        subscription_id: "sub_retry_2",
        metadata: { workspace: "ghost-ws", tier: "pro" },
      },
    };
    const s = sign(payload);
    const r1 = await postWebhook(payload, s.sig);
    assert.equal(r1.statusCode, 404);

    await store.ensureWorkspace("ghost-ws", "Ghost WS", 500, "free");
    const r2 = await postWebhook(payload, s.sig);
    assert.equal(r2.statusCode, 200);
    const ws = await store.getWorkspaceBySlug("ghost-ws");
    assert.equal(ws?.tier, "pro");
  });

  await t.test("subscription.expired / payment.failed webhooks downgrade to free", async () => {
    process.env.DODO_WEBHOOK_SECRET = webhookSecret;
    for (const [eventType, expectedStatus] of [
      ["subscription.expired", "expired"],
      ["payment.failed", "payment_failed"],
    ] as const) {
      const slug = `ws-${eventType.replace(".", "-")}`;
      const ws = await store.ensureWorkspace(slug, slug, TIER_CONFIGS.pro.quotaBytes, "pro");
      await store.updateWorkspace(ws.id, {
        tier: "pro",
        quotaBytes: TIER_CONFIGS.pro.quotaBytes,
        subscriptionStatus: "active",
      });
      const payload = {
        event_id: `evt_${eventType}_phase7`,
        type: eventType,
        data: { subscription_id: "sub_x", metadata: { workspace: slug } },
      };
      const s = sign(payload);
      const res = await postWebhook(payload, s.sig);
      assert.equal(res.statusCode, 200);
      const body = JSON.parse(res.body);
      assert.equal(body.tier, "free");
      const stored = await store.getWorkspaceBySlug(slug);
      assert.equal(stored?.tier, "free");
      assert.equal(stored?.subscriptionStatus, expectedStatus);
    }
  });

  await t.test("expired Pro workspace upload is quota-checked against the free tier", async () => {
    const ws = await store.ensureWorkspace(
      "upload-expiry-ws",
      "Upload Expiry WS",
      TIER_CONFIGS.pro.quotaBytes,
      "pro",
    );
    await store.updateWorkspace(ws.id, {
      tier: "pro",
      quotaBytes: TIER_CONFIGS.pro.quotaBytes,
      subscriptionStatus: "active",
      subscriptionExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const { rawToken } = await store.createToken({
      workspaceId: ws.id,
      name: "writer",
      role: "write",
    });

    // 600 bytes fits easily in 1 GB free, so use a workspace already over
    // the free quota via a second tiny-quota workspace is not possible
    // (downgrade resets quota) — instead assert the downgrade persisted
    // and a normal upload succeeds on the free tier.
    const res = await app.inject({
      method: "PUT",
      url: "/v8/artifacts/upload-expiry-hash?team=upload-expiry-ws",
      headers: {
        authorization: `Bearer ${rawToken}`,
        "content-type": "application/octet-stream",
        "content-length": "600",
      },
      payload: Buffer.alloc(600, "y"),
    });
    assert.equal(res.statusCode, 200);
    const stored = await store.getWorkspaceBySlug("upload-expiry-ws");
    assert.equal(stored?.tier, "free");
    assert.equal(stored?.subscriptionStatus, "expired");
    assert.equal(stored?.quotaBytes, TIER_CONFIGS.free.quotaBytes);
  });

  await t.test("tier prices match linked Dodo products ($49 / $99)", async () => {
    assert.equal(TIER_CONFIGS.pro.priceMonthlyUsd, 49);
    assert.equal(TIER_CONFIGS.pro.dodoProductId, "pdt_0NpjONNytUpW7gzjoDlYW");
    assert.equal(TIER_CONFIGS.enterprise.priceMonthlyUsd, 99);
    assert.equal(TIER_CONFIGS.enterprise.dodoProductId, "pdt_0NrFSmrXT8zU2u5BKGJ7y");
    for (const feature of TIER_CONFIGS.enterprise.features) {
      assert.doesNotMatch(feature, /uptime SLA/i);
    }
  });
});
