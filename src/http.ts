import { createHash, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer, type Server, type ServerResponse } from "node:http";
import { hostHeaderValidation, originValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createServer } from "./server.ts";
import type { Services } from "./tools/shared.ts";

const LOCAL_NAMES = ["localhost", "127.0.0.1", "[::1]"];
const MAX_BODY_BYTES = 1024 * 1024;

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function respond(res: ServerResponse, status: number, body: object, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

export interface HttpServer {
  server: Server;
  close: () => Promise<void>;
}

export async function startHttp(services: Services): Promise<HttpServer> {
  const { logger, jobs } = services;
  const { host, port, tokens, allowedHosts, allowedOrigins } = services.config.http;
  const onerror = (error: Error): void => logger.warn("http transport error", { error: error.message });

  const handler = createMcpHandler(() => createServer(services), {
    maxRequestBodySize: MAX_BODY_BYTES,
    onerror,
  });
  const mcp = toNodeHandler(handler, { maxRequestBodySize: MAX_BODY_BYTES, onerror });
  // Explicit lists replace the local defaults, so a public server doesn't also accept "localhost".
  const validHost = hostHeaderValidation(allowedHosts.length > 0 ? allowedHosts : LOCAL_NAMES);
  const validOrigin = originValidation(
    allowedOrigins.length > 0 ? allowedOrigins : allowedHosts.length > 0 ? allowedHosts : LOCAL_NAMES,
  );
  const digests = tokens.map(digest);

  const authorized = (header: string | undefined): boolean => {
    if (digests.length === 0) return true;
    const token = /^Bearer +(\S+)$/i.exec(header ?? "")?.[1];
    if (!token) return false;
    const candidate = digest(token);
    // Compares against every token, so timing doesn't reveal which one matched.
    return digests.reduce((matched, known) => timingSafeEqual(known, candidate) || matched, false);
  };

  const server = createHttpServer((req, res) => {
    const pathname = (req.url ?? "/").split("?", 1)[0];
    if (pathname === "/healthz") {
      respond(res, 200, { status: "ok" });
      return;
    }
    if (pathname === "/readyz") {
      if (jobs.accepting) respond(res, 200, { status: "ready" });
      else respond(res, 503, { status: "shutting_down" });
      return;
    }
    if (!validHost(req, res) || !validOrigin(req, res)) return;
    if (pathname !== "/mcp") {
      respond(res, 404, { error: "not_found" });
      return;
    }
    if (!authorized(req.headers.authorization)) {
      logger.warn("unauthorized request", { remote: req.socket.remoteAddress });
      respond(res, 401, { error: "unauthorized" }, { "www-authenticate": 'Bearer realm="mcp"' });
      return;
    }
    mcp(req, res).catch(onerror);
  });
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.maxConnections = 256;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.on("error", onerror);

  return {
    server,
    close: async () => {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      await handler.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
