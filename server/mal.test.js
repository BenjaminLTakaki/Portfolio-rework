import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { makeMal } from "./mal.js";

test("an expired token is refreshed once and the whole batch is saved with the new one", async () => {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, auth: init.headers?.Authorization, body: String(init.body ?? "") });
    if (url.endsWith("/oauth2/token")) return Response.json({ access_token: "new", refresh_token: "r2" });
    if (init.headers?.Authorization === "Bearer old") return new Response("", { status: 401 });
    if (url.includes("/anime/3/")) return new Response("", { status: 500 });
    return Response.json({});
  };
  const app = express().use("/api/anime", makeMal({ clientId: "id", clientSecret: "s", fetch }).api);
  const server = app.listen(0);
  try {
    const cookie = `mal=${encodeURIComponent(JSON.stringify({ a: "old", r: "r1" }))}`;
    const r = await globalThis.fetch(`http://localhost:${server.address().port}/api/anime/list`, {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ items: [{ id: 1, episodes: 12 }, { id: 2, episodes: 0 }, { id: 3, episodes: 1 }] }),
    });
    assert.deepEqual(await r.json(), { saved: [1, 2], failed: [3] });
    assert.equal(calls.filter((c) => c.url.endsWith("/oauth2/token")).length, 1);
    assert.match(calls.find((c) => c.url.includes("/anime/1/") && c.auth === "Bearer new").body, /status=completed&num_watched_episodes=12/);
    assert.equal(calls.find((c) => c.url.includes("/anime/2/")).body, "status=completed");      // unknown count: no episodes
    assert.match(r.headers.get("set-cookie"), /mal=.*new.*HttpOnly/);
  } finally {
    server.close();
  }
});
