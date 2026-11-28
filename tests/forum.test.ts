/**
 * The forum follows the course: a person reads and writes there only while they may open the
 * course; the general forum needs a session and the config switch. Moderation is the course's
 * teachers plus admins. A fixed thread (pinned and locked) is theirs to open, sorts first and
 * takes no replies from members.
 */
import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../src/db/index.ts";
import { runMigrations } from "../src/db/migrate.ts";
import {
  auditLog,
  course,
  courseTeacher,
  enrollment,
  forumPost,
  forumThread,
  person,
} from "../src/db/schema.ts";
import {
  loadThreadScope,
  requireForumAccess,
  type ForumCourse,
} from "../src/server/access/forum.ts";
import type { SessionUser } from "../src/server/auth/authz.ts";
import {
  createThreadCore,
  replyToThreadCore,
  updateThreadCore,
} from "../src/server/mutations/forum-core.ts";
import { threadPage } from "../src/server/queries/forum-core.ts";

type Role = "student" | "teacher" | "admin";

async function makePerson(sub: string, roles: Role[]): Promise<SessionUser> {
  const [p] = await db
    .insert(person)
    .values({
      externalSub: sub,
      email: `${sub}@example.invalid`,
      name: sub,
      roles,
      // A fresh sync stamp keeps `ensureFreshEnrollments` from trying to pull in tests.
      entitlementsSyncedAt: new Date(),
    })
    .returning();
  return {
    id: p!.id,
    sub,
    name: sub,
    email: p!.email,
    roles,
    locale: null,
    sessionId: "test",
  };
}

async function makeCourse(slug: string, forumEnabled: boolean): Promise<ForumCourse> {
  const [c] = await db
    .insert(course)
    .values({ slug, title: slug, language: "ca", status: "published", forumEnabled })
    .returning();
  return c!;
}

let open: ForumCourse;
let closed: ForumCourse;
let other: ForumCourse;
let student: SessionUser;
let lapsed: SessionUser;
let stranger: SessionUser;
let teacher: SessionUser;
let otherTeacher: SessionUser;
let admin: SessionUser;

beforeAll(async () => {
  await runMigrations();
  open = await makeCourse("open", true);
  closed = await makeCourse("closed", false);
  other = await makeCourse("other", true);
  student = await makePerson("student", ["student"]);
  lapsed = await makePerson("lapsed", ["student"]);
  stranger = await makePerson("stranger", ["student"]);
  teacher = await makePerson("teacher", ["teacher"]);
  otherTeacher = await makePerson("other-teacher", ["teacher"]);
  admin = await makePerson("admin", ["admin"]);
  await db.insert(enrollment).values([
    { personId: student.id, courseId: open.id, source: "manual" },
    { personId: student.id, courseId: closed.id, source: "manual" },
    // Past its window: the enrollment exists but no longer opens the course.
    {
      personId: lapsed.id,
      courseId: open.id,
      source: "webhook",
      externalId: "lapsed-1",
      validFrom: new Date("2020-01-01T00:00:00Z"),
      validUntil: new Date("2020-12-31T00:00:00Z"),
    },
  ]);
  await db.insert(courseTeacher).values([
    { courseId: open.id, personId: teacher.id },
    { courseId: other.id, personId: otherTeacher.id },
  ]);
});

const denied = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ status: 403 });

describe("course forum", () => {
  it("lets an enrolled student in, as a plain member", async () => {
    const a = await requireForumAccess(student, open);
    expect(a.moderator).toBe(false);
    expect(a.course?.id).toBe(open.id);
  });
  it("keeps people out who are not enrolled, or whose enrollment has lapsed", async () => {
    await denied(requireForumAccess(stranger, open));
    await denied(requireForumAccess(lapsed, open));
  });
  it("is closed for everyone while the toggle is off", async () => {
    await denied(requireForumAccess(student, closed));
    await denied(requireForumAccess(teacher, closed));
    await denied(requireForumAccess(admin, closed));
  });
  it("makes the course's teachers and admins moderators, other teachers strangers", async () => {
    expect((await requireForumAccess(teacher, open)).moderator).toBe(true);
    expect((await requireForumAccess(admin, open)).moderator).toBe(true);
    await denied(requireForumAccess(otherTeacher, open));
  });
});

describe("general forum", () => {
  it("is open to every session; teachers and admins moderate", async () => {
    expect((await requireForumAccess(stranger, null)).moderator).toBe(false);
    expect((await requireForumAccess(otherTeacher, null)).moderator).toBe(true);
    expect((await requireForumAccess(admin, null)).moderator).toBe(true);
  });
});

