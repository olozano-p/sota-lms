# Status

## 2026-11-27 · Fixed forum threads and the support button

- **Fixed thread**: «New thread» offers moderators (the course's teachers and admins; in the general forum,
  teachers and admins) a «Pinned notice» box (ca «Fil fix», es «Hilo fijo») that opens the thread pinned and locked at once, a notice members
  cannot answer. No migration: `forum_thread.pinned_at` and `locked_at` already existed. The server refuses
  `fixed` from members (`createThreadCore`, 403) and members' replies to a locked thread (`mayReply`,
  `forum.error.locked`); moderators may still post in it and unpin, reopen or delete it as before. The thread
  shows one «Pinned notice» tag and, to members, a notice in place of the reply box.
- Thread creation, moderation flags and replies moved into `mutations/forum-core.ts`, and the listing query
  into `queries/forum-core.ts` (`threadPage`), so `tests/forum.test.ts` exercises them: the 403s, the refused
  reply and the order (fixed first, latest pin on top, then latest post).
- **Support button** (`components/shell/SupportBubble.tsx`, mounted by the `_authed` layout): when the theme
  sets `supportEmail`, a small «Technical support» button sits bottom right of every signed-in page (icon only
  below `sm`, clear of the safe-area insets) and opens a native popover with one line of help, the address and
  a `mailto:` whose subject is «Technical support — {name}» and whose body ends with the page address.

## 2026-10-31 · OIDC back-channel logout (ADR-024)

- **`POST /api/oidc/backchannel-logout`** (`oidc` mode; `404` otherwise): verifies the IdP's logout token
  (`server/auth/backchannel-logout.ts`: JWKS from discovery with rotation, `iss`, `aud`, `iat`/`exp`, event,
  no `nonce`, `sub`, `jti` replay store per process; `node:crypto`, no new dependency) and ends every session
  of the person by `external_iss` + `external_sub` (`mutations/backchannel-logout-core.ts`, audit
  `auth.backchannel_logout`, actor `oidc:backchannel`). `sid`-only tokens are refused. Rate limit
  `/api/oidc/` 60/min; body capped at 16 KiB. Wiring: `docs/idp-integration.md` «Back-channel logout».
- `tests/backchannel-logout.test.ts`.

## 2026-10-31 · «My courses» link target (`myCoursesUrl`)

- **`theme.json` `myCoursesUrl`** (`src/theme/schema.ts`, default `null`): a string or a per-language object, validated as
  `href`, resolved by `publicTheme()` with `localize()` (reader's language, `defaultLocale`, any entry) and exposed as
  `ThemeBrand.myCoursesUrl`. When set, every «My courses» link goes there instead of `/courses`: the header tag, the
  «← My courses» tag and the breadcrumbs (`components/shell/MyCoursesLink.tsx`, `Crumb.href`). Redirects to `/courses`
  and the not-found link are unchanged.

## 2026-10-17 · Progress import from another LMS (ADR-023)

- **`pnpm sota import-progress <file.jsonl> [--dry-run]`** (`scripts/progress.ts`, `docs/progress-import.md`):
  `sota-progress/v1` JSON Lines (`src/lib/progress-file.ts`, zod strict, every line validated first), one learner
  and course per line. `mutations/progress-import-core.ts`: learner by `sub` under `OIDC_ISSUER`, else the sub
  placeholder, else by email (taking the `sub`), else a new placeholder in `oidc` mode through
  `insertPlaceholderPerson` (now shared with the service API); completions inserted or upgraded from started,
  a completed row never rewritten (conditional upsert); unknown course/chapter/lesson skipped and listed; no
  enrollments; one transaction, `--dry-run` rolls back; `progress.import` audit rows, actor `cli:import`.
- `adoptSubPlaceholder` moves `lesson_progress` too (completed, then the earlier completion, wins).
- `tests/progress-import.test.ts`: strict parsing with line numbers, placeholder creation and idempotent re-run,
  no downgrade or re-dating, upgrade of a started row, skips, dry run, email match and conflict, local mode,
  progress moved by the merge.

## 2026-10-17 · Panel design for the student interface

- **Look** (`src/theme/default/theme.json`, `src/styles.css`, `docs/DESIGN.md`): off-white paper, white panels, a
  new optional `tint` colour (the sand of buttons, tags and course cards), Newsreader and DM Sans, a `label`
  utility for every uppercase label, radii 0.5 / 1 rem. Primitives restyled in place (`Button` default is the
  tint button, `link` the underlined label; `Badge` is the Figma tag with status dots). Dark mode derived as before.
- **My courses**: cover cards in «In progress» and «Finished» (every lesson done; `courseState`,
  `chapterPosition` in `src/lib/progress.ts`); covers are images uploaded in the course settings, served by
  `/api/files` to whoever has the course among their courses (`enrolledCourses`).
- **Course frame**: the lesson route is now a child of the course layout, so the syllabus panel (collapsible
  chapters, release dates from `chapterRelease`) sits beside the course page, every lesson and the course forum.
  The lesson opens with its video, then labels and summary; files, audios and activities are labelled lists;
  the fixed bottom bar became inline actions.
- Slot props grew (`CourseCard`: cover, state, position; `LessonLayout`: meta, media); `docs/theming.md` updated.

## 2026-10-01 · Phase 5 — hardening, observability, content export/import, release (1.0.0)

- **Rate limits** (`src/server/security.ts`, `tests/rate-limit.test.ts`): the test enumerates the real
  better-auth endpoints and checks each credential, mail and recovery one is in the strict bucket. Gaps found
  and closed: `verify-password`, change-password/email, set-password, delete-user, verify-email (strict);
  `/api/webhooks/` (60/min) and `/_serverFn/` (600/min, which carried invitation and bulk enrollment) had only
  the generic bucket; health probes got a bucket of their own. Percent-encoded and doubled-slash paths do not
  reach better-auth's handlers (checked), so prefix matching on the raw path is enough. New per-address throttle on account mail (5 of a kind and 12 in all per hour,
  `enqueueAccountMail` returns false; a refused re-invite no longer replaces the pending link; the magic-link endpoint answers as usual and sends nothing; an invitation
  records `mailQueued: false`). Table in `docs/configuration.md`.
