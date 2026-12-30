// Letter Rush: serves the page and keeps every room in sync.
import { DurableObject } from "cloudflare:workers";
import page from "./index.html";

const DAY = 24 * 60 * 60 * 1000;
const json = (data, status = 200) => Response.json({ now: Date.now(), ...data }, { status, headers: { "cache-control": "no-store" } });

// A player's id comes from their secret key, so nobody can write as someone else.
async function idOf(key) {
  if (!/^[0-9a-f]{32}$/.test(key || "")) return null;
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  return "p" + [...h.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/api/hello") {
      const id = await idOf(req.headers.get("x-key"));
      return id ? json({ id }) : json({ error: "key" }, 400);
    }
    const m = url.pathname.match(/^\/api\/room\/([A-Z0-9]{4})(\/live)?$/);
    if (m) return env.ROOM.get(env.ROOM.idFromName(m[1])).fetch(req);
    if (url.pathname.startsWith("/api/")) return json({ error: "not found" }, 404);
    return new Response(page, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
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
        letter: /^[A-Z]$/.test(body.letter) ? body.letter : "A", usedLetters: [], durationSec: 60,
        roundEndsAt: null, stoppedBy: null, players: {}, submissions: {}, overrides: {}, createdAt: Date.now(),
      };
      await this.save();
      return json({});
    }
    if (req.method === "PATCH") {
      if (!this.room) return json({ error: "no room" }, 404);
      const bad = id === this.room.hostId ? this.hostPatch(body) : this.playerPatch(id, body);
      if (bad) return json({ error: bad }, 403);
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
      r.submissions[id] = { answers, submittedAt: Date.now() };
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
    await this.ctx.storage.setAlarm(this.room.status === "playing" ? this.room.roundEndsAt + 1000 : Date.now() + DAY);
    this.send();
  }

  send() {
    const msg = this.message();
    for (const ws of this.ctx.getWebSockets()) { try { ws.send(msg); } catch {} }
  }

  async alarm() {
    if (this.room?.status === "playing") {
      if (Date.now() < this.room.roundEndsAt) return this.ctx.storage.setAlarm(this.room.roundEndsAt + 1000);
      this.room.status = "results";
      this.room.stoppedBy = "Time's up!";
      return this.save();
    }
    this.room = null; // a day with no play: the room is deleted
    await this.ctx.storage.deleteAll();
    this.send();
  }

  webSocketClose(ws) { try { ws.close(); } catch {} }
  webSocketError() {}
}