describe("fixed threads", () => {
  /** A course forum with the student enrolled and `teacher` teaching it. */
  async function forumWithMembers(slug: string): Promise<ForumCourse> {
    const c = await makeCourse(slug, true);
    await db.insert(enrollment).values({ personId: student.id, courseId: c.id, source: "manual" });
    await db.insert(courseTeacher).values({ courseId: c.id, personId: teacher.id });
    return c;
  }
  const create = async (user: SessionUser, c: ForumCourse, title: string, fixed = false) => {
    const access = await requireForumAccess(user, c);
    return db.transaction((tx) =>
      createThreadCore(tx, user, access, { title, bodyMd: `${title} body`, fixed }),
    );
  };
  const scope = async (user: SessionUser, threadId: string) => {
    const s = (await loadThreadScope(threadId))!;
    return { ...s, access: await requireForumAccess(user, s.course) };
  };
  const reply = async (user: SessionUser, threadId: string) => {
    const s = await scope(user, threadId);
    return db.transaction((tx) => replyToThreadCore(tx, user, s, { bodyMd: "a reply" }));
  };
  const patch = async (
    user: SessionUser,
    threadId: string,
    p: { pinned?: boolean; locked?: boolean },
  ) => {
    const s = await scope(user, threadId);
    return db.transaction((tx) => updateThreadCore(tx, user, s, p));
  };
  const threadRow = async (threadId: string) =>
    (await db.select().from(forumThread).where(eq(forumThread.id, threadId)))[0]!;

  let board: ForumCourse;
  beforeAll(async () => {
    board = await forumWithMembers("board");
  });

  it("only moderators may open one; a student's attempt writes nothing", async () => {
    await denied(create(student, board, "Not mine to pin", true));
    const rows = await db.select().from(forumThread).where(eq(forumThread.courseId, board.id));
    expect(rows).toHaveLength(0);
  });

  it("starts pinned and locked when a teacher or an admin opens it, with an audit row", async () => {
    for (const who of [teacher, admin]) {
      const { id } = await create(who, board, `Notice by ${who.name}`, true);
      const row = await threadRow(id);
      expect(row.pinnedAt).toBeInstanceOf(Date);
      expect(row.lockedAt).toBeInstanceOf(Date);
      const [log] = await db
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.action, "thread.create"), eq(auditLog.entityId, id)));
      expect(log?.diff).toMatchObject({ after: { pinnedAt: expect.any(String) } });
    }
  });

  it("lets a student open a plain thread but not pin or lock it; a teacher can, and undo it", async () => {
    const { id } = await create(student, board, "A question");
    expect((await threadRow(id)).pinnedAt).toBeNull();
    await denied(patch(student, id, { pinned: true }));
    await denied(patch(student, id, { locked: true }));
    await patch(teacher, id, { pinned: true, locked: true });
    expect(await threadRow(id)).toMatchObject({ pinnedAt: expect.any(Date) });
    await patch(teacher, id, { pinned: false, locked: false });
    expect(await threadRow(id)).toMatchObject({ pinnedAt: null, lockedAt: null });
  });

  it("refuses a student's reply and stores nothing; moderators may still post", async () => {
    const { id } = await create(teacher, board, "Read me first", true);
    await expect(reply(student, id)).rejects.toThrow("forum.error.locked");
    const posts = await db.select().from(forumPost).where(eq(forumPost.threadId, id));
    expect(posts).toHaveLength(1);
    await expect(reply(teacher, id)).resolves.toMatchObject({ id: expect.any(String) });
  });

  it("lists fixed threads first (latest pin on top), then the latest activity", async () => {
    const c = await forumWithMembers("notices");
    const older = await create(student, c, "Older question");
    const first = await create(teacher, c, "First notice", true);
    const second = await create(teacher, c, "Second notice", true);
    const fresh = await create(student, c, "Fresh question");
    // Explicit times, so the order does not hang on the clock between inserts.
    const at = (s: string) => new Date(s);
    await db
      .update(forumThread)
      .set({ pinnedAt: at("2026-01-02T00:00:00Z") })
      .where(eq(forumThread.id, second.id));
    await db
      .update(forumThread)
      .set({ pinnedAt: at("2026-01-01T00:00:00Z") })
      .where(eq(forumThread.id, first.id));
    await db
      .update(forumPost)
      .set({ createdAt: at("2026-03-01T00:00:00Z") })
      .where(eq(forumPost.threadId, fresh.id));
    await db
      .update(forumPost)
      .set({ createdAt: at("2026-02-01T00:00:00Z") })
      .where(eq(forumPost.threadId, older.id));
    const { total, rows } = await threadPage(db, c.id, { page: 1, pageSize: 10 });
    expect(total).toBe(4);
    expect(rows.map((r) => r.id)).toEqual([second.id, first.id, fresh.id, older.id]);
  });
});
