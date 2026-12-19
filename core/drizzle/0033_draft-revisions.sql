ALTER TABLE "entries" ADD COLUMN "draft_values" jsonb;--> statement-breakpoint
ALTER TABLE "entries" ADD COLUMN "draft_seo" jsonb;--> statement-breakpoint
ALTER TABLE "entries" ADD COLUMN "draft_status" "entry_status";--> statement-breakpoint
ALTER TABLE "entries" ADD COLUMN "draft_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "entries" ADD COLUMN "draft_updated_by" uuid;
