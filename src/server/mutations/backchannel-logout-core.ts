/**
 * Ends every session of the person an IdP's back-channel logout names (ADR-024). The caller is the
 * verified endpoint, not a session, so the audit row carries its own actor; callers own the
 * transaction.
 */
import { and, eq } from "drizzle-orm";
import type { DbOrTx } from "~/db";
import { authSession, person } from "~/db/schema";
import { audit } from "~/server/audit";

export const BACKCHANNEL_ACTOR = "oidc:backchannel";

/** Deletes the sessions; returns how many. An unknown subject, or one without sessions, writes nothing. */
export async function endSessionsForSubject(
  tx: DbOrTx,
  subject: { iss: string; sub: string },
): Promise<number> {
  const [found] = await tx
    .select({ id: person.id })
    .from(person)
    .where(and(eq(person.externalIss, subject.iss), eq(person.externalSub, subject.sub)))
    .limit(1);
  if (!found) return 0;
  const gone = await tx
    .delete(authSession)
    .where(eq(authSession.userId, found.id))
    .returning({ id: authSession.id });
  if (gone.length === 0) return 0;
  await audit(tx, {
    actorId: null,
    actor: BACKCHANNEL_ACTOR,
    action: "auth.backchannel_logout",
    entity: "person",
    entityId: found.id,
    after: { sessionsEnded: gone.length },
  });
  return gone.length;
}
