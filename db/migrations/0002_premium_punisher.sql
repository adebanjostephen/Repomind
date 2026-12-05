CREATE TABLE IF NOT EXISTS "ingest_rate_limits" (
	"ip" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"count" integer NOT NULL,
	CONSTRAINT "ingest_rate_limits_ip_window_start_pk" PRIMARY KEY("ip","window_start")
);
