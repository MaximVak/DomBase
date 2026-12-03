import type { createAccessService } from "../access/service";
import type { KioskOperatorDatabase } from "../kiosk/database";
export type Context = Awaited<ReturnType<ReturnType<typeof createAccessService>["workspaceContext"]>>;
// A non-human reader has neither a dashboard account nor a write context.
export type ReadContext = Pick<Context, "permissions" | "allDepartments" | "departmentIds" | "employeeFilter" | "roleFilter" | "activeActor" | "requirePermission"> & {
  account: Pick<Context["account"], "id" | "employeeId"> | null;
};
export type Database = KioskOperatorDatabase;
