import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import type { WebSocket } from "ws";
import type { ChatItem, SessionSummary } from "@ph/shared";
import { Hub, hostAllowed, itemsRev, subscribed, originAllowed, requestGuard } from "./api.js";

describe("API guards", () => {
  it("accepts only loopback Host names (DNS rebinding)", () => {
    for (const h of ["127.0.0.1:4317", "localhost:4317", "[::1]:4317", "127.0.0.1"]) expect(hostAllowed(h)).toBe(true);
    for (const h of [undefined, "", "evil.example", "evil.example:4317", "127.0.0.1.evil.example", "localhost.evil.example:4317"]) expect(hostAllowed(h)).toBe(false);
  });

  it("accepts loopback on another port (the app's end of an ssh tunnel), still only loopback", () => {
    for (const h of ["127.0.0.1:53211", "localhost:61000", "[::1]:50000"]) expect(hostAllowed(h)).toBe(true);
    for (const h of ["10.0.0.5:53211", "192.168.1.2:4317", "coder.myworkspace:4317", "0.0.0.0:53211", "127.0.0.2:53211", "[::ffff:127.0.0.1]:53211"])
      expect(hostAllowed(h)).toBe(false);
  });

  it("accepts the app's pages and local development pages, nothing else (CSRF)", () => {
    for (const o of [undefined, "swan://app", "http://127.0.0.1:4317", "http://localhost:5173"]) expect(originAllowed(o)).toBe(true);
    for (const o of ["null", "https://evil.example", "http://127.0.0.1.evil.example", "swan://app.evil", "swan://other", "file://", "chrome-extension://abc"])
      expect(originAllowed(o)).toBe(false);
  });
});

describe("the API token", () => {
  const TOKEN = "t0ken-for-tests-0123456789";
  const app = () => {
    const a = Fastify();
    a.addHook("onRequest", requestGuard(TOKEN));
    a.get("/", async () => "notice");
    a.get("/api/personas", async () => ({ secret: true }));
    a.post("/api/personas", async () => ({ created: true }));
    return a;
  };
  const host = { host: "127.0.0.1:4317" };

  it("is needed for every route, however the path is spelled", async () => {
    const a = app();
    for (const url of ["/api/personas", "/%61pi/personas", "/%61%70%69/personas", "/api/%70ersonas", "/API/personas", "//api/personas", "/api/personas?x=1", "/nope"]) {
      const r = await a.inject({ method: "GET", url, headers: host });
      expect(r.statusCode, url).toBe(401);
    }
    expect((await a.inject({ method: "POST", url: "/%61pi/personas", headers: host })).statusCode).toBe(401);
  });

  it("is accepted from the header or the query, and must match exactly", async () => {
    const a = app();
    expect((await a.inject({ url: "/api/personas", headers: { ...host, "x-ph-token": TOKEN } })).statusCode).toBe(200);
    expect((await a.inject({ url: `/%61pi/personas?token=${TOKEN}`, headers: host })).statusCode).toBe(200);
    for (const t of ["", "x", TOKEN.slice(1), `${TOKEN}x`, "é".repeat(TOKEN.length)]) expect((await a.inject({ url: "/api/personas", headers: { ...host, "x-ph-token": t } })).statusCode, t).toBe(401);
  });

  it("isn't needed for the plain notice, which still checks Host and Origin", async () => {
    const a = app();
    expect((await a.inject({ url: "/", headers: host })).statusCode).toBe(200);
    expect((await a.inject({ url: "/", headers: { host: "evil.example" } })).statusCode).toBe(403);
    expect((await a.inject({ url: "/api/personas", headers: { ...host, "x-ph-token": TOKEN, origin: "https://evil.example" } })).statusCode).toBe(403);
  });
});

describe("subscribing to a conversation", () => {
  const items: ChatItem[] = [{ kind: "assistant_text", id: "a", ts: "t", text: "one" }];
  const s = { summary: { id: "s1" } as SessionSummary, items, liveOutput: () => ({ c: { text: "out", dropped: 0 } }) };

  it("sends the transcript, unless the client says it has this very one", () => {
    const first = subscribed(s);
    expect(first).toMatchObject({ type: "session.snapshot", items, rev: itemsRev(items) });
    const again = subscribed(s, itemsRev(items));
    expect(again).toMatchObject({ type: "session.unchanged", live: { c: { text: "out" } } });
    expect(again).not.toHaveProperty("items");
    // Any change, even to one item's text, and it is sent whole.
    const later = { ...s, items: [{ ...items[0]!, text: "one more" } as ChatItem] };
    expect(subscribed(later, itemsRev(items))).toMatchObject({ type: "session.snapshot", items: later.items });
  });
});

describe("presence", () => {
  const socket = () => Object.assign(new EventEmitter(), { readyState: 1, OPEN: 1, send() {} }) as unknown as WebSocket & EventEmitter;

  it("counts windows, never a client that only watches (the app's notifier)", () => {
    const hub = new Hub();
    const seen: number[] = [];
    hub.onPresence = (n) => seen.push(n);
    const watcher = socket();
    hub.add(watcher, false);
    expect(seen).toEqual([]);
    const win = socket();
    hub.add(win);
    expect(seen).toEqual([1]);
    win.emit("close");
    expect(seen).toEqual([1, 0]);
    watcher.emit("close");
    expect(seen).toEqual([1, 0]);
  });
});
