CREATE TABLE "knowledge_queries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL REFERENCES "public"."workspaces"("id") ON DELETE cascade,
	"token_name" text,
	"question" text NOT NULL,
	"question_key" text NOT NULL,
	"scope" jsonb,
	"evidence_count" integer DEFAULT 0 NOT NULL,
	"not_current" integer DEFAULT 0 NOT NULL,
	"entry_ids" jsonb,
	"outcome" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "knowledge_queries_ws_created_idx" ON "knowledge_queries" USING btree ("workspace_id","created_at");