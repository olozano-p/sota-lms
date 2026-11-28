/**
 * Thread and reply writes behind `forum.ts`. Kept apart from the server functions so that nothing
 * server-only is reachable from the client bundle through a plain export; callers resolve the forum
 * gate (`requireForumAccess`) and own the transaction (CLAUDE.md invariants).
 */
import { and, eq, isNull } from "drizzle-orm";
import type { DbOrTx } from "~/db";
import { courseTeacher, forumPost, forumThread } from "~/db/schema";
import { env } from "~/config/env";
import { mayReply, participants } from "~/lib/forum";
import { audit } from "~/server/audit";
import { enqueue } from "~/server/services/notifications";
import { AuthorizationError, type SessionUser } from "~/server/auth/authz";
import type { ForumAccess, ForumCourse } from "~/server/access/forum";

type Actor = Pick<SessionUser, "id" | "name">;
type Thread = typeof forumThread.$inferSelect;

/** Absolute link to a post, in the course forum or the general one. */
function postUrl(c: ForumCourse | null, threadId: string, postId: string): string {
  const base = c ? `${env.appUrl}/courses/${c.slug}/forum` : `${env.appUrl}/forum`;
  return `${base}/${threadId}#post-${postId}`;
}

/**
 * Opens a thread with its first post. `fixed` makes it a notice: pinned on top and locked to
 * replies from the start, which only moderators may do.
 */
export async function createThreadCore(
  tx: DbOrTx,
  actor: Actor,
  access: ForumAccess,
  input: { title: string; bodyMd: string; fixed?: boolean },
): Promise<{ id: string }> {
  if (input.fixed && !access.moderator) throw new AuthorizationError(403);
  const c = access.course;
  const now = input.fixed ? new Date() : null;
  const [thread] = await tx
    .insert(forumThread)
    .values({
      courseId: c?.id ?? null,
      authorPersonId: actor.id,
      title: input.title,
      pinnedAt: now,
      lockedAt: now,
    })
    .returning();
  const [post] = await tx
    .insert(forumPost)
    .values({ threadId: thread!.id, authorPersonId: actor.id, bodyMd: input.bodyMd })
    .returning();
  await audit(tx, {
    actorId: actor.id,
    action: "thread.create",
    entity: "forum_thread",
    entityId: thread!.id,
    after: {
      courseId: c?.id ?? null,
      title: input.title,
      openingPostId: post!.id,
      pinnedAt: thread!.pinnedAt,
      lockedAt: thread!.lockedAt,
    },
  });
  // The course's teachers hear about new threads in the daily digest.
  if (c) {
    const teachers = await tx
      .select({ personId: courseTeacher.personId })
      .from(courseTeacher)
      .where(eq(courseTeacher.courseId, c.id));
    for (const personId of participants(
      teachers.map((r) => r.personId),
      actor.id,
    )) {
      await enqueue(tx, personId, "forum_thread", {
        courseTitle: c.title,
        subject: input.title,
        detail: actor.name,
        url: postUrl(c, thread!.id, post!.id),
      });
    }
  }
  return { id: thread!.id };
}

/** Renames (author or moderator) and pins or locks (moderators only) a thread. */
export async function updateThreadCore(
  tx: DbOrTx,
  actor: Actor,
  scope: { thread: Thread; access: ForumAccess },
  patch: { title?: string; pinned?: boolean; locked?: boolean },
): Promise<{ ok: true }> {
  const { thread, access } = scope;
  const { title, pinned, locked } = patch;
  if (title === undefined && pinned === undefined && locked === undefined) return { ok: true };
  if (title !== undefined && !access.moderator && thread.authorPersonId !== actor.id)
    throw new AuthorizationError(403);
  if ((pinned !== undefined || locked !== undefined) && !access.moderator)
    throw new AuthorizationError(403);
  const [after] = await tx
    .update(forumThread)
    .set({
      ...(title !== undefined ? { title } : {}),
      ...(pinned !== undefined ? { pinnedAt: pinned ? new Date() : null } : {}),
      ...(locked !== undefined ? { lockedAt: locked ? new Date() : null } : {}),
    })
    .where(eq(forumThread.id, thread.id))
    .returning();
  await audit(tx, {
    actorId: actor.id,
    action: "thread.update",
    entity: "forum_thread",
    entityId: thread.id,
    before: { title: thread.title, pinnedAt: thread.pinnedAt, lockedAt: thread.lockedAt },
    after: { title: after!.title, pinnedAt: after!.pinnedAt, lockedAt: after!.lockedAt },
  });
  return { ok: true };
}

/** Adds a reply, optionally citing an earlier live post of the same thread. */
export async function replyToThreadCore(
  tx: DbOrTx,
  actor: Actor,
  scope: { thread: Thread; course: ForumCourse | null; access: ForumAccess },
  input: { bodyMd: string; replyToPostId?: string | null },
): Promise<{ id: string }> {
  const { thread, course: c, access } = scope;
  if (!mayReply(thread, access.moderator)) throw new Error("forum.error.locked");
  if (input.replyToPostId) {
    const [cited] = await tx
      .select({ id: forumPost.id, deletedAt: forumPost.deletedAt })
      .from(forumPost)
      .where(and(eq(forumPost.id, input.replyToPostId), eq(forumPost.threadId, thread.id)))
      .limit(1);
    if (!cited || cited.deletedAt) throw new Error("forum.error.citedMissing");
  }
  const [post] = await tx
    .insert(forumPost)
    .values({
      threadId: thread.id,
      authorPersonId: actor.id,
      bodyMd: input.bodyMd,
      replyToPostId: input.replyToPostId ?? null,
    })
    .returning();
  await audit(tx, {
    actorId: actor.id,
    action: "post.create",
    entity: "forum_post",
    entityId: post!.id,
    after: { threadId: thread.id, replyToPostId: input.replyToPostId ?? null },
  });
  // Everyone who wrote in the thread so far hears about the reply in the daily digest.
  const earlier = await tx
    .select({ authorPersonId: forumPost.authorPersonId })
    .from(forumPost)
    .where(and(eq(forumPost.threadId, thread.id), isNull(forumPost.deletedAt)));
  for (const personId of participants(
    [thread.authorPersonId, ...earlier.map((r) => r.authorPersonId)],
    actor.id,
  )) {
    await enqueue(tx, personId, "forum_reply", {
      courseTitle: c?.title ?? "",
      subject: thread.title,
      detail: actor.name,
      url: postUrl(c, thread.id, post!.id),
    });
  }
  return { id: post!.id };
}
