// @vitest-environment node
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import handler from "../../api/[...path]";

const closeServers: Array<() => Promise<void>> = [];

async function serve(listener: RequestListener) {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closeServers.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const apiKey = "test-proxy-credential";

async function startProxy(upstream: RequestListener) {
  vi.stubEnv("BACKEND_URL", await serve(upstream));
  vi.stubEnv("CLOUDPILOT_API_KEY", apiKey);
  vi.spyOn(console, "info").mockImplementation(() => {});
  return serve(handler);
}

afterEach(async () => {
  await Promise.all(closeServers.splice(0).map((close) => close()));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("proxy response delivery", () => {
  it("rejects malformed URL input and duplicate pagination filters before forwarding", async () => {
    const upstream = vi.fn<RequestListener>((_req, res) => res.end("{}"));
    const proxy = await startProxy(upstream);
    const malformed = await fetch(proxy + "/api/%");
    const duplicate = await fetch(proxy + "/api/runs?limit=1&limit=2");
    expect(malformed.status).toBe(400);
    expect(duplicate.status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("frames the actual decoded bytes of a compressed result", async () => {
    const text = JSON.stringify({ trace: "é".repeat(150_000) });
    const compressed = gzipSync(text);
    const proxy = await startProxy((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Content-Encoding", "gzip");
      res.setHeader("Content-Length", compressed.length);
      res.end(compressed);
    });
    const response = await fetch(proxy + "/api/simulate", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Request-ID": "a".repeat(32) },
      body: "{}",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe(String(Buffer.byteLength(text)));
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("transfer-encoding")).toBeNull();
    expect(response.headers.get("x-request-id")).toBe("a".repeat(32));
    expect(await response.text()).toBe(text);
  });

  it("rejects a response whose decoded body exceeds the proxy limit", async () => {
    const compressed = gzipSync("a".repeat(4_500_001));
    const proxy = await startProxy((_req, res) => {
      res.setHeader("Content-Encoding", "gzip");
      res.end(compressed);
    });
    const response = await fetch(proxy + "/api/limits");
    expect(response.status).toBe(502);
    expect(await response.json()).toHaveProperty("detail");
  });

  it("only synthesizes the private canary opt-in using the server credential", async () => {
    const forwarded: Array<string | string[] | undefined> = [];
    const proxy = await startProxy((req, res) => {
      forwarded.push(req.headers["x-cloudpilot-extended-canary"], req.headers.authorization);
      res.end("{}");
    });
    const post = (authorization: string, origin = proxy) =>
      fetch(proxy + "/api/simulate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CloudPilot-Extended-Canary": "1",
          authorization,
          origin,
        },
        body: "{}",
      });
    await (await post("Bearer incorrect")).text();
    await (await post(`Bearer ${apiKey}`)).text();
    expect((await post(`Bearer ${apiKey}`, "https://other.example")).status).toBe(403);
    expect(forwarded).toEqual([undefined, undefined, "1", undefined]);
  });

  it("establishes a visitor before forwarding a keyed submission and limits header forwarding", async () => {
    const forwarded: Array<[string | string[] | undefined, string | string[] | undefined]> = [];
    const proxy = await startProxy((req, res) => {
      forwarded.push([req.headers["idempotency-key"], req.headers["x-cloudpilot-response"]]);
      res.end("{}");
    });
    const key = "00000000-0000-4000-8000-000000000001";
    const headers = { "Content-Type": "application/json", "Idempotency-Key": key, "X-CloudPilot-Response": "receipt" };
    const initial = await fetch(proxy + "/api/simulate", { method: "POST", headers, body: "{}" });
    expect(initial.status).toBe(428);
    expect(forwarded).toEqual([]);
    const cookie = initial.headers.get("set-cookie")!.split(";")[0];
    expect(cookie).toMatch(/^cp_vid=/);
    const accepted = await fetch(proxy + "/api/simulate", { method: "POST", headers: { ...headers, cookie }, body: "{}" });
    expect(accepted.status).toBe(200);
    expect((await fetch(proxy + "/api/runs/recovery/" + key, { headers })).status).toBe(200);
    expect((await fetch(proxy + "/api/runs/recovery/invalid")).status).toBe(404);
    expect(forwarded).toEqual([[key, "receipt"], [undefined, undefined]]);
  });
});
