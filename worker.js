// Letter Rush: serves the page and runs the rooms of the 4 words game. The main game is in quiz.js.
import { DurableObject } from "cloudflare:workers";
import page from "./index.html";
import adminPage from "./admin.html";
import nextFrames from "./frames.html";
import nextAdmin from "./nextadmin.html";
import nextPage from "./next.html"; // a preview of the new look, removed when it is done
import qrCode from "./qr.txt"; // draws QR codes: github.com/kazuhikoarase/qrcode-generator, MIT licence
export { Stats } from "./stats.js";
export { Quiz } from "./quiz.js";
import { isReal } from "./words.js";
import { CATS, cleanName, scoreRound, sha } from "./stats.js";

const DAY = 24 * 60 * 60 * 1000;
const json = (data, status = 200) => Response.json({ now: Date.now(), ...data }, { status, headers: { "cache-control": "no-store" } });

// A player's id comes from their secret key, so nobody can write as someone else.
async function idOf(key) {
  if (!/^[0-9a-f]{32}$/.test(key || "")) return null;
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  return "p" + [...h.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const stats = (env) => env.STATS.get(env.STATS.idFromName("main"));
const html = (body, extra) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff", ...extra } });

// A small JSON body, or null
async function small(req) {
  const text = await req.text();
  if (text.length > 4000) return null;
  try { const b = JSON.parse(text); return b && typeof b === "object" ? b : null; } catch { return null; }
}

// "Chrome on Android" and so on, so the admin can tell the devices apart
function deviceName(ua = "") {
  const os = /iPad/.test(ua) ? "iPad" : /iPhone/.test(ua) ? "iPhone" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "Mac" : /CrOS/.test(ua) ? "Chromebook" : /Linux/.test(ua) ? "Linux" : "a device";
  const app = /Edg/.test(ua) ? "Edge" : /SamsungBrowser/.test(ua) ? "Samsung Internet" : /OPR/.test(ua) ? "Opera" : /Firefox|FxiOS/.test(ua) ? "Firefox" : /Chrome|CriOS/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "Browser";
  return `${app} on ${os}`;
}

// The admin page has no code. It opens only on the admin's own devices:
// the first one that says yes, and the ones added from there.
async function admin(req, env, url) {
  const db = stats(env), path = url.pathname.slice("/api/admin/".length), post = req.method === "POST";
  const keep = (data, token) => { const r = json(data); r.headers.set("set-cookie", `lr_admin=${token}; Path=/api/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=34560000`); return r; };
  // Another site can't set this header, so it can't act as the admin.
  if (post && req.headers.get("x-admin") !== "1") return json({ error: "header" }, 403);
  const token = (req.headers.get("cookie") || "").match(/(?:^|;\s*)lr_admin=([0-9a-f]{64})/)?.[1];
  const me = token ? await db.device(token) : null, label = deviceName(req.headers.get("user-agent") || "");
  const code = String(env.ADMIN_CODE || "").trim(), codeOn = code.length >= 8;

  if (path === "state" && !post) return json({ admin: !!me, claimed: await db.hasAdmin(), code: codeOn });
  if (path === "claim" && post) {
    if (me) return keep({ ok: true }, token);
    const r = await db.claim(label);
    return r.token ? keep({ ok: true, first: true }, r.token) : json({ error: "other device" }, 409);
  }
  if (path === "join" && post) {
    const key = String((await small(req))?.key || "");
    if (me) return keep({ ok: true }, token);
    const r = /^[0-9a-f]{32}$/.test(key) ? await db.join(key, label) : {};
    return r.token ? keep({ ok: true }, r.token) : json({ error: "old link" }, 410);
  }
  if (path === "recover" && post && codeOn) {
    const ip = await sha("ip:" + (req.headers.get("cf-connecting-ip") || "local"));
    const right = (await sha("code:" + String((await small(req))?.code || "").trim())) === (await sha("code:" + code));
    const r = await db.recover(ip, right, label);
    if (r.wait) return json({ error: "wait", minutes: r.wait }, 429);
    return r.token ? keep({ ok: true }, r.token) : json({ error: "wrong" }, 401);
  }
  if (!me) return json({ error: "login" }, 401);

  if (req.method === "GET") {
    if (path === "history") return json(await db.history(Number(url.searchParams.get("before")) || 0));
    if (path === "data") return json(await db.data());
    if (path === "devices") return json({ devices: await db.devices(me) });
    if (path === "game") return json(await db.game(url.searchParams.get("id") || ""));
    if (path === "csv") return new Response(await db.csv(), { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="letter-rush-data.csv"', "cache-control": "no-store" } });
  }
  if (req.method === "POST") {
    if (path === "invite") return json(await db.invite());
    if (path === "drop") return json(await db.dropDevice(String((await small(req))?.id || ""), me));
    if (path === "delete") { const b = await small(req); return json(await db.remove(b?.kind, String(b?.id || ""))); }
  }
  return json({ error: "not found" }, 404);
}

// Which of the 4 words are on the lists of real words
const knownWords = (answers) => Object.fromEntries(CATS.map((c) => [c, isReal(c, answers[c])]));

async function newQuiz(req, env) {
  const id = await idOf(req.headers.get("x-key")), b = await small(req);
  if (!id || !b) return json({ error: "bad" }, 400);
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no I, O, 0 or 1
  for (let i = 0; i < 6; i++) {
    const code = [...crypto.getRandomValues(new Uint8Array(4))].map((n) => abc[n % abc.length]).join("");
    const r = await env.QUIZ.get(env.QUIZ.idFromName(code)).create(code, id, b);
    if (r.ok) return json({ code });
  }
  return json({ error: "busy" }, 503);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/admin/")) return admin(req, env, url);
    if (/^\/admin\/?$/.test(url.pathname)) return html(adminPage, { "x-frame-options": "DENY", "referrer-policy": "no-referrer" });
    if (url.pathname === "/next-frames") return html(nextFrames, { "x-robots-tag": "noindex" });
    if (url.pathname === "/next-admin") return html(nextAdmin, { "x-robots-tag": "noindex" });
    if (url.pathname === "/next") return html(nextPage, { "x-robots-tag": "noindex" });
    if (url.pathname === "/qr.js") return new Response(qrCode, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=86400" } });
    if (url.pathname === "/api/solo" && req.method === "POST") {
      const id = await idOf(req.headers.get("x-key")), b = await small(req);
      if (!id || !b || !/^[A-Z]$/.test(b.letter)) return json({ error: "bad" }, 400);
      const answers = {};
      for (const c of CATS) answers[c] = String(b.answers?.[c] || "").slice(0, 40);
      const known = knownWords(answers);
      await stats(env).solo(id, cleanName(b.name), b.letter, answers, Math.max(1, Math.min(999, Number(b.round) | 0)), String(b.game || "").replace(/[^0-9a-z]/gi, "").slice(0, 16), known);
      return json({ ok: true, known });
    }
    if (url.pathname === "/api/hello") {
      const id = await idOf(req.headers.get("x-key"));
      return id ? json({ id }) : json({ error: "key" }, 400);
    }
    if (url.pathname === "/api/quiz/new" && req.method === "POST") return newQuiz(req, env);
    const quiz = url.pathname.match(/^\/api\/quiz\/([A-Z0-9]{4})(\/[a-z]+)?$/);
    if (quiz) {
      // The room only trusts the id that is worked out here
      const go = new Request(req), id = await idOf(req.headers.get("x-key"));
      go.headers.delete("x-id"); if (id) go.headers.set("x-id", id);
      return env.QUIZ.get(env.QUIZ.idFromName(quiz[1])).fetch(go);
    }
    const m = url.pathname.match(/^\/api\/room\/([A-Z0-9]{4})(\/live)?$/);
    if (m) return env.ROOM.get(env.ROOM.idFromName(m[1])).fetch(req);
    if (url.pathname.startsWith("/api/")) return json({ error: "not found" }, 404);
    return html(page);
  },
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => { this.room = (await ctx.storage.get("room")) || null; });
  }

  async fetch(req) {
    if (new URL(req.url).pathname.endsWith("/live")) {
      if (req.headers.get("upgrade") !== "websocket") return json({ error: "websocket" }, 426);
      const { 0: client, 1: server } = new WebSocketPair();
      this.ctx.acceptWebSocket(server);
      server.send(this.message());
      return new Response(null, { status: 101, webSocket: client });
    }
    const id = await idOf(req.headers.get("x-key"));
    if (!id) return json({ error: "key" }, 400);

    if (req.method === "GET") return this.room ? json({ room: this.room }) : json({ error: "no room" }, 404);

    const text = await req.text();
    if (text.length > 60000) return json({ error: "too big" }, 413);
    let body;
    try { body = JSON.parse(text); } catch { return json({ error: "json" }, 400); }
    if (!body || typeof body !== "object") return json({ error: "json" }, 400);

    if (req.method === "POST") {
      if (this.room) return json({ error: "taken" }, 409);
      this.room = {
        code: String(body.code).slice(0, 4), hostId: id, status: "lobby", round: 1,
        letter: /^[A-Z]$/.test(body.letter) ? body.letter : "A", usedLetters: [], durationSec: 60, hostName: cleanName(body.hostName),
        roundEndsAt: null, stoppedBy: null, players: {}, submissions: {}, overrides: {}, createdAt: Date.now(),
      };
      await this.save();
      return json({});
    }
    if (req.method === "PATCH") {
      if (!this.room) return json({ error: "no room" }, 404);
      // The round is over for good when the teacher goes on, so it is saved just before that.
      const before = this.room.status === "results" && id === this.room.hostId && (body.status === "playing" || body.status === "finished") ? structuredClone(this.room) : null;
      const bad = id === this.room.hostId ? this.hostPatch(body) : this.playerPatch(id, body);
      if (bad) return json({ error: bad }, 403);
      if (before) this.ctx.waitUntil(this.record({ ...before, finished: this.room.status === "finished" }));
      this.room.kept = this.room.status !== "results";
      await this.save();
      return json({});
    }
    return json({ error: "method" }, 405);
  }

  hostPatch(body) {
    const r = this.room;
    const word = /^(p[0-9a-f]{16})_(name|place|plant|animal)$/;
    // Two phones can end the same round. The first one counts.
    if (body.status === "results" && r.status !== "playing") return null;
    for (const [path, v] of Object.entries(body)) {
      const [a, b, c] = path.split(".");
      if (a === "players" && c === "totalScore" && Object.hasOwn(r.players, b)) r.players[b].totalScore = Number(v) || 0;
      else if (a === "overrides" && b && word.test(b)) r.overrides[b] = !!v;
      else if (path === "overrides" || path === "submissions") r[path] = {};
      else if (path === "status" && ["lobby", "playing", "results", "finished"].includes(v)) r.status = v;
      else if (path === "letter" && /^[A-Z]$/.test(v)) r.letter = v;
      else if (path === "usedLetters" && Array.isArray(v)) r.usedLetters = v.filter((l) => /^[A-Z]$/.test(l)).slice(0, 26);
      else if (path === "round" || path === "durationSec" || path === "roundEndsAt") r[path] = Number(v) || 0;
      else if (path === "stoppedBy") r.stoppedBy = v ? String(v).slice(0, 80) : null;
      else return "path";
    }
    return null;
  }

  playerPatch(id, body) {
    const r = this.room, me = body[`players.${id}`], sub = body[`submissions.${id}`];
    if (me) {
      if (!r.players[id] && Object.keys(r.players).length >= 60) return "full";
      r.players[id] = { name: String(me.name || "Player").trim().slice(0, 16) || "Player", totalScore: r.players[id]?.totalScore || 0, joinedAt: r.players[id]?.joinedAt || Date.now() };
    }
    if (sub && r.players[id] && (r.status === "playing" || r.status === "results") && !r.submissions[id]) {
      const answers = {};
      for (const c of ["name", "place", "plant", "animal"]) answers[c] = String(sub.answers?.[c] || "").slice(0, 40);
      r.submissions[id] = { answers, known: knownWords(answers), submittedAt: Date.now() };
      if (body.status === "results" && r.status === "playing") {
        r.status = "results";
        r.stoppedBy = `✋ ${r.players[id].name} stopped the round!`;
      }
    }
    return null;
  }

  message() { return JSON.stringify({ now: Date.now(), room: this.room }); }

  async save() {
    await this.ctx.storage.put("room", this.room);
    // The server ends the round by itself, also when the teacher's screen is asleep.
    // Results are saved after 15 quiet seconds, in case nobody presses Next.
    const r = this.room;
    await this.ctx.storage.setAlarm(r.status === "playing" ? r.roundEndsAt + 1000 : r.status === "results" && !r.kept ? Date.now() + 15000 : Date.now() + DAY);
    this.send();
  }

  send() {
    const msg = this.message();
    for (const ws of this.ctx.getWebSockets()) { try { ws.send(msg); } catch {} }
  }

  async record(room) {
    const rows = scoreRound(room);
    if (!rows.length) return true;
    const game = { id: `${room.code}-${room.createdAt}`, code: room.code, host: room.hostName || "Teacher", startedAt: room.createdAt, finished: !!room.finished };
    for (let i = 0; i < 4; i++) {
      try { await stats(this.env).saveRound(game, { round: room.round, letter: room.letter, stoppedBy: room.stoppedBy || "" }, rows); return true; }
      catch { await new Promise((ok) => setTimeout(ok, 500 * (i + 1))); }
    }
    return false;
  }

  async alarm() {
    if (this.room?.status === "results" && !this.room.kept) {
      const done = await this.record(this.room);
      if (this.room.status !== "results") return; // the teacher went on meanwhile
      this.room.kept = done;
      await this.ctx.storage.put("room", this.room);
      return this.ctx.storage.setAlarm(Date.now() + (done ? DAY : 60000));
    }
    if (this.room?.status === "playing") {
      if (Date.now() < this.room.roundEndsAt) return this.ctx.storage.setAlarm(this.room.roundEndsAt + 1000);
      this.room.status = "results";
      this.room.stoppedBy = "Time's up!";
      this.room.kept = false;
      return this.save();
    }
    this.room = null; // a day with no play: the room is deleted
    await this.ctx.storage.deleteAll();
    this.send();
  }

  webSocketClose(ws) { try { ws.close(); } catch {} }
  webSocketError() {}
}
