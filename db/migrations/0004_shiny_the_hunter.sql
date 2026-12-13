CREATE TABLE "ask_token_reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"model" text NOT NULL,
	"reserved_tokens" integer NOT NULL,
	"actual_tokens" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ask_token_reservations_reserved_tokens_positive" CHECK ("ask_token_reservations"."reserved_tokens" > 0),
	CONSTRAINT "ask_token_reservations_actual_tokens_nonnegative" CHECK ("ask_token_reservations"."actual_tokens" IS NULL OR "ask_token_reservations"."actual_tokens" >= 0)
);
--> statement-breakpoint
CREATE INDEX "ask_token_reservations_model_expires_idx" ON "ask_token_reservations" USING btree ("model","expires_at");