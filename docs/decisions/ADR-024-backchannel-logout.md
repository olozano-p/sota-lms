# ADR-024 · OIDC back-channel logout, relying-party side

**Date** 2026-10-31 · **Status** accepted · extends ADR-003 (OIDC relying party) and ADR-016 (person is the auth user)

## Decision

- **`POST /api/oidc/backchannel-logout`** receives the IdP's logout token
  ([OpenID Connect Back-Channel Logout 1.0](https://openid.net/specs/openid-connect-backchannel-1_0.html))
  in `AUTH_MODE=oidc`; in `local` mode it answers `404`. The IdP registers
  `backchannel_logout_uri` with `backchannel_logout_session_required: false`.
- **The token is verified with `node:crypto`** against the discovery document's `jwks_uri` and the
  algorithms it advertises (never `none`): issuer, audience, `iat`/`exp`, the logout event, no `nonce`,
  `sub` and `jti`; `exp` required and at most 10 minutes after `iat` (a far-future `exp` would pin
  its `jti` in memory); header `typ` absent or `logout+jwt` (case-insensitive, optional `application/`
  prefix). Discovery and JWKS fetches are throttled to one a minute, failures included. No JOSE dependency is added: `jose` is only a
  transitive dependency of better-auth, and the check is one signature over a known key set.
- **The effect is by subject, not by session.** SOTA does not track IdP session ids, so every
  `auth_session` of the person with that `external_iss` + `external_sub` is deleted, in one transaction
  with an `audit_log` row (`auth.backchannel_logout`, actor `oidc:backchannel`). A `sid`-only token is
  refused. An unknown subject is a `200` and writes nothing.
- **Replay protection is an in-memory `jti` map**, per process, kept until the token expires.

## Why

Without it a person who signs out at the IdP keeps a SOTA session for up to 12 hours (2 h idle). The
effect is idempotent, so a replay only signs the person out again; a shared store would be machinery for
no gain. `session.cookieCache` is off, so a deleted row ends the session on the next request.

## Consequences

- The IdP must reach the endpoint from its server (reverse proxy, allowlists).
- Re-proposing a persisted `jti` store or a `sid` mapping needs a case where per-process replay or
  all-sessions logout is not enough.