- **Audit of every enrollment write** (`src/server/audit.ts`, `docs/audit-log.md`, `tests/enrollment-audit.test.ts`):
  the pull, the webhook and the login sync wrote none; the claims sync only counts. Now each path appends a row with
  per-row before/after (`sync:webhook|pull|claims`, service API, manual grant/revoke, bulk list, cohort enrollment,
  placement, removal, cohort deletion, placeholder merge, seed), capped at 100 changes with `total`/`truncated`.
  A sync that changes only the person (created, sub adopted, roles) is audited too; a repeat writes nothing. Found on the way and fixed: a sync without `valid_from` reset the stored start on
  every run (it now keeps it), and the webhook applied its writes outside a transaction.
- **`pnpm sota export|import`** (ADR-021, `docs/content-export-import.md`): versioned JSON (`sota-content/v1`, zod) plus
  `media/` in a plain directory. No ids in the bundle (slugs, local keys, media ids, `sota-media:` tokens in Markdown);
  idempotent by slug/`external_ref`, never deletes, leaves quizzes with attempts alone, validates and checks sha256 and
  upload limits first, one transaction, `--dry-run` rolls it back, one `content.import` audit row per changed course,
  media through `StorageProvider` (new `getObject`). `tests/content-bundle.test.ts`: export from one PGlite, import into
  another, the second export equals the first, plus idempotency, dry run, atomicity, validation, symlink and traversal.
  Exercised with the CLI against real Postgres 16 and inside the built image.
- **Observability** (`docs/observability.md`): `src/lib/log.ts` (JSON lines, `LOG_LEVEL`, key redaction and text
  scrubbing), request log with id/method/path/status/duration and no query, address or header
  (`src/server/request-log.ts`, `X-Request-Id`), `console.*` gone from server code and unattended scripts. `/api/health`
  keeps `db: "ok"` and adds `version` and `dbLatencyMs`; 503 when the database fails or takes over 3 s.
- **Backup and restore** (`docs/backup-restore.md`): the commands were run against a scratch Postgres 16 and a scratch
  volume: dump, restore, row counts, migrations, a content export from the restored database equal to the original,
  tar of the uploads volume with owner preserved.
- **Release**: `.github/workflows/release.yml` (tag `vX.Y.Z` -> the whole CI via `workflow_call` -> tag equals
  `package.json` version -> build, boot against Postgres, publish `ghcr.io/<owner>/sota` for amd64 and arm64 with tags
  `X.Y.Z`, `X.Y`, `X`, `latest`). The image now defaults `STORAGE_DIR`. Built locally with `docker build` and booted per
  `docs/deploying.md` on an empty Postgres (admin, sign-in, `/courses`, `/admin`, export, import).
- **1.0.0**: `package.json`, `CHANGELOG.md`, README (what it is, quickstart, auth modes, theming, integration, forum,
  licence), `docs/audit.md` closed with its deliberate deviations, CLAUDE.md brought in line with the code.
  `tests/repo-hygiene.test.ts` now checks that every environment variable is in `docs/configuration.md`, `.env.example`
  covers the schema, no deployment-specific name is in the tree, the plain-Node modules load under `node`, and the
  release workflow's shape.
