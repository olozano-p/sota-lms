/**
 * Forum writes: threads, posts, reactions, moderation and post images. Every function starts with
 * the forum access gate and appends an audit row inside its transaction (CLAUDE.md invariants).
 */
import { createServerFn } from "@tanstack/react-start";
import { and, asc, eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { z } from "zod";
import { db } from "~/db";
import { FORUM_REACTIONS, file, forumPost, forumReaction, forumThread } from "~/db/schema";
import { lmsConfig } from "~/config";
import { forumFileKey, forumScopeFromFileKey, nextReaction } from "~/lib/forum";
import { audit } from "~/server/audit";
import { AuthorizationError, requireUser, type SessionUser } from "~/server/auth/authz";
import {
  loadForumCourse,
  loadThreadScope,
  requireForumAccess,
  requireForumFileAccess,
  type ForumAccess,
} from "~/server/access/forum";
import { createThreadCore, replyToThreadCore, updateThreadCore } from "./forum-core";
import { headObject, signedPutUrl } from "~/server/services/storage";

const id = z.string().uuid();

const title = z.string().trim().min(3).max(200);
const bodyMd = z.string().trim().min(1).max(100_000);

/** Loads the thread, resolves its forum and applies the gate; 403 when either fails. */
async function threadAccess(user: SessionUser, threadId: string) {
  const scope = await loadThreadScope(threadId);
  if (!scope) throw new AuthorizationError(403);
  const access = await requireForumAccess(user, scope.course);
  return { ...scope, access };
}

async function postAccess(user: SessionUser, postId: string) {
  const [post] = await db.select().from(forumPost).where(eq(forumPost.id, postId)).limit(1);
  if (!post) throw new AuthorizationError(403);
  const rest = await threadAccess(user, post.threadId);
  const [opening] = await db
    .select({ id: forumPost.id })
    .from(forumPost)
    .where(eq(forumPost.threadId, post.threadId))
    .orderBy(asc(forumPost.createdAt))
    .limit(1);
  return { post, isOpening: opening?.id === post.id, ...rest };
}

const mayEdit = (access: ForumAccess, authorId: string | null, user: SessionUser) =>
  access.moderator || authorId === user.id;

// ---------- Threads ----------

export const createThread = createServerFn({ method: "POST" })
  .validator(
    z.object({
      courseSlug: z.string().nullable(),
      title,
      bodyMd,
      /** Pinned and locked from the start (moderators only). */
      fixed: z.boolean().optional(),
    }),
  )
  .handler(async ({ data }) => {
    const user = await requireUser();
    const c = data.courseSlug ? await loadForumCourse(data.courseSlug) : null;
    if (data.courseSlug && !c) throw new AuthorizationError(403);
    const access = await requireForumAccess(user, c);
    return db.transaction((tx) => createThreadCore(tx, user, access, data));
  });

export const updateThread = createServerFn({ method: "POST" })
  .validator(
    z.object({
      threadId: id,
      patch: z.object({ title, pinned: z.boolean(), locked: z.boolean() }).partial(),
    }),
  )
  .handler(async ({ data }) => {
    const user = await requireUser();
    const scope = await threadAccess(user, data.threadId);
    return db.transaction((tx) => updateThreadCore(tx, user, scope, data.patch));
  });

export const deleteThread = createServerFn({ method: "POST" })
  .validator(z.object({ threadId: id }))
  .handler(async ({ data }) => {
    const user = await requireUser();
    const { thread, access } = await threadAccess(user, data.threadId);
    if (!access.moderator) throw new AuthorizationError(403);
    return db.transaction(async (tx) => {
      await tx.delete(forumThread).where(eq(forumThread.id, thread.id));
      await audit(tx, {
        actorId: user.id,
        action: "thread.delete",
        entity: "forum_thread",
        entityId: thread.id,
        before: thread,
      });
      return { ok: true as const };
    });
  });

// ---------- Posts ----------

export const replyToThread = createServerFn({ method: "POST" })
  .validator(z.object({ threadId: id, bodyMd, replyToPostId: id.nullable().optional() }))
  .handler(async ({ data }) => {
    const user = await requireUser();
    const scope = await threadAccess(user, data.threadId);
    return db.transaction((tx) => replyToThreadCore(tx, user, scope, data));
  });

export const updatePost = createServerFn({ method: "POST" })
  .validator(z.object({ postId: id, bodyMd }))
  .handler(async ({ data }) => {
    const user = await requireUser();
    const { post, access } = await postAccess(user, data.postId);
    if (post.deletedAt || !mayEdit(access, post.authorPersonId, user))
      throw new AuthorizationError(403);
    return db.transaction(async (tx) => {
      await tx
        .update(forumPost)
        .set({ bodyMd: data.bodyMd, editedAt: new Date() })
        .where(eq(forumPost.id, post.id));
      await audit(tx, {
        actorId: user.id,
        action: "post.update",
        entity: "forum_post",
        entityId: post.id,
        before: { bodyMd: post.bodyMd },
        after: { bodyMd: data.bodyMd },
      });
      return { ok: true as const };
    });
  });

/** Soft delete: the slot stays so replies that cite it keep their context. */
export const deletePost = createServerFn({ method: "POST" })
  .validator(z.object({ postId: id }))
  .handler(async ({ data }) => {
    const user = await requireUser();
    const { post, access, isOpening } = await postAccess(user, data.postId);
    if (post.deletedAt || !mayEdit(access, post.authorPersonId, user))
      throw new AuthorizationError(403);
    if (isOpening) throw new Error("forum.error.openingPost");
    return db.transaction(async (tx) => {
      await tx
        .update(forumPost)
        .set({ bodyMd: "", deletedAt: new Date() })
        .where(eq(forumPost.id, post.id));
      await audit(tx, {
        actorId: user.id,
        action: "post.delete",
        entity: "forum_post",
        entityId: post.id,
        before: { bodyMd: post.bodyMd, authorPersonId: post.authorPersonId },
      });
      return { ok: true as const };
    });
  });

export const reactToPost = createServerFn({ method: "POST" })
  .validator(z.object({ postId: id, value: z.enum(FORUM_REACTIONS).nullable() }))
  .handler(async ({ data }) => {
    const user = await requireUser();
    const { post } = await postAccess(user, data.postId);
    if (post.deletedAt) throw new Error("forum.error.deleted");
    if (post.authorPersonId === user.id) throw new Error("forum.error.ownPost");
    return db.transaction(async (tx) => {
      const [current] = await tx
        .select({ value: forumReaction.value })
        .from(forumReaction)
        .where(and(eq(forumReaction.postId, post.id), eq(forumReaction.personId, user.id)))
        .limit(1);
      const next = nextReaction(current?.value ?? null, data.value);
      if (next === null) {
        await tx
          .delete(forumReaction)
          .where(and(eq(forumReaction.postId, post.id), eq(forumReaction.personId, user.id)));
      } else {
        await tx
          .insert(forumReaction)
          .values({ postId: post.id, personId: user.id, value: next })
          .onConflictDoUpdate({
            target: [forumReaction.postId, forumReaction.personId],
            set: { value: next, createdAt: new Date() },
          });
      }
      await audit(tx, {
        actorId: user.id,
        action: "post.react",
        entity: "forum_post",
        entityId: post.id,
        before: { value: current?.value ?? null },
        after: { value: next },
      });
      const [counts] = await tx
        .select({
          likes: sql<number>`count(*) filter (where ${forumReaction.value} = 'like')`.mapWith(
            Number,
          ),
          dislikes: sql<number>`count(*) filter (where ${forumReaction.value} = 'dislike')`.mapWith(
            Number,
          ),
        })
        .from(forumReaction)
        .where(eq(forumReaction.postId, post.id));
      return { myReaction: next, likes: counts?.likes ?? 0, dislikes: counts?.dislikes ?? 0 };
    });
  });

// ---------- Images in posts ----------

const isImage = (mime: string) =>
  mime.startsWith("image/") && lmsConfig.uploads.allowedMime.includes(mime);

export const requestForumUpload = createServerFn({ method: "POST" })
  .validator(
    z.object({
      courseSlug: z.string().nullable(),
      filename: z.string().min(1).max(255),
      mime: z.string().min(1),
      size: z.number().int().positive(),
    }),
  )
  .handler(async ({ data }) => {
    const user = await requireUser();
    const c = data.courseSlug ? await loadForumCourse(data.courseSlug) : null;
    if (data.courseSlug && !c) throw new AuthorizationError(403);
    await requireForumAccess(user, c);
    if (!isImage(data.mime)) throw new Error("forum.error.imageType");
    if (data.size > lmsConfig.forum.imageMaxBytes) throw new Error("forum.error.imageTooLarge");
    const key = forumFileKey(
      c ? { kind: "course", courseId: c.id } : { kind: "general" },
      uuidv7(),
      data.filename,
    );
    return { key, url: await signedPutUrl(key, data.mime, data.size) };
  });

export const confirmForumUpload = createServerFn({ method: "POST" })
  .validator(z.object({ key: z.string().min(1), filename: z.string().min(1).max(255) }))
  .handler(async ({ data }) => {
    const user = await requireUser();
    const scope = forumScopeFromFileKey(data.key);
    if (!scope) throw new Error("key outside the forum");
    await requireForumFileAccess(user, scope);
    const head = await headObject(data.key);
    if (!head) throw new Error("object not found after upload");
    if (!isImage(head.mime)) throw new Error("forum.error.imageType");
    return db.transaction(async (tx) => {
      const [row] = await tx
        .insert(file)
        .values({
          key: data.key,
          filename: data.filename,
          mime: head.mime,
          size: head.size,
          uploadedBy: user.id,
        })
        .onConflictDoNothing({ target: file.key })
        .returning();
      const rec = row ?? (await tx.select().from(file).where(eq(file.key, data.key)).limit(1))[0]!;
      await audit(tx, {
        actorId: user.id,
        action: "file.upload",
        entity: "file",
        entityId: rec.id,
        after: { key: rec.key, mime: rec.mime, size: rec.size },
      });
      return { id: rec.id, key: rec.key, filename: rec.filename, mime: rec.mime, size: rec.size };
    });
  });
