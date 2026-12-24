import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { MemoryMetadataStore } from "../src/metadata/store.js";
import { GitHubOidcVerifier } from "../src/oidc/verifier.js";
import { createPolyCloudServer } from "../src/server.js";
import { MemoryStorage } from "../src/storage/memory.js";

test("Phase 3: Cross-Workspace Isolation, Repo Slug Collision & OIDC Fail-Closed Security", async (t) => {
  await t.test(
    "Blocks cross-workspace artifact listing/deletion and cross-workspace admin token minting",
    async () => {
      const config = loadConfig({
        storageBackend: "memory",
        authEnabled: true,
        defaultAdminToken: "master-root-secret-000",
        defaultWorkspace: "default",
      });
      const storage = new MemoryStorage();
      const store = new MemoryMetadataStore();
      const server = await createPolyCloudServer(config, { storage, store });
      const app = server.app;

      const wsA = await store.ensureWorkspace("team-alpha");
      const wsB = await store.ensureWorkspace("team-beta");
      const { rawToken: adminTokenA } = await store.createToken({
        workspaceId: wsA.id,
        name: "alpha-admin",
        role: "admin",
      });
      const { token: tokenObjB, rawToken: writeTokenB } = await store.createToken({
        workspaceId: wsB.id,
        name: "beta-writer",
        role: "write",
      });

      // Upload secret build artifact into workspace B
      const putB = await app.inject({
        method: "PUT",
        url: "/v8/artifacts/beta-secret-hash",
        headers: {
          authorization: `Bearer ${writeTokenB}`,
          "content-type": "application/octet-stream",
        },
        payload: Buffer.from("beta-only-build-artifact"),
      });
      assert.equal(putB.statusCode, 200);

      // 1. Alpha admin cannot list or delete Beta's cached files
      const listB = await app.inject({
        method: "GET",
        url: "/api/v1/workspaces/team-beta/artifacts",
        headers: { authorization: `Bearer ${adminTokenA}` },
      });
      assert.equal(listB.statusCode, 403);

      const purgeB = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces/team-beta/purge",
        headers: { authorization: `Bearer ${adminTokenA}` },
        payload: {},
      });
      assert.equal(purgeB.statusCode, 403);

      const pruneB = await app.inject({
        method: "POST",
        url: "/api/v1/workspaces/team-beta/prune",
        headers: { authorization: `Bearer ${adminTokenA}` },
      });
      assert.equal(pruneB.statusCode, 403);

      const teamParamSpoof = await app.inject({
        method: "GET",
        url: "/v8/artifacts/beta-secret-hash?team=team-beta",
        headers: { authorization: `Bearer ${adminTokenA}` },
      });
      assert.equal(teamParamSpoof.statusCode, 403);

      // 2. Alpha admin cannot mint, list, or revoke tokens for Beta
      const createForB = await app.inject({
        method: "POST",
        url: "/api/v1/tokens",
        headers: { authorization: `Bearer ${adminTokenA}` },
        payload: { workspaceSlug: "team-beta", name: "evil", role: "admin" },
      });
      assert.equal(createForB.statusCode, 403);

      const listTokensB = await app.inject({
        method: "GET",
        url: "/api/v1/tokens?workspaceSlug=team-beta",
        headers: { authorization: `Bearer ${adminTokenA}` },
      });
      assert.equal(listTokensB.statusCode, 403);

      const revokeB = await app.inject({
        method: "DELETE",
        url: `/api/v1/tokens/${tokenObjB.id}`,
        headers: { authorization: `Bearer ${adminTokenA}` },
      });
      assert.equal(revokeB.statusCode, 403);

      // 3. Listing workspaces as scoped admin exposes ONLY their own workspace
      const wsList = await app.inject({
        method: "GET",
        url: "/api/v1/workspaces",
        headers: { authorization: `Bearer ${adminTokenA}` },
      });
      assert.equal(wsList.statusCode, 200);
      const wsBody = JSON.parse(wsList.body) as { workspaces: Array<{ slug: string }> };
      assert.deepEqual(
        wsBody.workspaces.map((w) => w.slug),
        ["team-alpha"],
      );

      // Artifact in B remains untouched
      const checkB = await app.inject({
        method: "GET",
        url: "/v8/artifacts/beta-secret-hash",
        headers: { authorization: `Bearer ${writeTokenB}` },
      });
      assert.equal(checkB.statusCode, 200);
      assert.equal(checkB.body, "beta-only-build-artifact");

      await server.stop();
    },
  );

  await t.test(
    "Isolates colliding GitHub repository names (foo-bar/baz vs foo/bar-baz) into distinct workspaces",
    async () => {
      const verifier = new GitHubOidcVerifier();
      const kid = "collision-test-key";
      const { privateKeyPem, publicKeyPem } = verifier.generateTestKeypair(kid);
      const origVerify = verifier.verifyToken.bind(verifier);
      verifier.verifyToken = (jwt, policy) =>
        origVerify(jwt, { ...policy, customPublicKeys: { [kid]: publicKeyPem } });

      const config = loadConfig({
        storageBackend: "memory",
        authEnabled: true,
        githubOidcEnabled: true,
        githubOidcAllowedOwners: ["foo-bar", "foo"],
        githubOidcAudience: "poly-cloud-api",
      });
      const storage = new MemoryStorage();
      const store = new MemoryMetadataStore();
      const server = await createPolyCloudServer(config, {
        storage,
        store,
        oidcVerifier: verifier,
      });

      const jwtRepo1 = verifier.createTestJwt(
        { repository: "foo-bar/baz", repository_owner: "foo-bar", aud: "poly-cloud-api" },
        privateKeyPem,
        kid,
      );
      const jwtRepo2 = verifier.createTestJwt(
        { repository: "foo/bar-baz", repository_owner: "foo", aud: "poly-cloud-api" },
        privateKeyPem,
        kid,
      );

      const ex1 = await server.app.inject({
        method: "POST",
        url: "/api/v1/auth/github-oidc",
        payload: { token: jwtRepo1 },
      });
      const ex2 = await server.app.inject({
        method: "POST",
        url: "/api/v1/auth/github-oidc",
        payload: { token: jwtRepo2 },
      });
      assert.equal(ex1.statusCode, 200);
      assert.equal(ex2.statusCode, 200);
      const body1 = JSON.parse(ex1.body) as {
        token: string;
        workspaceId: string;
        workspaceSlug: string;
      };
      const body2 = JSON.parse(ex2.body) as {
        token: string;
        workspaceId: string;
        workspaceSlug: string;
      };

      assert.notEqual(body1.workspaceId, body2.workspaceId);
      assert.notEqual(body1.workspaceSlug, body2.workspaceSlug);

      // Upload under same cache hash from both repos and verify zero cross-overwrite
      await server.app.inject({
        method: "PUT",
        url: "/v8/artifacts/shared-build-key",
        headers: {
          authorization: `Bearer ${body1.token}`,
          "content-type": "application/octet-stream",
        },
        payload: Buffer.from("repo1-payload"),
      });
      await server.app.inject({
        method: "PUT",
        url: "/v8/artifacts/shared-build-key",
        headers: {
          authorization: `Bearer ${body2.token}`,
          "content-type": "application/octet-stream",
        },
        payload: Buffer.from("repo2-payload"),
      });

      const read1 = await server.app.inject({
        method: "GET",
        url: "/v8/artifacts/shared-build-key",
        headers: { authorization: `Bearer ${body1.token}` },
      });
      assert.equal(read1.body, "repo1-payload");

      await server.stop();
    },
  );

  await t.test(
    "Fails closed with default OIDC config and when owner/repo allowlists are omitted",
    async () => {
      const defaults = loadConfig({ storageBackend: "memory" });
      assert.equal(defaults.githubOidcEnabled, false);
      assert.equal(defaults.githubOidcAllowPrWrite, false);
      assert.equal(defaults.githubOidcAudience, "poly-cloud-api");

      const verifier = new GitHubOidcVerifier();
      const kid = "oidc-closed-key";
      const { privateKeyPem, publicKeyPem } = verifier.generateTestKeypair(kid);
      const origVerify = verifier.verifyToken.bind(verifier);
      verifier.verifyToken = (jwt, policy) =>
        origVerify(jwt, { ...policy, customPublicKeys: { [kid]: publicKeyPem } });

      const unconfiguredServer = await createPolyCloudServer(
        loadConfig({
          storageBackend: "memory",
          authEnabled: true,
          githubOidcEnabled: true, // enabled explicitly without any allowedOwners/Repos
        }),
        { storage: new MemoryStorage(), store: new MemoryMetadataStore(), oidcVerifier: verifier },
      );

      const arbitraryJwt = verifier.createTestJwt(
        { repository: "random-stranger/evil", repository_owner: "random-stranger" },
        privateKeyPem,
        kid,
      );

      const oidcRes = await unconfiguredServer.app.inject({
        method: "POST",
        url: "/api/v1/auth/github-oidc",
        payload: { token: arbitraryJwt },
      });
      assert.equal(oidcRes.statusCode, 403);

      const directBearerRes = await unconfiguredServer.app.inject({
        method: "PUT",
        url: "/v8/artifacts/unauth-oidc-hash",
        headers: {
          authorization: `Bearer ${arbitraryJwt}`,
          "content-type": "application/octet-stream",
        },
        payload: Buffer.from("should-not-write"),
      });
      assert.equal(directBearerRes.statusCode, 403);

      await unconfiguredServer.stop();
    },
  );
});
