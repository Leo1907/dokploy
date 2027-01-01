import { index, integer, pgTable, text, unique } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { nanoid } from "nanoid";

// One row per user per UTC day, counting successful drop uploads so the
// daily limit can be enforced without any cron or in-memory state.
export const uploadUsage = pgTable(
	"upload_usage",
	{
		uploadUsageId: text("uploadUsageId")
			.notNull()
			.primaryKey()
			.$defaultFn(() => nanoid()),
		userId: text("userId").notNull(),
		day: text("day").notNull(),
		count: integer("count").notNull().default(1),
		updatedAt: text("updatedAt").notNull(),
	},
	(table) => ({
		uniqueUserDay: unique("unique_upload_usage_user_day").on(
			table.userId,
			table.day,
		),
		dayIndex: index("idx_upload_usage_day").on(table.day),
	}),
);

export type UploadUsage = typeof uploadUsage.$inferSelect;
