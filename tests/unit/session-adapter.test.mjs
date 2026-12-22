import assert from "node:assert/strict";
import { test } from "node:test";
import { Session } from "@shopify/shopify-api";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";

// Exercise the installed SDK and adapter, replacing only the database with memory.
test("offline session insert and update retain expiry and refresh fields", async () => {
  const rows = new Map();
  const storage = new PrismaSessionStorage({
    session: {
      count: () => rows.size,
      upsert({ where, create, update }) {
        rows.set(where.id, structuredClone(rows.has(where.id) ? update : create));
      },
      findUnique: ({ where }) => rows.get(where.id),
    },
  });
  const session = new Session({
    id: "offline_example.invalid", shop: "example.invalid", state: "", isOnline: false,
  });
  for (const day of [1, 2]) {
    session.accessToken = `fixture-access-${day}`;
    session.refreshToken = `fixture-refresh-${day}`;
    session.expires = new Date(Date.UTC(2027, 0, day));
    session.refreshTokenExpires = new Date(Date.UTC(2027, 1, day));
    assert.equal(await storage.storeSession(session), true);
    const restored = await storage.loadSession(session.id);
    assert.equal(restored.isOnline, false);
    assert.equal(restored.shop, session.shop);
    assert.equal(restored.accessToken, session.accessToken);
    assert.equal(restored.refreshToken, session.refreshToken);
    assert.deepEqual(restored.expires, session.expires);
    assert.deepEqual(restored.refreshTokenExpires, session.refreshTokenExpires);
  }
  assert.equal(rows.size, 1);
});
