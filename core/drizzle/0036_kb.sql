CREATE TABLE "kb_counters" (
	"workspace_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"last" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "kb_counters_workspace_id_kind_pk" PRIMARY KEY("workspace_id","kind"),
	CONSTRAINT "kb_counters_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE "kb_decisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"pair_key" text NOT NULL,
	"winner_key" text,
	"why" text,
	"by" text,
	"by_label" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kb_decisions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE "kb_entities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"no" integer NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"label" text,
	"summary" text,
	"summary_key" text,
	"merged_into" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kb_entities_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE "kb_questions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"asked_by" text,
	"asked_by_label" text,
	"via" text DEFAULT 'admin' NOT NULL,
	"question" text NOT NULL,
	"answer" text,
	"answered" boolean DEFAULT false NOT NULL,
	"cited" jsonb,
	"steps" jsonb,
	"ms" integer DEFAULT 0 NOT NULL,
	"tokens" integer DEFAULT 0 NOT NULL,
	"limited" boolean DEFAULT false NOT NULL,
	"helpful" boolean,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kb_questions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE "kb_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"no" integer NOT NULL,
	"kind" text NOT NULL,
	"authority" text DEFAULT 'internal' NOT NULL,
	"title" text,
	"storage_key" text,
	"filename" text,
	"mime" text,
	"body" text,
	"content_hash" text,
	"chars" integer DEFAULT 0 NOT NULL,
	"added_by" text,
	"added_by_label" text,
	"added_via" text DEFAULT 'admin' NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"as_of" text,
	"as_of_auto" boolean DEFAULT false NOT NULL,
	"state" text DEFAULT 'received' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"error" text,
	"result" jsonb,
	"tokens" integer DEFAULT 0 NOT NULL,
	"read_at" timestamp with time zone,
	"gap_id" uuid,
	"removed_by" text,
	"removed_by_label" text,
	"removed_at" timestamp with time zone,
	CONSTRAINT "kb_sources_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE "kb_spend" (
	"workspace_id" uuid NOT NULL,
	"day" text NOT NULL,
	"read_tokens" integer DEFAULT 0 NOT NULL,
	"ask_tokens" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "kb_spend_workspace_id_day_pk" PRIMARY KEY("workspace_id","day"),
	CONSTRAINT "kb_spend_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE "kb_suppressed" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"source_hash" text NOT NULL,
	"body_norm" text NOT NULL,
	"by" text,
	"by_label" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kb_suppressed_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE "kb_entity_names" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"entity_id" uuid NOT NULL,
	"name" text NOT NULL,
	"name_norm" text NOT NULL,
	"source_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kb_entity_names_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "kb_entity_names_entity_id_kb_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "public"."kb_entities"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "kb_entity_names_source_id_kb_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."kb_sources"("id") ON DELETE set null ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE "kb_entity_pairs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"a" uuid NOT NULL,
	"b" uuid NOT NULL,
	"state" text DEFAULT 'possible_duplicate' NOT NULL,
	"score" real DEFAULT 0 NOT NULL,
	"moved" jsonb,
	"decided_by" text,
	"decided_by_label" text,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kb_entity_pairs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "kb_entity_pairs_a_kb_entities_id_fk" FOREIGN KEY ("a") REFERENCES "public"."kb_entities"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "kb_entity_pairs_b_kb_entities_id_fk" FOREIGN KEY ("b") REFERENCES "public"."kb_entities"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE "kb_gaps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"question" text NOT NULL,
	"question_key" text NOT NULL,
	"missing" text,
	"asked" integer DEFAULT 1 NOT NULL,
	"first_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_at" timestamp with time zone DEFAULT now() NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"filled_by" uuid,
	"filled_at" timestamp with time zone,
	CONSTRAINT "kb_gaps_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "kb_gaps_filled_by_kb_sources_id_fk" FOREIGN KEY ("filled_by") REFERENCES "public"."kb_sources"("id") ON DELETE set null ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE "kb_passages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"heading" text DEFAULT '' NOT NULL,
	"body" text NOT NULL,
	"body_norm" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kb_passages_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "kb_passages_source_id_kb_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."kb_sources"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE "kb_source_views" (
	"user_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kb_source_views_user_id_source_id_pk" PRIMARY KEY("user_id","source_id"),
	CONSTRAINT "kb_source_views_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "kb_source_views_source_id_kb_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."kb_sources"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE "kb_kept" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"passage_id" uuid,
	"entity_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kb_kept_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "kb_kept_source_id_kb_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."kb_sources"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "kb_kept_passage_id_kb_passages_id_fk" FOREIGN KEY ("passage_id") REFERENCES "public"."kb_passages"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "kb_kept_entity_id_kb_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "public"."kb_entities"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE "kb_statements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"no" integer NOT NULL,
	"source_id" uuid NOT NULL,
	"passage_id" uuid,
	"body" text NOT NULL,
	"body_norm" text NOT NULL,
	"basis" text DEFAULT 'stated' NOT NULL,
	"quote" text,
	"relation" text,
	"value" jsonb,
	"as_of" text,
	"starts_on" text,
	"void" text,
	"void_by" text,
	"void_by_label" text,
	"void_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kb_statements_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "kb_statements_source_id_kb_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."kb_sources"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "kb_statements_passage_id_kb_passages_id_fk" FOREIGN KEY ("passage_id") REFERENCES "public"."kb_passages"("id") ON DELETE set null ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE "kb_statement_entities" (
	"statement_id" uuid NOT NULL,
	"entity_id" uuid NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "kb_statement_entities_statement_id_entity_id_pk" PRIMARY KEY("statement_id","entity_id"),
	CONSTRAINT "kb_statement_entities_statement_id_kb_statements_id_fk" FOREIGN KEY ("statement_id") REFERENCES "public"."kb_statements"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "kb_statement_entities_entity_id_kb_entities_id_fk" FOREIGN KEY ("entity_id") REFERENCES "public"."kb_entities"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE "kb_statement_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"from_id" uuid NOT NULL,
	"to_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"by" text DEFAULT 'system' NOT NULL,
	"judged" text,
	"why" text,
	"rule" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kb_statement_links_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "kb_statement_links_from_id_kb_statements_id_fk" FOREIGN KEY ("from_id") REFERENCES "public"."kb_statements"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "kb_statement_links_to_id_kb_statements_id_fk" FOREIGN KEY ("to_id") REFERENCES "public"."kb_statements"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX "kb_decisions_pair_idx" ON "kb_decisions" USING btree ("workspace_id","pair_key");
--> statement-breakpoint
CREATE INDEX "kb_entities_ws_idx" ON "kb_entities" USING btree ("workspace_id","merged_into");
--> statement-breakpoint
CREATE UNIQUE INDEX "kb_entities_no_idx" ON "kb_entities" USING btree ("workspace_id","no");
--> statement-breakpoint
CREATE INDEX "kb_entity_names_norm_idx" ON "kb_entity_names" USING btree ("workspace_id","name_norm");
--> statement-breakpoint
CREATE INDEX "kb_entity_names_entity_idx" ON "kb_entity_names" USING btree ("entity_id");
--> statement-breakpoint
CREATE INDEX "kb_entity_names_trgm_idx" ON "kb_entity_names" USING gin ("name_norm" gin_trgm_ops);
--> statement-breakpoint
CREATE UNIQUE INDEX "kb_entity_pairs_pair_idx" ON "kb_entity_pairs" USING btree ("a","b");
--> statement-breakpoint
CREATE INDEX "kb_entity_pairs_ws_idx" ON "kb_entity_pairs" USING btree ("workspace_id","state");
--> statement-breakpoint
CREATE UNIQUE INDEX "kb_gaps_key_idx" ON "kb_gaps" USING btree ("workspace_id","question_key");
--> statement-breakpoint
CREATE INDEX "kb_gaps_state_idx" ON "kb_gaps" USING btree ("workspace_id","state","last_at");
--> statement-breakpoint
CREATE INDEX "kb_kept_entity_idx" ON "kb_kept" USING btree ("entity_id");
--> statement-breakpoint
CREATE INDEX "kb_kept_source_idx" ON "kb_kept" USING btree ("source_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "kb_passages_source_seq_idx" ON "kb_passages" USING btree ("source_id","seq");
--> statement-breakpoint
CREATE INDEX "kb_passages_ws_idx" ON "kb_passages" USING btree ("workspace_id");
--> statement-breakpoint
CREATE INDEX "kb_passages_norm_trgm_idx" ON "kb_passages" USING gin ("body_norm" gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX "kb_questions_ws_created_idx" ON "kb_questions" USING btree ("workspace_id","created_at");
--> statement-breakpoint
CREATE INDEX "kb_sources_ws_added_idx" ON "kb_sources" USING btree ("workspace_id","added_at");
--> statement-breakpoint
CREATE INDEX "kb_sources_queue_idx" ON "kb_sources" USING btree ("state","next_attempt_at");
--> statement-breakpoint
CREATE INDEX "kb_sources_hash_idx" ON "kb_sources" USING btree ("workspace_id","content_hash");
--> statement-breakpoint
CREATE UNIQUE INDEX "kb_sources_no_idx" ON "kb_sources" USING btree ("workspace_id","no");
--> statement-breakpoint
CREATE INDEX "kb_statement_entities_entity_idx" ON "kb_statement_entities" USING btree ("entity_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "kb_statement_links_pair_idx" ON "kb_statement_links" USING btree ("from_id","to_id","kind");
--> statement-breakpoint
CREATE INDEX "kb_statement_links_to_idx" ON "kb_statement_links" USING btree ("to_id","kind");
--> statement-breakpoint
CREATE INDEX "kb_statements_ws_idx" ON "kb_statements" USING btree ("workspace_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "kb_statements_no_idx" ON "kb_statements" USING btree ("workspace_id","no");
--> statement-breakpoint
CREATE INDEX "kb_statements_source_idx" ON "kb_statements" USING btree ("source_id");
--> statement-breakpoint
CREATE INDEX "kb_statements_norm_trgm_idx" ON "kb_statements" USING gin ("body_norm" gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX "kb_suppressed_idx" ON "kb_suppressed" USING btree ("workspace_id","source_hash");
