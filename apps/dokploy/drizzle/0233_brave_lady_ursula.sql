CREATE TABLE "upload_usage" (
	"uploadUsageId" text PRIMARY KEY NOT NULL,
	"userId" text NOT NULL,
	"day" text NOT NULL,
	"count" integer DEFAULT 1 NOT NULL,
	"updatedAt" text NOT NULL,
	CONSTRAINT "unique_upload_usage_user_day" UNIQUE("userId","day")
);
--> statement-breakpoint
ALTER TABLE "webServerSettings" ADD COLUMN "dropMaxUploadsPerDay" integer DEFAULT 10 NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_upload_usage_day" ON "upload_usage" USING btree ("day");