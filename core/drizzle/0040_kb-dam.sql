ALTER TABLE "taxonomies" ADD COLUMN "managed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "kb_sources" ADD COLUMN "asset_id" uuid;