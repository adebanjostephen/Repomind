ALTER TABLE "chunks" ADD COLUMN "anchor_label" text;--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "anchor_line" integer;--> statement-breakpoint
ALTER TABLE "citations" ADD COLUMN "commit_sha" text;--> statement-breakpoint
ALTER TABLE "citations" ADD COLUMN "symbol" text;--> statement-breakpoint
ALTER TABLE "sources" ADD COLUMN "default_branch" text;--> statement-breakpoint
ALTER TABLE "sources" ADD COLUMN "commit_sha" text;--> statement-breakpoint
ALTER TABLE "sources" ADD COLUMN "indexed_at" timestamp with time zone;