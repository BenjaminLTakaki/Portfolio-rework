// AnimeList checklist (public/animewatchlist): MyAnimeList's API, from here because MAL sends no CORS headers and the
// client secret stays on the server. Sign-in is OAuth with PKCE (MAL only supports the `plain` method). The tokens live
// in an httpOnly cookie in the signed-in browser, so the server keeps no accounts.
import crypto from "node:crypto";
import express from "express";

const API = "https://api.myanimelist.net/v2";
const AUTH = "https://myanimelist.net/v1/oauth2";
const FIELDS = "id,title,alternative_titles,main_picture,media_type,num_episodes,start_season";
const COOKIE = "mal", COOKIE_PATH = "/api/anime";
const PKCE = "mal_pkce", PKCE_PATH = "/animewatchlist/auth";

const fail = (message, status = 502) => Object.assign(new Error(message), { status });
const cookies = (req) => Object.fromEntries((req.headers.cookie || "").split(";").map((c) => {
  const i = c.indexOf("=");
  return [c.slice(0, i).trim(), c.slice(i + 1).trim()];
}));
const parse = (s) => { try { return JSON.parse(decodeURIComponent(s)); } catch { return null; } };
const local = (req) => /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.get("host") || "");
const redirectUri = (req) => `${local(req) ? "http" : "https"}://${req.get("host")}${PKCE_PATH}/mal/callback`;
const isIds = (a, max) => Array.isArray(a) && a.length <= max && a.every((id) => Number.isInteger(id) && id > 0);

/** The fields the page draws, from a MAL anime node. */
export const slim = (n) => ({
  id: n.id,
  title: n.alternative_titles?.en || n.title,
  original: n.alternative_titles?.ja || n.title,
  image: n.main_picture?.large || n.main_picture?.medium || "",
  type: n.media_type || "",
  year: n.start_season?.year || null,
  episodes: n.num_episodes || 0,
});

