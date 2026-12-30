CREATE TABLE "knowledge_connectors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL REFERENCES "public"."workspaces"("id") ON DELETE cascade,
	"name" text NOT NULL,
	"label" text,
	"url" text NOT NULL,
	"transport" text DEFAULT 'auto' NOT NULL,
	"auth_kind" text DEFAULT 'none' NOT NULL,
	"secret" text,
	"oauth" jsonb,
	"tools" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"seen_tools" jsonb,
	"read_scopes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_checked_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "knowledge_queries" ADD COLUMN "external" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_connectors_ws_name_uq" ON "knowledge_connectors" USING btree ("workspace_id","name");