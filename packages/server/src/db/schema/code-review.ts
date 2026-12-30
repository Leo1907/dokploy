import { relations } from "drizzle-orm";
import { jsonb, pgTable, text } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { nanoid } from "nanoid";
import { z } from "zod";
import { applications } from "./application";

// One row per uploaded-code review attempt. `codeHash` pins the review to an
// exact extracted tree: a deploy is only allowed when the hash of the code on
// disk matches the hash the reviewer approved.
export const codeReviews = pgTable("code_review", {
	codeReviewId: text("codeReviewId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	applicationId: text("applicationId")
		.notNull()
		.references(() => applications.applicationId, { onDelete: "cascade" }),
	codeHash: text("codeHash"),
	status: text("status").notNull().default("pending"),
	engine: text("engine"),
	summary: text("summary"),
	// Short human-readable liveness line ("reviewing 3/8 batches") refreshed by
	// the panel while it polls the external agent, so the UI can show motion.
	progress: text("progress"),
	findings: jsonb("findings").$type<AgentReviewFinding[]>(),
	createdAt: text("createdAt")
		.notNull()
		.$defaultFn(() => new Date().toISOString()),
	updatedAt: text("updatedAt")
		.notNull()
		.$defaultFn(() => new Date().toISOString()),
});

export const codeReviewRelations = relations(codeReviews, ({ one }) => ({
	application: one(applications, {
		fields: [codeReviews.applicationId],
		references: [applications.applicationId],
	}),
}));

export type AgentReviewFinding = {
	file: string;
	severity: "critical" | "warning" | "info";
	rule: string;
	reason: string;
};

export type AgentReviewVerdict = "approved" | "rejected";

const createSchema = createInsertSchema(codeReviews, {
	codeReviewId: z.string().min(1),
	applicationId: z.string().min(1),
	status: z.enum(["pending", "running", "approved", "rejected", "error"]),
});

export const apiFindOneCodeReview = z.object({
	applicationId: z.string().min(1),
});

export const apiRunCodeReview = z.object({
	applicationId: z.string().min(1),
});