export function makeMal({ clientId, clientSecret, fetch = globalThis.fetch }) {
  const keep = (req, res, t) => res.cookie(COOKIE, JSON.stringify(t), {
    httpOnly: true, sameSite: "lax", secure: !local(req), path: COOKIE_PATH, maxAge: 31 * 864e5,      // MAL's refresh token lasts a month
  });

  async function token(params) {
    const r = await fetch(`${AUTH}/token`, {
      method: "POST", body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret || "", ...params }),
      signal: AbortSignal.timeout(10e3),
    });
    if (!r.ok) throw fail(`MAL token ${r.status}`, 401);
    const t = await r.json();
    return { a: t.access_token, r: t.refresh_token };
  }

  const json = async (call) => {
    const r = await call;
    if (!r.ok) throw fail(`MyAnimeList answered ${r.status}`, r.status === 401 ? 401 : 502);
    return r.json();
  };
  const pub = (path) => fetch(API + path, { headers: { "X-MAL-CLIENT-ID": clientId }, signal: AbortSignal.timeout(15e3) });

  // A call as the signed-in user. An expired token is refreshed once and the call retried; the new token is kept on
  // req so the rest of a batch uses it too (MAL replaces the refresh token on every refresh).
  async function asUser(req, res, path, init = {}) {
    req.malToken ??= parse(cookies(req)[COOKIE]);
    if (!req.malToken?.a) throw fail("Not signed in", 401);
    const call = () => fetch(API + path, { ...init, headers: { Authorization: `Bearer ${req.malToken.a}` }, signal: AbortSignal.timeout(15e3) });
    let r = await call();
    if (r.status === 401 && req.malToken.r) {
      try {
        req.malToken = await token({ grant_type: "refresh_token", refresh_token: req.malToken.r });
      } catch {
        res.clearCookie(COOKIE, { path: COOKIE_PATH });
        throw fail("Sign in again", 401);
      }
      keep(req, res, req.malToken);
      r = await call();
    }
    return r;
  }

  const handle = (fn) => async (req, res) => {
    if (!clientId) return res.status(503).json({ error: "MAL_CLIENT_ID is not set." });
    try {
      await fn(req, res);
    } catch (err) {
      if (err.status !== 401) console.error("[mal]", err.message || err);
      res.status(err.status || 502).json({ error: err.status ? err.message : "MyAnimeList can't be reached right now." });
    }
  };

  const api = express.Router();

  // who you are, and the ids of everything on your list (any status)
  api.get("/me", handle(async (req, res) => {
    const me = await json(asUser(req, res, "/users/@me"));
    const ids = [];
    for (let path = "/users/@me/animelist?limit=1000&nsfw=true"; path; ) {
      const page = await json(asUser(req, res, path));
      ids.push(...page.data.map((d) => d.node.id));
      const next = page.paging?.next;
      path = next?.startsWith(API) ? next.slice(API.length) : null;
    }
    res.json({ name: me.name, ids });
  }));

  // one block of 500 from the popularity ranking; public data, so one cache for everyone
  // ponytail: in-memory, lost on restart; it refills in a request per block
  const blocks = new Map();
  api.get("/ranking", handle(async (req, res) => {
    const offset = Number(req.query.offset);
    if (!Number.isInteger(offset) || offset < 0 || offset % 500 || offset > 30000) throw fail("offset must be a multiple of 500", 400);
    let block = blocks.get(offset);
    if (!block || Date.now() - block.at > 12 * 36e5) {
      const page = await json(pub(`/anime/ranking?ranking_type=bypopularity&limit=500&offset=${offset}&fields=${FIELDS}`));
      blocks.set(offset, block = { at: Date.now(), items: page.data.map((d) => slim(d.node)) });
    }
    res.set("Cache-Control", "public, max-age=3600").json({ items: block.items });
  }));

  api.get("/search", handle(async (req, res) => {
    const q = String(req.query.q || "").trim().slice(0, 64);
    if (q.length < 3) return res.json({ items: [] });
    const page = await json(pub(`/anime?q=${encodeURIComponent(q)}&limit=24&fields=${FIELDS}`));
    res.json({ items: page.data.map((d) => slim(d.node)) });
  }));

  // mark as completed, with every episode watched when the count is known
  // ponytail: one PATCH at a time, so a page of 40 takes a few seconds; parallelise if that drags
  api.post("/list", express.json({ limit: "8kb" }), handle(async (req, res) => {
    const items = req.body?.items;
    if (!Array.isArray(items) || !isIds(items.map((i) => i?.id), 60) || !items.every((i) => Number.isInteger(i.episodes) && i.episodes >= 0 && i.episodes < 1e5)) {
      throw fail("items must be [{ id, episodes }]", 400);
    }
    const saved = [], failed = [];
    for (const { id, episodes } of items) {
      const body = new URLSearchParams({ status: "completed" });
      if (episodes > 0) body.set("num_watched_episodes", String(episodes));
      const r = await asUser(req, res, `/anime/${id}/my_list_status`, { method: "PATCH", body }).catch((err) => {
        if (err.status === 401) throw err;
        return null;
      });
      (r?.ok ? saved : failed).push(id);
    }
    res.json({ saved, failed });
  }));

  // Undo: take them off your list again
  api.delete("/list", express.json({ limit: "8kb" }), handle(async (req, res) => {
    const ids = req.body?.ids;
    if (!isIds(ids, 60)) throw fail("ids must be a list of anime ids", 400);
    const removed = [];
    for (const id of ids) {
      const r = await asUser(req, res, `/anime/${id}/my_list_status`, { method: "DELETE" }).catch((err) => {
        if (err.status === 401) throw err;
        return null;
      });
      if (r?.ok || r?.status === 404) removed.push(id);
    }
    res.json({ removed });
  }));

  api.post("/logout", (_req, res) => {
    res.clearCookie(COOKIE, { path: COOKIE_PATH });
    res.status(204).end();
  });

  function authorize(req, res) {
    if (!clientId) return res.status(503).send("MAL_CLIENT_ID is not set.");
    const verifier = crypto.randomBytes(48).toString("base64url");      // 64 characters, all allowed in a PKCE verifier
    const state = crypto.randomBytes(16).toString("hex");
    res.cookie(PKCE, JSON.stringify({ verifier, state }), { httpOnly: true, sameSite: "lax", secure: !local(req), path: PKCE_PATH, maxAge: 10 * 60e3 });
    res.redirect(`${AUTH}/authorize?${new URLSearchParams({
      response_type: "code", client_id: clientId, code_challenge: verifier, code_challenge_method: "plain", state, redirect_uri: redirectUri(req),
    })}`);
  }

  async function callback(req, res) {
    const pkce = parse(cookies(req)[PKCE]);
    res.clearCookie(PKCE, { path: PKCE_PATH });
    if (!pkce || !req.query.code || req.query.state !== pkce.state) return res.redirect("/animewatchlist/?signin=failed");
    try {
      keep(req, res, await token({ grant_type: "authorization_code", code: String(req.query.code), code_verifier: pkce.verifier, redirect_uri: redirectUri(req) }));
      res.redirect("/animewatchlist/");
    } catch (err) {
      console.error("[mal] sign-in:", err.message || err);
      res.redirect("/animewatchlist/?signin=failed");
    }
  }

  return { api, authorize, callback };
}
