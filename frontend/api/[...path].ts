import type { IncomingMessage, ServerResponse } from "http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import {
  isPathSafe,
  isRouteAllowed,
  isValidUuid4,
  resolveVisitorId,
  sanitizeForwardHeaders,
  validateBodySizeAndType,
  validateQueryParams,
  validateUpstreamUrl,
  verifySameOrigin,
  MAX_BODY_BYTES,
} from "./_proxyHelper.js";

// Worker results are capped at 4 MB before response metadata and saved-run wrappers.
const MAX_RESPONSE_BYTES = 4_500_000;
const REQUEST_ID = /^[a-f0-9]{32}$/;

async function readUpstreamBody(response: Response): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);

  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, bytes);
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        throw new Error("Upstream response exceeds proxy limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

function matchesServerKey(header: string | string[] | undefined, key: string): boolean {
  if (typeof header !== "string") return false;
  const provided = Buffer.from(header);
  const expected = Buffer.from(key);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

async function readBodyBuffer(
  req: IncomingMessage
): Promise<{ buffer: Buffer; exceeded: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let exceeded = false;

    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        exceeded = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      resolve({ buffer: Buffer.concat(chunks), exceeded });
    });

    req.on("error", (err) => {
      reject(err);
    });
    req.on("aborted", () => reject(new Error("Client disconnected")));
  });
}

