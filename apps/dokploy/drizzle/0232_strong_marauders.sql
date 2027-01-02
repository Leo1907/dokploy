ALTER TABLE "webServerSettings" ADD COLUMN "dropMaxZipMb" integer DEFAULT 100 NOT NULL;--> statement-breakpoint
ALTER TABLE "webServerSettings" ADD COLUMN "dropMaxEntryMb" integer DEFAULT 100 NOT NULL;--> statement-breakpoint
ALTER TABLE "webServerSettings" ADD COLUMN "dropMaxFiles" integer DEFAULT 20000 NOT NULL;