CREATE TABLE "site_auth_settings" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"google_client_id" text,
	"google_secret_enc" text,
	"return_origins" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"member_fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"session_days" integer DEFAULT 30 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "site_auth_settings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE "site_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"member_entry_id" uuid NOT NULL,
	"code_hash" text,
	"code_expires_at" timestamp with time zone,
	"code_challenge" text,
	"token_hash" text,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "site_sessions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "site_sessions_member_entry_id_entries_id_fk" FOREIGN KEY ("member_entry_id") REFERENCES "public"."entries"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX "site_sessions_code_idx" ON "site_sessions" USING btree ("code_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "site_sessions_token_idx" ON "site_sessions" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "site_sessions_member_idx" ON "site_sessions" USING btree ("member_entry_id");