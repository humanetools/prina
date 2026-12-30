CREATE TABLE "kb_map_areas" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL REFERENCES "public"."workspaces"("id") ON DELETE cascade,
	"title" text DEFAULT '' NOT NULL,
	"flow" jsonb NOT NULL,
	"network" jsonb NOT NULL,
	"tree" jsonb NOT NULL,
	"used" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "kb_map_members" (
	"statement_id" uuid PRIMARY KEY NOT NULL REFERENCES "public"."kb_statements"("id") ON DELETE cascade,
	"area_id" uuid NOT NULL REFERENCES "public"."kb_map_areas"("id") ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX "kb_map_areas_ws_idx" ON "kb_map_areas" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "kb_map_members_area_idx" ON "kb_map_members" USING btree ("area_id");