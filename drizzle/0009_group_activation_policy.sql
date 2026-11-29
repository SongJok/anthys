ALTER TABLE "bystander_policies" ADD COLUMN "activation_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "bystander_policies" ADD COLUMN "activation_ttl_seconds" integer DEFAULT 300 NOT NULL;--> statement-breakpoint
ALTER TABLE "bystander_policies" ADD COLUMN "activation_confidence" real DEFAULT 0.7 NOT NULL;--> statement-breakpoint
ALTER TABLE "bystander_policies" ADD COLUMN "activation_debounce_ms" integer DEFAULT 1500 NOT NULL;--> statement-breakpoint
ALTER TABLE "bystander_policies" ADD COLUMN "activation_judge_timeout_ms" integer DEFAULT 4000 NOT NULL;--> statement-breakpoint
ALTER TABLE "bystander_policies" ADD COLUMN "activation_model_role" varchar(16) DEFAULT 'proactive' NOT NULL;--> statement-breakpoint
ALTER TABLE "bystander_policies" ADD COLUMN "activation_max_replies" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "bystander_policies" ADD COLUMN "activation_reply_window_seconds" integer DEFAULT 600 NOT NULL;--> statement-breakpoint
ALTER TABLE "bystander_policies" ADD COLUMN "activation_reply_lock_seconds" integer DEFAULT 180 NOT NULL;--> statement-breakpoint
ALTER TABLE "bystander_policies" ADD COLUMN "activation_refresh_on_scheduled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "bystander_policies" ADD COLUMN "activation_shadow_mode" boolean DEFAULT false NOT NULL;