- Not done / left: the release workflow and the CI `e2e` job were not run on GitHub (YAML parsed, steps reproduced
  locally, the tag/version/main checks and the multi-arch build were not); the Playwright suites were not run in this phase
  (their ports belong to a running dev stack); no UI shows `mailQueued` or the audit detail yet (the admin audit page
  prints the JSON); import covers no cohort members, teachers or forum content by design; deleted content is never
  removed by an import; quiz and assignment matching is by title; nothing removes the `ENTITLEMENTS_WEBHOOK_SECRET`
  alias; logs have no rotation of their own (Docker's driver does it).

## 2026-10-01 · Phase 4 — service API, OpenAPI, integration guide (ADR-020)

- **Service API `/api/v1`** (`src/server/api/v1/`, thin catch-all route `src/routes/api/v1/$.ts`):
  `PUT`/`DELETE /enrollments/{external_id}`, `GET /users/{sub}/progress`, `GET /courses`,
  `GET /health` (also `/api/health`), `GET /openapi.json`. Bearer `API_SERVICE_TOKEN` (constant-time; empty
  = 404 everywhere but health); `WEBHOOK_HMAC_SECRET`, when set, makes `X-Timestamp` + `X-Signature` over
  `ts.METHOD.path.body` mandatory (5-minute window). Writes are `service-enrollments-core.ts` (webhook rows
  only, audited as `service:api`); rate limit 300/min in `src/start.ts` via `security.ts`.
- **Naming:** `WEBHOOK_HMAC_SECRET` signs both push channels; `ENTITLEMENTS_WEBHOOK_SECRET` is a deprecated
  alias (boot warning); `ENTITLEMENT_CLAIM`, `ENTITLEMENTS_PULL_*` unchanged. `.env.example`, compose,
  `docs/configuration.md` updated.
- **Placeholders:** oidc mode creates a person by email (adopted by account linking) or by sub alone
  (`u-<hash>@placeholder.invalid`, opted out of mail); `adoptSubPlaceholder` merges it into the person who
  signs in with that sub. Local mode: unknown user is a 404. A revoked row is renewed under a new
  `external_id` instead of colliding.
- **OpenAPI** is generated from the route zod schemas (`z.toJSONSchema`); `tests/openapi.test.ts` asserts
  registry and document list the same operations, 405 `Allow` equals the documented methods, every `$ref`
  resolves, and `tests/service-api.test.ts` validates each response against its schema.
- **Tests:** `tests/service-api.test.ts` (token, signature incl. stale/bad/wrong path, idempotent PUT,
  reactivation, concurrency, unknown course, placeholders, manual/claims untouched, progress, view),
  `tests/service-api-oidc.test.ts` (exit: push for a sub that never signed in, sign in through the fake IdP,
  course opens, DELETE closes it), `tests/e2e/service-api.spec.ts` (same against `dev/mock-idp` in the
  compose stack, run by the CI `e2e` job; the mock gained `mock-service-learner`). The fake IdP moved to
  `tests/helpers/fake-idp.ts`.
- **Admin visibility:** the person page already listed non-manual rows read-only with source and
  `external_id`; the course _Enrollments_ tab now has a read-only table with origin, `external_id`, cohort,
  status, window and a "has not signed in yet" mark.
- Docs: `docs/integration.md` (OIDC registration, claims, curl and Node examples, signature, replay,
  idempotency), ADR-020, `docs/entitlements-contract.md`, `docs/idp-integration.md`, `docs/spec.md`, `CLAUDE.md`.
- Not done / left: no nonce store (replay inside 5 minutes, ADR-020); the complete-set channels and the API
  must not serve the same people (the former revokes the latter's rows); `GET /users/{sub}/progress` is
  keyed by `sub` only; no pagination on `GET /courses`; the `ENTITLEMENTS_WEBHOOK_SECRET` alias has no
  removal date; the legacy webhook and pull write no audit row; the API was exercised with curl against the
  production build and real Postgres, the CI `e2e` job itself was not run on GitHub.

## 2026-10-01 · Phase 3 — theming (ADR-019) and Phase 2 cleanups

- **Cleanups.** Enrollment email lookup is case-insensitive (`lower(person.email)`); `isUnchanged`
  also compares `validFrom`; the "N release dates" and outcome labels are neutral wording in ca/es/en;
  migration `0005` adds `quiz_kind_chk`; `compose.yml` takes `SOTA_IMAGE` with the placeholder default
  `ghcr.io/OWNER/sota:latest` (docs/deploying.md) and nothing in the repo names a person or deployment
  (the footer link default is gone: `projectUrl` is a theme field, null by default).
- **Theme directory** (`THEME_DIR`, default `./theme`, layered over `src/theme/default/`): `theme.json`
  (zod, strict, CSS-safe grammars), `custom.css` last, `messages/*.json` deep-merged over the typed
  catalogues, `emails/*.html` (`layout.html` or per kind, `{{name}}` escaped / `{{{lines}}}`), `assets/`
  at `/theme/assets/*` (segment grammar, realpath containment, type allow-list, nosniff, sandboxed
  SVG), `slots/<Name>.tsx` for seven slots. Boot (`serve.mjs`), `vite dev|build` and
  `pnpm sota validate-theme [dir] [--strict]` fail with every problem listed; `validate-config` summarises it.
- **Slots are compiled in** by a Vite plugin (virtual module, theme file else default); everything else
  is runtime. Trade-off and rejected alternatives: ADR-019. The image carries the theme it was built
  with as `/app/theme` (`--build-arg THEME_DIR`); a bind mount replaces all but the slots.
- **Brand left `lms.config.ts`** (`brand`, `contactEmail`, `locales.default` are rejected with a pointer
  to `theme.json`). `src/styles.css` holds no raw colours or font stacks; tokens (colour, font, radius,
  `--spacing`, content width, prose measure) come from `theme.css`; Tailwind maps to them; derived
  tokens (card, border, muted...) follow ink and paper unless the theme sets them.
- **Examples** `examples/themes/ledger` and `terminal` (different fonts, palette, radii, widths, Header
  slot, messages, mail layout); `src/theme/examples.test.ts` loads both and asserts every token family differs;
  CI validates both with `--strict`. Screenshots of default, ledger and terminal (landing, login,
  courses, course, lesson, lesson dark) were taken and look radically different.
- Docs: `docs/theming.md` (every field, every slot contract), `docs/configuration.md`, `docs/DESIGN.md`, `CLAUDE.md`.
- Not done / left: signing in under `vite dev` returns 500 (`withClientIp` in `src/server/client-ip.ts`
  hits a private-field error with `new Request`; pre-existing, found by the screenshot run; production
  build signs in fine); `pnpm e2e` and the Docker image build were not run; mobile widths, the assets
  route against a real file in a browser, contrast of every example's derived muted text and the
  Spanish/Catalan message overrides were not checked visually; messages cannot add keys, only reword;
  a theme that sets an optional derived token in one mode only gets a warning, not an error.

## 2026-10-01 · Phase 1 exit and Phase 2 — enrollment tools, drip rule, deploy walkthrough (ADR-018)

- **Manual enrollment** (`mutations/enrollments.ts` + `enrollments-core.ts`): one address or a pasted
  list (course tab _Enrollments_, cohort page), and "enroll the whole cohort". Local mode invites
  unknown addresses; oidc mode inserts a placeholder person with null `external_sub`, adopted by email
  at first sign-in (tested against the in-process fake IdP). Authorised by `requireCourseTeacher`,
  audited per call.
- **Drip generator** (`lib/drip.ts`, `cohorts-core.ts`, cohort page panel): writes chapter-level
  `cohort_release` rows from a start date, N chapters every D days, in the deployment time zone;
  replaces earlier chapter releases after confirmation.
- **Assignments, quizzes, review** verified, not rebuilt: text/file/both submissions with resubmit,
  reviewer note + `reviewed_at`/`reviewed_by`, review list now filterable by cohort. Quiz kind is
  `form | self_check` (migration 0004); a form stores no score.
- **Locale order** kept as in CLAUDE.md and now a tested pure function (`lib/locale-resolve.ts`);
  the person's stored locale is the IdP-claim step. Every UI string goes through the typed catalogues.
- **`pnpm sota`** (`scripts/sota.ts`): migrate, seed, create-admin, validate-config;
  validate-theme exits 2 "not implemented" until Phase 3. The image runs it.
- **Deployment**: root `compose.yml` (image + Postgres), dev stack moved to `compose.dev.yml`,
  `docs/deploying.md` followed on an empty database with only `compose.yml` and a `.env`: admin via the
  CLI, course created, learner invited by enrollment, accepted, finished the lesson (100%).
- **Defects found while doing so, fixed**: `/admin` and the new enrollments page crashed in the
  browser ("Buffer is not defined": server code reachable from the client through plain exports in
  mutation files, now `*-core.ts`); better-auth's limiter used one shared bucket for all clients
  (now keyed on the trusted client address); the image lacked `src/server/auth` for `create-admin`.
- Integration test for the phase exit: `tests/cohort-journey.test.ts` (three learners, weekly drip on
  a faked clock, a reviewed assignment, a self-check, 100% progress).
- Not done / left: the image is not published (no release workflow; build it locally, see
  `docs/deploying.md`); `/app/theme` is only a reserved mount; server error messages from mutations
  are English strings (the UI shows a generic or the raw text); no per-teacher cap on invitation mail;
  `pass_threshold` is still stored though nothing gates on it; the interactive password prompt of
  `create-admin` was not exercised inside the container (the `ADMIN_PASSWORD` path was).

## 2026-10-01 · Phase 1 — two auth modes with better-auth (ADR-013, ADR-016, ADR-017)

- `AUTH_MODE=local|oidc`, validated at boot with Zod (`src/config/env.ts`, `docs/configuration.md`
  lists every variable; `.env.example` updated). The own session/OIDC code (`oidc.ts`, `login.ts`,
  HMAC cookie, `session` table) is gone; better-auth sessions serve both modes (`src/server/auth/auth.ts`).
- Migration `0003` (hand-adjusted before it was applied): `person` is the better-auth user
  (`idp_sub` renamed to nullable `external_sub`, `external_iss`, `email_verified`, unique email),
  new `auth_session`, `auth_account`, `auth_verification`, `invitation`; `course.external_ref` and
  `cohort.external_ref` (unique, nullable); `notification.to_email` with nullable `person_id`.
  The old `session` table is dropped (everyone signs in again).
- Local mode: email + password (confirmation required), magic link, admin invitations (7-day one-time
  link, `mutations/people.ts`), `ALLOW_SIGNUP`, first sign-up becomes admin until one exists,
  `pnpm create-admin`. Account mail uses the notification queue and is flushed at once.
- OIDC mode: generic OIDC client against `OIDC_ISSUER` (verified ID token, PKCE, nonce), person keyed by
  issuer + sub and refreshed each sign-in, roles from `OIDC_ROLES_CLAIM` (`learner`/`instructor`
  accepted as aliases of `student`/`teacher`), `ENTITLEMENT_CLAIM` reconciles `claims` enrollments
  (`access/claims.ts`), pull/webhook channel unchanged apart from resolving courses and cohorts by
  slug or `external_ref`, break-glass admin, RP-initiated logout from discovery. No local login,
  signup, magic link or invitation endpoint exists in this mode.
- Rate limits for credential, magic-link, recovery and invitation endpoints (`src/start.ts` middleware).
- Tests: `tests/auth-local.test.ts`, `tests/auth-oidc.test.ts` (in-process fake IdP), env, claims,
  rate limit, webhook adoption and `external_ref`.
- Not done / left: per-address throttling of magic-link mail; the "one chapter per week" drip rule;
  the person column `entitlements_synced_at` keeps its name; the first-admin rule has a race between
  two simultaneous first sign-ups (use `pnpm create-admin`); an IdP that is down when the server
  boots makes OIDC sign-in fail until it is reachable again (retried per request, not a restart).

## 2026-10-01 · Phase 1 — `enrollment` replaces `entitlement` (ADR-014)

- Migration `0002` creates `enrollment` and drops `entitlement` (test data, no copy). Access is
  `canSeeLesson()` over enrollments: `active` and inside `valid_from..valid_until`, cohort drip as
  before. `all_courses`, `accessRules` and `delayed_after_course_end` are removed from rules,
  config schema, `lms.config.ts` and the lock reasons (now: not enrolled, expired, not yet released).
- The sync (`access/enrollments.ts`, payload `enrollments/v1`, same webhook URL and `ENTITLEMENTS_*`
  variables) reconciles only `webhook` rows by `external_id`; rows no longer listed are `revoked`.
  Admin grants are `manual` rows (`mutations/enrollments.ts`); adding a student to a cohort enrolls them.
- Admin people page shows non-manual rows read-only with source and `external_id`.
- Left for later: nothing writes `claims` rows yet (login sync uses the pull channel); the person
  column `entitlements_synced_at` keeps its name; the generated "one chapter per week" drip rule is
  not built.

## 2026-10-01 · Phase 0 — audit and decisions

- `docs/audit.md` compares the repo with the brief. Skeleton items (strict TS, Drizzle migrations,
  Dockerfile, compose, CI, env config) already existed.
- ADR-013 (auth modes), ADR-014 (enrollment); the brief adopted, its deviations listed in `docs/audit.md`.
- Next: Phase 1 — start with the `enrollment` migration and the better-auth integration.
