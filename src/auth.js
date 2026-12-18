import "./env.js";
import crypto from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";

const AUTH_MODE = (process.env.LOCAL_DRIVE_AUTH_MODE || (process.env.LOCAL_DRIVE_MCP_TOKEN ? "bearer" : "none")).toLowerCase();
const STATIC_TOKEN = process.env.LOCAL_DRIVE_MCP_TOKEN || "";
const AUTH_SERVERS = splitList(process.env.LOCAL_DRIVE_OAUTH_AUTHORIZATION_SERVERS || process.env.LOCAL_DRIVE_OAUTH_AUTHORIZATION_SERVER);
const OAUTH_ISSUER = process.env.LOCAL_DRIVE_OAUTH_ISSUER || "";
const OAUTH_AUDIENCE = process.env.LOCAL_DRIVE_OAUTH_AUDIENCE || "";
const OAUTH_JWKS_URL = process.env.LOCAL_DRIVE_OAUTH_JWKS_URL || "";
const SCOPES = splitList(process.env.LOCAL_DRIVE_OAUTH_SCOPES || "files:read files:write");
const jwks = OAUTH_JWKS_URL ? createRemoteJWKSet(new URL(OAUTH_JWKS_URL)) : null;

export function getAuthStatus() {
  return {
    mode: AUTH_MODE,
    oauthConfigured: Boolean(OAUTH_ISSUER && OAUTH_AUDIENCE && OAUTH_JWKS_URL && AUTH_SERVERS.length > 0),
    scopes: SCOPES
  };
}

export function protectedResourceMetadata(req) {
  const baseUrl = publicBaseUrl(req);
  return {
    resource: baseUrl,
    authorization_servers: AUTH_SERVERS,
    scopes_supported: SCOPES,
    resource_documentation: `${baseUrl}/health`
  };
}

export async function requireAuth(req, res, next) {
  if (req.path === "/health" || req.path.startsWith("/.well-known/")) {
    next();
    return;
  }

  if (AUTH_MODE === "none") {
    next();
    return;
  }

  const token = bearerToken(req);
  if (!token) {
    challenge(req, res);
    return;
  }

  if (AUTH_MODE === "bearer") {
    if (safeTokenEquals(token, STATIC_TOKEN)) {
      req.auth = { mode: "bearer" };
      next();
      return;
    }
    challenge(req, res);
    return;
  }

  if (AUTH_MODE === "oauth") {
    if (!jwks || !OAUTH_ISSUER || !OAUTH_AUDIENCE) {
      res.status(503).json({ error: "OAuth mode is enabled but issuer, audience, or JWKS URL is not configured." });
      return;
    }

    try {
      const verified = await jwtVerify(token, jwks, {
        issuer: OAUTH_ISSUER,
        audience: OAUTH_AUDIENCE
      });
      req.auth = { mode: "oauth", claims: verified.payload };
      next();
      return;
    } catch {
      challenge(req, res);
      return;
    }
  }

  res.status(500).json({ error: `Unsupported LOCAL_DRIVE_AUTH_MODE: ${AUTH_MODE}` });
}

function challenge(req, res) {
  res
    .status(401)
    .set("WWW-Authenticate", `Bearer resource_metadata="${publicBaseUrl(req)}/.well-known/oauth-protected-resource", scope="${SCOPES.join(" ")}"`)
    .json({ error: "Unauthorized" });
}

function bearerToken(req) {
  const header = req.headers.authorization || "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1] : "";
}

function safeTokenEquals(actual, expected) {
  if (!actual || !expected) return false;
  const actualHash = crypto.createHash("sha256").update(actual, "utf8").digest();
  const expectedHash = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(actualHash, expectedHash);
}

function publicBaseUrl(req) {
  const configured = process.env.LOCAL_DRIVE_MCP_PUBLIC_BASE_URL;
  if (configured) return configured.replace(/\/+$/, "");

  const proto = firstHeaderValue(req.headers["x-forwarded-proto"]) || req.protocol || "http";
  const host = firstHeaderValue(req.headers["x-forwarded-host"]) || req.headers.host;
  return `${proto}://${host}`;
}

function firstHeaderValue(value) {
  if (!value) return "";
  return String(value).split(",")[0].trim();
}

function splitList(value) {
  if (!value) return [];
  return value
    .split(/[;, ]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}
