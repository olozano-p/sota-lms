/**
 * The thread listing behind `listThreads`, without the session: callers apply the forum gate.
 * Kept apart from the server function so tests can read the order the forum shows.
 */
import { and, desc, eq, ilike, isNull, sql } from "drizzle-orm";
import type { DbOrTx } from "~/db";
import { forumPost, forumThread } from "~/db/schema";

/**
 * One page of a forum's threads (`courseId` null: the general forum), pinned first (latest pin on
 * top), then the latest post; titles filtered by `q`. Ordering is computed, never stored (ADR-011).
 */
export async function threadPage(
  tx: DbOrTx,
  courseId: string | null,
  opts: { q?: string; page: number; pageSize: number },
) {
  const where = and(
    courseId ? eq(forumThread.courseId, courseId) : isNull(forumThread.courseId),
    opts.q ? ilike(forumThread.title, `%${opts.q.replace(/[%_\\]/g, "\\$&")}%`) : undefined,
  );
  const stats = tx
    .select({
      threadId: forumPost.threadId,
      replies: sql<number>`count(*) filter (where ${forumPost.deletedAt} is null) - 1`
        .mapWith(Number)
        .as("replies"),
      lastPostAt: sql<Date>`max(${forumPost.createdAt})`.as("last_post_at"),
    })
    .from(forumPost)
    .innerJoin(forumThread, eq(forumThread.id, forumPost.threadId))
    .where(where)
    .groupBy(forumPost.threadId)
    .as("stats");
  const lastActivity = sql`coalesce(${stats.lastPostAt}, ${forumThread.createdAt})`;

  const [[counted], rows] = await Promise.all([
    tx
      .select({ n: sql<number>`count(*)`.mapWith(Number) })
      .from(forumThread)
      .where(where),
    tx
      .select({
        id: forumThread.id,
        title: forumThread.title,
        authorPersonId: forumThread.authorPersonId,
        pinnedAt: forumThread.pinnedAt,
        lockedAt: forumThread.lockedAt,
        createdAt: forumThread.createdAt,
        replies: stats.replies,
        lastActivityAt: lastActivity.mapWith((v) => new Date(v as string)),
      })
      .from(forumThread)
      .leftJoin(stats, eq(stats.threadId, forumThread.id))
      .where(where)
      .orderBy(sql`${forumThread.pinnedAt} is null`, desc(forumThread.pinnedAt), desc(lastActivity))
      .limit(opts.pageSize)
      .offset((opts.page - 1) * opts.pageSize),
  ]);
  return { total: counted?.n ?? 0, rows };
}
