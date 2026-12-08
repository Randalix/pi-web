import Fastify, { type FastifyInstance } from "fastify";
import fastifyWebsocket from "@fastify/websocket";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { registerApiTokenAuth } from "./apiTokenAuth.js";

const TOKEN = "s3cr3t-token";

let app: FastifyInstance | undefined;

async function testApp(token: string | undefined): Promise<FastifyInstance> {
  const instance = Fastify({ logger: false });
  // The websocket plugin must be registered first: it owns the teardown of
  // refused upgrade requests (see registerApiTokenAuth).
  await instance.register(fastifyWebsocket);
  registerApiTokenAuth(instance, token);
  instance.get("/api/test", () => ({ ok: true }));
  instance.get("/api/pi-web/health", () => ({ ok: true }));
  instance.get("/public", () => ({ ok: true }));
  return instance;
}

afterEach(async () => {
  await app?.close();
});

describe("API token auth", () => {
  it.each([undefined, ""])("is a complete no-op without a configured token (%s)", async (token) => {
    app = await testApp(token);
    expect((await app.inject({ method: "GET", url: "/api/test" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/test?x=1" })).statusCode).toBe(200);
  });

  it("rejects missing and wrong bearer tokens on /api routes", async () => {
    app = await testApp(TOKEN);
    expect((await app.inject({ method: "GET", url: "/api/test" })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/test" })).json()).toEqual({ error: "Unauthorized" });
    expect((await app.inject({ method: "GET", url: "/api/test?x=1", headers: { authorization: `Bearer wrong` } })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/test", headers: { authorization: TOKEN } })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/test", headers: { authorization: `Bearer ${TOKEN}x` } })).statusCode).toBe(401);
  });

  it("accepts the correct bearer token, keeps health public, and leaves non-api routes alone", async () => {
    app = await testApp(TOKEN);
    expect((await app.inject({ method: "GET", url: "/api/test", headers: { authorization: `Bearer ${TOKEN}` } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/test?x=1", headers: { authorization: `bearer ${TOKEN}` } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/pi-web/health" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/public" })).statusCode).toBe(200);
  });

  it("gates WebSocket upgrades like HTTP requests", async () => {
    app = await testApp(TOKEN);
    app.get("/api/ws", { websocket: true }, (socket) => {
      socket.close(1000, "done");
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === "string") throw new Error("Test server is not listening");
    const wsUrl = `ws://127.0.0.1:${String(address.port)}/api/ws`;

    const unauthenticated = new WebSocket(wsUrl);
    const rejection = await new Promise<number>((resolve, reject) => {
      unauthenticated.once("unexpected-response", (_request, response) => { resolve(response.statusCode ?? 0); });
      unauthenticated.once("open", () => { reject(new Error("Expected the upgrade to be rejected")); });
    });
    expect(rejection).toBe(401);

    const authenticated = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${TOKEN}` } });
    await new Promise<void>((resolve, reject) => {
      authenticated.once("open", resolve);
      authenticated.once("error", reject);
    });
    const closed = new Promise<void>((resolve) => { authenticated.once("close", resolve); });
    authenticated.close();
    await closed;
  });
});