CREATE TABLE "code_review" (
	"codeReviewId" text PRIMARY KEY NOT NULL,
	"applicationId" text NOT NULL,
	"codeHash" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"engine" text,
	"summary" text,
	"findings" jsonb,
	"createdAt" text NOT NULL,
	"updatedAt" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "code_review" ADD CONSTRAINT "code_review_applicationId_application_applicationId_fk" FOREIGN KEY ("applicationId") REFERENCES "public"."application"("applicationId") ON DELETE cascade ON UPDATE no action;