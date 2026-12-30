CREATE TABLE "kb_systems" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action,
	"source_id" uuid NOT NULL REFERENCES "public"."kb_sources"("id") ON DELETE cascade ON UPDATE no action,
	"name" text NOT NULL,
	"base_url" text NOT NULL,
	"spec_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "kb_operations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action,
	"system_id" uuid NOT NULL REFERENCES "public"."kb_systems"("id") ON DELETE cascade ON UPDATE no action,
	"name" text NOT NULL,
	"method" text NOT NULL,
	"path" text NOT NULL,
	"topic" text DEFAULT '' NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"params" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"returns" text DEFAULT '' NOT NULL,
	"writes" boolean DEFAULT false NOT NULL,
	"open" boolean DEFAULT true NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "kb_operations_name_idx" ON "kb_operations" USING btree ("system_id","name");--> statement-breakpoint
CREATE INDEX "kb_operations_ws_idx" ON "kb_operations" USING btree ("workspace_id","enabled");--> statement-breakpoint
CREATE UNIQUE INDEX "kb_systems_source_idx" ON "kb_systems" USING btree ("source_id");--> statement-breakpoint
CREATE INDEX "kb_systems_ws_idx" ON "kb_systems" USING btree ("workspace_id");