export default async function handler(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  res.setHeader("Cache-Control", "no-store");

  const method = (req.method || "GET").toUpperCase();

  // Validate upstream configuration
  const production = process.env.VERCEL_ENV === "production";
  const upstreamCheck = validateUpstreamUrl(process.env.BACKEND_URL, production);
  if (!upstreamCheck.valid || !upstreamCheck.url) {
    res.statusCode = 503;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        detail: "Backend service unconfigured or invalid protocol.",
      })
    );
    return;
  }
  const backendBaseUrl = upstreamCheck.url;

  const apiKey = process.env.CLOUDPILOT_API_KEY;
  if (!apiKey) {
    res.statusCode = 503;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        detail: "Proxy API key unconfigured on server.",
      })
    );
    return;
  }

  // Parse path and query
  const rawUrl = req.url || "/";
  let pathname: string;
  const queryObj: Record<string, string> = Object.create(null);

  try {
    const parsed = new URL(rawUrl, "http://localhost");
    pathname = parsed.pathname;
    parsed.searchParams.forEach((val, key) => {
      if (Object.hasOwn(queryObj, key)) throw new Error("Duplicate query parameter");
      queryObj[key] = val;
    });
  } catch {
    res.statusCode = 400;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ detail: "Malformed URL" }));
    return;
  }

  // Path sanitization
  if (!rawUrl.startsWith("/") || !isPathSafe(pathname) || !isPathSafe(rawUrl)) {
    res.statusCode = 400;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ detail: "Invalid or unsafe path characters" }));
    return;
  }

  // Route allowlist
  if (!isRouteAllowed(method, pathname)) {
    res.statusCode = 404;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ detail: "Route not found or method not allowed" }));
    return;
  }
  pathname = pathname.replace(/\/+$/, "");

  // Query parameter validation
  const queryValidation = validateQueryParams(pathname, queryObj);
  if (!queryValidation.valid) {
    res.statusCode = 400;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ detail: "Invalid query parameters" }));
    return;
  }

  // Same-origin CSRF check for state-modifying methods
  if (method === "POST" || method === "DELETE") {
    const origin = req.headers["origin"] as string | undefined;
    const host = req.headers["host"] as string | undefined;
    if (!verifySameOrigin(origin, host, req.headers["sec-fetch-site"] as string | undefined, production)) {
      res.statusCode = 403;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ detail: "Cross-origin request forbidden" }));
      return;
    }
  }

  // Request size and Content-Type validation
  const bodyCheck = validateBodySizeAndType(
    req.headers["content-length"],
    req.headers["content-type"] as string | undefined,
    method
  );
  if (!bodyCheck.valid) {
    res.statusCode = bodyCheck.status || 400;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ detail: bodyCheck.error }));
    return;
  }

  // Visitor scoping
  const { visitorId, isNew, setCookieHeader } = resolveVisitorId(
    req.headers["cookie"] as string | undefined
  );
  if (isNew && setCookieHeader) {
    res.setHeader("Set-Cookie", setCookieHeader);
  }

  // Forwarding headers
  const forwardHeaders = sanitizeForwardHeaders(req.headers, apiKey, visitorId);
  const isSimulation =
    method === "POST" && (pathname === "/api/simulate" || pathname === "/api/simulate/csv");
  const operationKey = req.headers["idempotency-key"];
  if (isSimulation && operationKey !== undefined) {
    if (typeof operationKey !== "string" || !isValidUuid4(operationKey)) {
      res.statusCode = 422;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ detail: "Idempotency-Key must be a UUID4." }));
      return;
    }
    if (isNew) {
      // Establish the cookie independently of the expensive response.
      res.statusCode = 428;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ detail: "Visitor session established. Submit again to start the experiment." }));
      return;
    }
    forwardHeaders["Idempotency-Key"] = operationKey;
    if (req.headers["x-cloudpilot-response"] === "receipt") {
      forwardHeaders["X-CloudPilot-Response"] = "receipt";
    }
  }
  if (isSimulation && matchesServerKey(req.headers.authorization, `Bearer ${apiKey}`)) {
    // The backend's private canary flag still controls access. Never forward the opt-in credential.
    forwardHeaders["X-CloudPilot-Extended-Canary"] = "1";
  }

  // Read request body for POST
  let bodyBuffer: Buffer | undefined;
  if (method === "POST") {
    try {
      const readResult = await readBodyBuffer(req);
      if (readResult.exceeded) {
        res.statusCode = 413;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({ detail: "Payload Too Large: maximum body is 5.5 MB" })
        );
        return;
      }
      bodyBuffer = readResult.buffer;
    } catch {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ detail: "Failed reading request payload" }));
      return;
    }
  }

  const upstreamTarget = `${backendBaseUrl}${pathname}${queryValidation.sanitizedQuery || ""}`;
  const clientId = req.headers["x-request-id"];
  const requestId = typeof clientId === "string" && REQUEST_ID.test(clientId)
    ? clientId
    : randomUUID().replaceAll("-", "");
  forwardHeaders["X-Request-ID"] = requestId;
  res.setHeader("X-Request-ID", requestId);

  // Upstream dispatch with 55s timeout
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const report = (stage: string, details: Record<string, string | number | boolean | null> = {}) => {
    if (isSimulation) {
      console.info(JSON.stringify({ event: "proxy_response", requestId, stage, elapsedMs: elapsed(), ...details }));
    }
  };
  const controller = new AbortController();
  res.once("finish", () => {
    const bytes = res.getHeader("Content-Length");
    report("finish", { status: res.statusCode, declaredBytes: typeof bytes === "number" ? bytes : null });
  });
  res.once("close", () => {
    report("close", { finished: res.writableFinished });
    if (!res.writableFinished) controller.abort();
  });
  if (res.destroyed) controller.abort();
  const timeoutTimer = setTimeout(() => {
    controller.abort();
  }, 55000);

  try {
    const upstreamRes = await fetch(upstreamTarget, {
      method,
      headers: forwardHeaders,
      body: bodyBuffer,
      signal: controller.signal,
      redirect: "error",
    });
    const headerMs = elapsed();
    const encoding = upstreamRes.headers.get("content-encoding")?.toLowerCase() ?? "identity";
    const transfer = upstreamRes.headers.get("transfer-encoding")?.toLowerCase() ?? "none";
    const declaredLength = upstreamRes.headers.get("content-length");
    report("upstream_headers", {
      status: upstreamRes.status,
      encoding: ["identity", "gzip", "br", "deflate", "zstd"].includes(encoding) ? encoding : "other",
      transfer: ["none", "chunked"].includes(transfer) ? transfer : "other",
      declaredBytes: declaredLength && /^\d{1,12}$/.test(declaredLength) ? Number(declaredLength) : null,
    });
    const responseBody = await readUpstreamBody(upstreamRes);
    const bodyMs = elapsed() - headerMs;
    report("upstream_body", { decodedBytes: responseBody.length, bodyMs });
    if (res.destroyed) return;

    res.statusCode = upstreamRes.status;
    if (isSimulation) {
      res.setHeader("Server-Timing", `upstream_headers;dur=${headerMs}, upstream_body;dur=${bodyMs}`);
    }
    const contentType = upstreamRes.headers.get("content-type");
    if (contentType) {
      res.setHeader("Content-Type", contentType);
    }
    const retryAfter = upstreamRes.headers.get("retry-after");
    if (retryAfter) {
      res.setHeader("Retry-After", retryAfter);
    }

    // Fetch decompresses upstream bodies. Frame the decoded bytes sent by this hop.
    if (upstreamRes.body !== null) {
      res.setHeader("Content-Length", responseBody.length);
    }
    res.end(responseBody);
  } catch (err: unknown) {
    if (res.destroyed) return;
    const timedOut = controller.signal.aborted;
    controller.abort();
    report("upstream_failure", { timedOut });
    if (timedOut || (err instanceof Error && err.name === "AbortError")) {
      res.statusCode = 504;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          detail: "The backend did not respond in time. If it was idle, wait for it to start and try again.",
        })
      );
      return;
    }

    res.statusCode = 502;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({ detail: "Bad Gateway: upstream service unavailable" })
    );
  } finally {
    clearTimeout(timeoutTimer);
  }
}
