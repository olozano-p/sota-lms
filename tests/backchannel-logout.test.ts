/**
 * OIDC back-channel logout (ADR-024) against the in-process IdP: token verification, the effect on
 * sessions (and only the named person's), the audit row, replay, local mode and the response headers.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createFakeIdp, oidcSignIn } from "./helpers/fake-idp.ts";

const fake = createFakeIdp();
const ORIGIN = "http://localhost:3003";
const EVENT = "http://schemas.openid.net/event/backchannel-logout";

process.env.AUTH_MODE = "oidc";
process.env.APP_URL = ORIGIN;
process.env.OIDC_CLIENT_ID = fake.client.id;
process.env.OIDC_CLIENT_SECRET = fake.client.secret;
process.env.OIDC_ISSUER = "http://127.0.0.1:1";

const { db } = await import("../src/db/index.ts");
const { runMigrations } = await import("../src/db/migrate.ts");
const s = await import("../src/db/schema.ts");
const { getAuth, resetAuth } = await import("../src/server/auth/auth.ts");
const { resetEnvCache } = await import("../src/config/env.ts");
const { handleBackchannelLogout, resetBackchannelState } =
  await import("../src/server/auth/backchannel-logout.ts");

let signIn: ReturnType<typeof oidcSignIn>;
const now = () => Math.floor(Date.now() / 1000);

function claims(over: Record<string, unknown> = {}) {
  return {
    iss: fake.issuer,
    aud: fake.client.id,
    sub: "bc-1",
    sid: "idp-session",
    iat: now(),
    exp: now() + 120,
    jti: randomUUID(),
    events: { [EVENT]: {} },
    ...over,
  };
}

/** A logout token signed by the IdP, header `typ: logout+jwt` unless overridden. */
const tok = (payload: Record<string, unknown>, header: Record<string, unknown> = {}) =>
  fake.signJwt(payload, { typ: "logout+jwt", ...header });

function post(token: string | null, init: { type?: string; raw?: string } = {}) {
  const body =
    init.raw ?? (token === null ? "" : new URLSearchParams({ logout_token: token }).toString());
  return handleBackchannelLogout(
    new Request(`${ORIGIN}/api/oidc/backchannel-logout`, {
      method: "POST",
      headers: { "content-type": init.type ?? "application/x-www-form-urlencoded" },
      body,
    }),
  );
}

const sessionsOf = async (sub: string) => {
  const [p] = await db
    .select({ id: s.person.id })
    .from(s.person)
    .where(eq(s.person.externalSub, sub));
  return db.select().from(s.authSession).where(eq(s.authSession.userId, p!.id));
};
const auditRows = () =>
  db.select().from(s.auditLog).where(eq(s.auditLog.action, "auth.backchannel_logout"));

async function expectRefused(res: Response) {
  expect(res.status).toBe(400);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(await res.json()).toEqual({ error: "invalid_request" });
}

beforeAll(async () => {
  await fake.start();
  process.env.OIDC_ISSUER = fake.issuer;
  resetEnvCache();
  resetAuth();
  await runMigrations();
  signIn = oidcSignIn(fake, getAuth, ORIGIN);
});
afterAll(() => fake.close());

beforeEach(async () => {
  resetBackchannelState();
  await db.delete(s.auditLog).where(eq(s.auditLog.action, "auth.backchannel_logout"));
});

describe("a valid logout token", () => {
  it("ends the person's sessions and only theirs, with one audit row", async () => {
    const a1 = await signIn({ sub: "bc-1", email: "bc1@example.invalid", name: "One" });
    await signIn({ sub: "bc-1", email: "bc1@example.invalid", name: "One" });
    const other = await signIn({ sub: "bc-2", email: "bc2@example.invalid", name: "Two" });
    expect(await sessionsOf("bc-1")).toHaveLength(2);

    const res = await post(tok(claims()));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe("");

    expect(await sessionsOf("bc-1")).toHaveLength(0);
    expect(await sessionsOf("bc-2")).toHaveLength(1);
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorPersonId: null,
      entity: "person",
      diff: { actor: "oidc:backchannel", after: { sessionsEnded: 2 } },
    });

    // No cookie cache: the deleted session is refused at once, the other person's still works.
    const auth = await getAuth();
    const get = (cookie: string) => auth.api.getSession({ headers: new Headers({ cookie }) });
    expect(await get(a1.cookie)).toBeNull();
    expect((await get(other.cookie))?.user.email).toBe("bc2@example.invalid");
  });

  it("accepts a token without typ and an array audience", async () => {
    await signIn({ sub: "bc-3", email: "bc3@example.invalid", name: "Three" });
    const res = await post(
      tok(claims({ sub: "bc-3", aud: ["other", fake.client.id] }), { typ: undefined }),
    );
    expect(res.status).toBe(200);
    expect(await sessionsOf("bc-3")).toHaveLength(0);
  });

  it("accepts typ in upper case and with the application/ prefix", async () => {
    for (const typ of ["LOGOUT+JWT", "application/logout+jwt"])
      expect((await post(tok(claims({ sub: "nobody" }), { typ }))).status).toBe(200);
  });

  it("answers 200 for an unknown subject and writes no audit row", async () => {
    const res = await post(tok(claims({ sub: "nobody" })));
    expect(res.status).toBe(200);
    expect(await auditRows()).toHaveLength(0);
  });

  it("answers 200 and writes nothing when the person has no session", async () => {
    await signIn({ sub: "bc-4", email: "bc4@example.invalid", name: "Four" });
    expect((await post(tok(claims({ sub: "bc-4" })))).status).toBe(200);
    expect(await auditRows()).toHaveLength(1);
    expect((await post(tok(claims({ sub: "bc-4" })))).status).toBe(200);
    expect(await auditRows()).toHaveLength(1);
  });
});

