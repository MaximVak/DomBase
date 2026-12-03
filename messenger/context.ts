import { sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { AuthError } from "../auth/http";
import type { Database } from "../workforce/context";

export type MessengerActor = {
  account: { id: number; employeeId: number | null }; ownerAccountId: number | null; activeActor: () => SQL;
  employeeScope: (column: SQLWrapper) => SQL; roleScope: (column: SQLWrapper) => SQL;
  departmentScope: (column: SQLWrapper) => SQL; scheduleScope: "department" | "own" | "none";
};
type MemberIdentity = { employeeId: number | null; accountId: number | null };

export const messagingEnabled = sql`COALESCE((SELECT enable_team_messaging FROM location_settings WHERE business_id=1),1)=1`;
export function messengerIdentity(actor: MessengerActor, employee: SQLWrapper, account: SQLWrapper) {
  return sql`(${employee} IS NOT NULL AND ${employee} IS ${actor.account.employeeId}
    OR ${account} IS NOT NULL AND ${account} IS ${actor.ownerAccountId})`;
}

export function conversationAccess(ctx: MessengerActor, conversation: SQLWrapper, identity?: MemberIdentity) {
  const member = identity
    ? sql`cm.employee_id IS ${identity.employeeId} AND cm.account_id IS ${identity.accountId}`
    : messengerIdentity(ctx, sql`cm.employee_id`, sql`cm.account_id`);
  return sql`EXISTS (SELECT 1 FROM conversations c JOIN conversation_members cm ON cm.conversation_id=c.id
    WHERE c.id=${conversation} AND c.archived_at IS NULL AND ${member} AND cm.left_at IS NULL)
    AND ${ctx.activeActor()} AND ${messagingEnabled}`;
}

export async function currentMembership(db: Database, actor: MessengerActor, conversation: number) {
  const member = await db.get<MemberIdentity>(sql`SELECT cm.employee_id AS employeeId,cm.account_id AS accountId
    FROM conversation_members cm WHERE cm.conversation_id=${conversation} AND cm.left_at IS NULL
    AND ${messengerIdentity(actor, sql`cm.employee_id`, sql`cm.account_id`)}
    AND ${conversationAccess(actor, sql`${conversation}`)} ORDER BY cm.account_id IS NOT NULL DESC LIMIT 1`);
  if (!member) throw new AuthError(404, "Conversation unavailable.");
  return member;
}

export function uploadToken(value: unknown) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) throw new AuthError(400, "Invalid attachment identifier.");
  return value;
}
