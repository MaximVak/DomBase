import { and, isNotNull, isNull } from "drizzle-orm";
import { shifts } from "../db/schema";

export const publishedShift = and(isNull(shifts.archivedAt), isNotNull(shifts.publicationId));