describe("a token that must be refused", () => {
  it("has a signature from another key", async () => {
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const head = b64({ alg: "RS256", kid: "k1" });
    const body = b64(claims());
    const sig = createSign("RSA-SHA256")
      .update(`${head}.${body}`)
      .sign(other.privateKey)
      .toString("base64url");
    await expectRefused(await post(`${head}.${body}.${sig}`));
  });

  it("is unsigned (alg none)", async () => {
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    await expectRefused(await post(`${b64({ alg: "none" })}.${b64(claims())}.`));
  });

  it("has the wrong issuer", async () => {
    await expectRefused(await post(tok(claims({ iss: "https://elsewhere.invalid" }))));
  });

  it("has the wrong audience", async () => {
    await expectRefused(await post(tok(claims({ aud: "someone-else" }))));
  });

  it("lacks the logout event, or carries it as a non-object", async () => {
    await expectRefused(await post(tok(claims({ events: undefined }))));
    await expectRefused(await post(tok(claims({ events: { [EVENT]: "yes" } }))));
    await expectRefused(await post(tok(claims({ events: { other: {} } }))));
  });

  it("carries a nonce", async () => {
    await expectRefused(await post(tok(claims({ nonce: "n" }))));
  });

  it("has no sub, even with a sid", async () => {
    await expectRefused(await post(tok(claims({ sub: undefined }))));
  });

  it("is expired", async () => {
    await expectRefused(await post(tok(claims({ iat: now() - 600, exp: now() - 300 }))));
  });

  it("is issued in the future", async () => {
    await expectRefused(await post(tok(claims({ iat: now() + 600, exp: now() + 720 }))));
  });

  it("has no jti", async () => {
    await expectRefused(await post(tok(claims({ jti: undefined }))));
  });

  it("has a typ that is not logout+jwt", async () => {
    await expectRefused(await post(tok(claims(), { typ: "at+jwt" })));
    await expectRefused(await post(tok(claims(), { typ: "JWT" })));
  });

  it("has no exp", async () => {
    await expectRefused(await post(tok(claims({ exp: undefined }))));
  });

  it("lives longer than ten minutes", async () => {
    await expectRefused(await post(tok(claims({ exp: now() + 3600 }))));
  });

  it("is replayed", async () => {
    await signIn({ sub: "bc-5", email: "bc5@example.invalid", name: "Five" });
    const token = tok(claims({ sub: "bc-5" }));
    expect((await post(token)).status).toBe(200);
    await expectRefused(await post(token));
  });

  it("does not burn the jti when the signature is bad", async () => {
    const jti = randomUUID();
    const good = tok(claims({ jti }));
    const [h, p] = good.split(".");
    await expectRefused(await post(`${h}.${p}.AAAA`));
    expect((await post(good)).status).toBe(200);
  });

  it("is missing, not a form, or too large", async () => {
    await expectRefused(await post(null));
    await expectRefused(await post(tok(claims()), { type: "application/json" }));
    await expectRefused(await post(null, { raw: `logout_token=${"a".repeat(20_000)}` }));
    await expectRefused(await post("not-a-jwt"));
  });
});

describe("local mode", () => {
  it("answers 404 with no-store", async () => {
    process.env.AUTH_MODE = "local";
    resetEnvCache();
    try {
      const res = await post(tok(claims()));
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store");
    } finally {
      process.env.AUTH_MODE = "oidc";
      resetEnvCache();
    }
  });
});
