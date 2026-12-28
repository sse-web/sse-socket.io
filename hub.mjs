import "dotenv/config";
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Server } from "socket.io";

const PORT = Number(process.env.PORT || 10000);
const HOST = "0.0.0.0";
const SOCKET_AUTH_SECRET = (process.env.SOCKET_AUTH_SECRET || "").trim();
const INTERNAL_EMIT_SECRET = (process.env.INTERNAL_EMIT_SECRET || "").trim();
const REQUIRE_AUTH = String(process.env.REQUIRE_AUTH || "false").toLowerCase() === "true";

const allowedOrigins = (process.env.CORS_ORIGINS || "")
  .split(",")
  .map((o) => o.trim().replace(/\/+$/, ""))
  .filter(Boolean);

function isOriginAllowed(origin) {
  if (!origin) return true;
  if (allowedOrigins.length === 0 || allowedOrigins.includes("*")) return true;
  const clean = origin.trim().replace(/\/+$/, "");
  if (allowedOrigins.includes(clean)) return true;
  if (/^https:\/\/sse-[a-z0-9-]+\.vercel\.app$/i.test(clean)) return true;
  return false;
}

function verifySocketToken(token, secret = SOCKET_AUTH_SECRET) {
  if (!token || typeof token !== "string" || !secret) return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const data = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!data || !sig) return null;

  const expected = crypto
    .createHmac("sha256", secret)
    .update(data)
    .digest("base64url");

  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const payload = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
    if (typeof payload.exp === "number" && Date.now() > payload.exp) return null;
    return {
      id: String(payload.sub || ""),
      name: String(payload.name || "User"),
      email: payload.email ? String(payload.email) : null,
      image: payload.image ? String(payload.image) : null,
      role: payload.role ? String(payload.role) : "member",
    };
  } catch {
    return null;
  }
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

const startedAt = Date.now();
const loadedModules = [];

const httpServer = http.createServer(async (req, res) => {
  const urlPath = (req.url || "/").split("?")[0];
  const origin = req.headers.origin;
  if (origin && isOriginAllowed(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Internal-Secret");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  if (urlPath === "/health" || urlPath === "/healthz" || urlPath === "/") {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(
      JSON.stringify({
        ok: true,
        service: "sse-socket-io",
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        connectedSockets: io.engine.clientsCount,
        modules: loadedModules.map((m) => ({
          id: m.id,
          namespace: m.namespace,
          repo: m.repo,
          sha: m.sha,
          stats: typeof m.stats === "function" ? m.stats() : {},
        })),
        timestamp: new Date().toISOString(),
      })
    );
    return;
  }

  // Optional internal emit endpoint so Next.js / Vercel APIs can push events without holding a socket
  if (req.method === "POST" && urlPath === "/internal/emit") {
    const provided = String(req.headers["x-internal-secret"] || "");
    if (!INTERNAL_EMIT_SECRET || provided !== INTERNAL_EMIT_SECRET) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
      return;
    }
    try {
      const { namespace = "/", room, event, payload } = await readJsonBody(req);
      if (!event || typeof event !== "string") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Missing event" }));
        return;
      }
      const nsp = io.of(namespace);
      if (room) nsp.to(room).emit(event, payload);
      else nsp.emit(event, payload);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
});

const io = new Server(httpServer, {
  path: "/socket.io",
  transports: ["websocket", "polling"],
  pingInterval: 25_000,
  pingTimeout: 20_000,
  maxHttpBufferSize: 5 * 1024 * 1024,
  connectionStateRecovery: {
    maxDisconnectionDuration: 2 * 60 * 1000,
    skipMiddlewares: false,
  },
  cors: {
    origin: (origin, callback) => {
      if (isOriginAllowed(origin)) callback(null, true);
      else callback(new Error(`Origin not allowed: ${origin}`));
    },
    credentials: true,
    methods: ["GET", "POST"],
  },
});

function attachAuthMiddleware(nsp, mod) {
  const modSecret = (process.env[`SOCKET_AUTH_SECRET_${mod.id.toUpperCase()}`] || SOCKET_AUTH_SECRET).trim();
  const requireAuth = mod.requireAuth ?? REQUIRE_AUTH;

  nsp.use((socket, next) => {
    const verified = verifySocketToken(socket.handshake.auth?.token, modSecret);
    if (requireAuth && modSecret && !verified) {
      return next(new Error("UNAUTHORIZED_SOCKET"));
    }
    socket.data.user = verified || {
      id: socket.handshake.auth?.userId ? String(socket.handshake.auth.userId) : socket.id,
      name: socket.handshake.auth?.name ? String(socket.handshake.auth.name) : "Collaborator",
      image: socket.handshake.auth?.image ? String(socket.handshake.auth.image) : null,
      role: "member",
    };
    next();
  });
}

// Gives a module CHAT_KEY or KEY_CHAT (any letter case) as KEY, else the shared KEY
function moduleEnv({ id, envPrefix: tag, envKeys = [] }) {
  const env = { ...process.env };
  const byName = new Map(Object.entries(process.env).map(([k, v]) => [k.toUpperCase(), v]));
  const missing = [];
  for (const key of envKeys) {
    const upper = key.toUpperCase();
    const tagged = upper.startsWith(`${tag}_`) || upper.endsWith(`_${tag}`);
    const names = tagged ? [upper] : [`${tag}_${upper}`, `${upper}_${tag}`, upper];
    const value = names.map((n) => byName.get(n)).find(Boolean);
    if (value) env[key] = value;
    else missing.push(tagged ? upper : `${tag}_${upper} (or ${upper}_${tag})`);
  }
  if (missing.length) console.warn(`[hub] ${id}: not set: ${missing.join(", ")}`);
  return env;
}

async function mountModules() {
  const manifestPath = path.join(process.cwd(), "modules", "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    console.warn("[hub] modules/manifest.json not found. Run `npm run sync` first.");
    return;
  }
  const { modules = [] } = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  for (const meta of modules) {
    const fullPath = path.join(process.cwd(), "modules", meta.file);
    try {
      const mod = await import(pathToFileURL(fullPath).href);
      const register = mod.register || mod.default;
      if (typeof register !== "function") {
        throw new Error(`Module ${meta.id} does not export register(nsp, ctx)`);
      }
      const namespace = mod.namespace || meta.namespace || `/${meta.id}`;
      const nsp = io.of(namespace);
      attachAuthMiddleware(nsp, { ...meta, requireAuth: mod.requireAuth });

      const result = (await register(nsp, { io, env: moduleEnv(meta), verifySocketToken })) || {};
      loadedModules.push({
        id: meta.id,
        repo: meta.repo,
        sha: meta.sha,
        namespace,
        stats: result.stats || mod.stats || null,
      });
      console.log(`[hub] mounted ${meta.id} on namespace ${namespace} (${meta.sha || "local"})`);
    } catch (err) {
      console.error(`[hub] failed to mount ${meta.id}:`, err);
    }
  }
}

await mountModules();

httpServer.listen(PORT, HOST, () => {
  console.log(`[sse-socket-io] listening on http://${HOST}:${PORT} (${loadedModules.length} module(s))`);
});

function shutdown(signal) {
  console.log(`[sse-socket-io] received ${signal}, closing connections...`);
  io.close(() => httpServer.close(() => process.exit(0)));
  setTimeout(() => process.exit(0), 10_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
