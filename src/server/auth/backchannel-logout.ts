/**
 * OpenID Connect Back-Channel Logout 1.0, relying-party side (ADR-024). The IdP posts a signed
 * logout token when the person signs out there; `verifyLogoutToken` checks it against the IdP's
 * discovery document and JWKS, `handleBackchannelLogout` is the endpoint behind
 * `POST /api/oidc/backchannel-logout`. Verification uses `node:crypto` (RS, PS, ES and EdDSA
 * signatures from the IdP's JWKS), so no JOSE dependency is needed. Server-only.
 */
import { constants, createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";
import { env } from "~/config/env";
import { db } from "~/db";
import { errorFields, logger } from "~/lib/log";
import { endSessionsForSubject } from "~/server/mutations/backchannel-logout-core";

const EVENT = "http://schemas.openid.net/event/backchannel-logout";
/** The form body is `logout_token=<JWT>`; anything bigger is not a logout token. */
export const MAX_BODY_BYTES = 16 * 1024;
const MAX_TOKEN_CHARS = 8 * 1024;
const SKEW_SECONDS = 60;
/** `exp` is required; a longer lifetime would pin its `jti` in memory. */
const MAX_LIFETIME_SECONDS = 10 * 60;
const METADATA_TTL_MS = 10 * 60 * 1000;
/** Discovery and JWKS fetches, failed or not, happen at most this often (a flood of bad tokens is not a fetch loop). */
const FETCH_COOLDOWN_MS = 60 * 1000;
const MAX_SEEN_JTI = 10_000;

interface AlgSpec {
  hash: string | null;
  kty: "RSA" | "EC" | "OKP";
  pss?: boolean;
  crvs?: string[];
}
const ALGS: Record<string, AlgSpec> = {
  RS256: { hash: "sha256", kty: "RSA" },
  RS384: { hash: "sha384", kty: "RSA" },
  RS512: { hash: "sha512", kty: "RSA" },
  PS256: { hash: "sha256", kty: "RSA", pss: true },
  PS384: { hash: "sha384", kty: "RSA", pss: true },
  PS512: { hash: "sha512", kty: "RSA", pss: true },
  ES256: { hash: "sha256", kty: "EC", crvs: ["P-256"] },
  ES384: { hash: "sha384", kty: "EC", crvs: ["P-384"] },
  ES512: { hash: "sha512", kty: "EC", crvs: ["P-521"] },
  EdDSA: { hash: null, kty: "OKP", crvs: ["Ed25519", "Ed448"] },
};

export type LogoutTokenResult =
  | { ok: true; sub: string; jti: string; expiresAt: number }
  | { ok: false; reason: string };

interface Metadata {
  jwksUri: string;
  algs: string[];
}
interface Cache<T> {
  issuer: string;
  value: T;
  at: number;
}
let metadataCache: Cache<Metadata> | null = null;
let jwksCache: Cache<JsonWebKey[]> | null = null;
const seenJti = new Map<string, number>();
const tried = { issuer: "", metadata: 0, jwks: 0 };

/** For tests: forgets the discovery document, the keys and the replay store. */
export function resetBackchannelState(): void {
  metadataCache = null;
  jwksCache = null;
  tried.issuer = "";
  tried.metadata = 0;
  tried.jwks = 0;
  seenJti.clear();
}

async function getJson(url: string): Promise<Record<string, unknown>> {
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`${new URL(url).pathname} answered ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

async function metadata(now: number): Promise<Metadata> {
  const issuer = env.oidc.issuer;
  if (tried.issuer !== issuer) Object.assign(tried, { issuer, metadata: 0, jwks: 0 });
  const cached = metadataCache?.issuer === issuer ? metadataCache : null;
  if (cached && now - cached.at < METADATA_TTL_MS) return cached.value;
  if (now - tried.metadata < FETCH_COOLDOWN_MS) {
    if (cached) return cached.value;
    throw new Error("discovery fetch throttled after a recent attempt");
  }
  tried.metadata = now;
  const doc = await getJson(`${issuer}/.well-known/openid-configuration`);
  if (typeof doc.jwks_uri !== "string") throw new Error("discovery has no jwks_uri");
  const advertised = Array.isArray(doc.id_token_signing_alg_values_supported)
    ? (doc.id_token_signing_alg_values_supported as unknown[])
    : ["RS256"];
  const algs = advertised.filter((a): a is string => typeof a === "string" && a in ALGS);
  const value = { jwksUri: doc.jwks_uri, algs };
  metadataCache = { issuer, value, at: now };
  return value;
}

async function keys(meta: Metadata, now: number, refresh: boolean): Promise<JsonWebKey[]> {
  const issuer = env.oidc.issuer;
  if (tried.issuer !== issuer) Object.assign(tried, { issuer, metadata: 0, jwks: 0 });
  const cached = jwksCache?.issuer === issuer ? jwksCache : null;
  if (cached && !refresh && now - cached.at < METADATA_TTL_MS) return cached.value;
  if (now - tried.jwks < FETCH_COOLDOWN_MS) {
    if (cached) return cached.value;
    throw new Error("JWKS fetch throttled after a recent attempt");
  }
  tried.jwks = now;
  const doc = await getJson(meta.jwksUri);
  const value = Array.isArray(doc.keys) ? (doc.keys as JsonWebKey[]) : [];
  jwksCache = { issuer, value, at: now };
  return value;
}

function decodePart(part: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return v !== null && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function candidates(all: JsonWebKey[], alg: string, spec: AlgSpec, kid: unknown): JsonWebKey[] {
  return all.filter((k) => {
    const extra = k as JsonWebKey & { kid?: string; use?: string };
    if (k.kty !== spec.kty) return false;
    if (extra.use && extra.use !== "sig") return false;
    if (k.alg && k.alg !== alg) return false;
    if (spec.crvs && !spec.crvs.includes(k.crv ?? "")) return false;
    return typeof kid === "string" ? extra.kid === kid : true;
  });
}

function signatureValid(spec: AlgSpec, jwk: JsonWebKey, data: Buffer, sig: Buffer): boolean {
  let key: KeyObject;
  try {
    key = createPublicKey({ key: jwk, format: "jwk" });
  } catch {
    return false;
  }
  try {
    if (spec.kty === "EC") return verify(spec.hash, data, { key, dsaEncoding: "ieee-p1363" }, sig);
    if (spec.pss)
      return verify(
        spec.hash,
        data,
        {
          key,
          padding: constants.RSA_PKCS1_PSS_PADDING,
          saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
        },
        sig,
      );
    return verify(spec.hash, data, key, sig);
  } catch {
    return false;
  }
}

/**
 * Validates a back-channel logout token (OIDC Back-Channel Logout 1.0 §2.4, §2.6): signature
 * against the IdP's keys with an algorithm the IdP advertises (never `none`), issuer, audience,
 * time claims, the logout event, no `nonce`, `sub` and `jti` present, and no replay. A token that
 * carries only `sid` is refused: SOTA keeps no IdP session ids. The `jti` is remembered only once
 * everything else has passed, so a forged token cannot burn a real one.
 */
export async function verifyLogoutToken(
  token: string,
  now = Date.now(),
): Promise<LogoutTokenResult> {
  const fail = (reason: string): LogoutTokenResult => ({ ok: false, reason });
  if (token.length > MAX_TOKEN_CHARS) return fail("token too large");
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => !p)) return fail("not a compact JWT");
  const [h, p, s] = parts as [string, string, string];
  const header = decodePart(h);
  const claims = decodePart(p);
  if (!header || !claims) return fail("malformed header or payload");

  const alg = header.alg;
  if (typeof alg !== "string" || !(alg in ALGS)) return fail("unsupported algorithm");
  // `typ` is optional and case-insensitive, with or without `application/` (RFC 7515 §4.1.9);
  // an access or ID token (`JWT`) must not pass for a logout token.
  if (header.typ !== undefined) {
    const typ = typeof header.typ === "string" ? header.typ.toLowerCase() : "";
    if (typ !== "logout+jwt" && typ !== "application/logout+jwt") return fail("unexpected typ");
  }

  let meta: Metadata;
  try {
    meta = await metadata(now);
  } catch (e) {
    return fail(`IdP metadata unavailable: ${errorFields(e).message}`);
  }
  if (!meta.algs.includes(alg)) return fail("algorithm not advertised by the IdP");
  const spec = ALGS[alg]!;

  const data = Buffer.from(`${h}.${p}`);
  const sig = Buffer.from(s, "base64url");
  let signed = false;
  try {
    for (const refresh of [false, true]) {
      const found = candidates(await keys(meta, now, refresh), alg, spec, header.kid);
      if (found.some((k) => signatureValid(spec, k, data, sig))) {
        signed = true;
        break;
      }
    }
  } catch (e) {
    return fail(`IdP keys unavailable: ${errorFields(e).message}`);
  }
  if (!signed) return fail("signature does not verify");

  if (claims.iss !== env.oidc.issuer) return fail("issuer mismatch");
  const aud = claims.aud;
  if (!(aud === env.oidc.clientId || (Array.isArray(aud) && aud.includes(env.oidc.clientId))))
    return fail("audience mismatch");

  const nowS = Math.floor(now / 1000);
  const { iat, exp } = claims;
  if (typeof iat !== "number" || !Number.isFinite(iat)) return fail("iat missing");
  if (iat > nowS + SKEW_SECONDS) return fail("iat in the future");
  if (typeof exp !== "number" || !Number.isFinite(exp)) return fail("exp missing");
  if (exp + SKEW_SECONDS <= nowS) return fail("token expired");
  if (exp - iat > MAX_LIFETIME_SECONDS) return fail("lifetime too long");

  const events = claims.events;
  const event =
    events && typeof events === "object" ? (events as Record<string, unknown>)[EVENT] : undefined;
  if (event === null || typeof event !== "object" || Array.isArray(event))
    return fail("back-channel logout event missing");
  if ("nonce" in claims) return fail("nonce present");

  const { sub, jti } = claims;
  if (typeof sub !== "string" || !sub) return fail(claims.sid ? "sid only, no sub" : "sub missing");
  if (typeof jti !== "string" || !jti) return fail("jti missing");

  const expiresAt = (exp + SKEW_SECONDS) * 1000;
  for (const [k, until] of seenJti) if (until <= now) seenJti.delete(k);
  if (seenJti.has(jti)) return fail("jti replayed");
  while (seenJti.size >= MAX_SEEN_JTI) seenJti.delete(seenJti.keys().next().value!);
  seenJti.set(jti, expiresAt);
  return { ok: true, sub, jti, expiresAt };
}

const HEADERS = { "cache-control": "no-store" };
const invalid = () =>
  Response.json({ error: "invalid_request" }, { status: 400, headers: HEADERS });

/** Reads at most `limit` bytes of the body; null when it is bigger. */
async function readCapped(request: Request, limit: number): Promise<string | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** `POST /api/oidc/backchannel-logout`: 404 outside `oidc` mode, 400 for a bad token, 200 otherwise. */
export async function handleBackchannelLogout(request: Request): Promise<Response> {
  if (env.authMode !== "oidc") return new Response(null, { status: 404, headers: HEADERS });
  const refuse = (reason: string) => {
    logger.warn("oidc back-channel logout refused", { reason });
    return invalid();
  };
  const type = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!type.startsWith("application/x-www-form-urlencoded"))
    return refuse("content type is not a form");
  const raw = await readCapped(request, MAX_BODY_BYTES);
  if (raw === null) return refuse("body too large");
  const token = new URLSearchParams(raw).get("logout_token");
  if (!token) return refuse("logout_token missing");

  const result = await verifyLogoutToken(token);
  if (!result.ok) return refuse(result.reason);
  try {
    const ended = await db.transaction((tx) =>
      endSessionsForSubject(tx, { iss: env.oidc.issuer, sub: result.sub }),
    );
    logger.info("oidc back-channel logout", { sessions: ended });
  } catch (e) {
    // Free the jti so a redelivery of the same token is not taken for a replay.
    seenJti.delete(result.jti);
    logger.error("oidc back-channel logout failed", errorFields(e));
    return Response.json({ error: "server_error" }, { status: 500, headers: HEADERS });
  }
  return new Response(null, { status: 200, headers: HEADERS });
}
