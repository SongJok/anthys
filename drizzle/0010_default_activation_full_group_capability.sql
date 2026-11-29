ALTER TABLE "bystander_policies" ALTER COLUMN "activation_enabled" SET DEFAULT true;--> statement-breakpoint
ALTER TABLE "bystander_policies" ALTER COLUMN "activation_judge_timeout_ms" SET DEFAULT 8000;--> statement-breakpoint
UPDATE "bystander_policies"
  SET "activation_enabled" = true,
      "activation_judge_timeout_ms" = GREATEST("activation_judge_timeout_ms", 8000)
  WHERE "bystander_enabled" = true
    AND "proactive_reply_enabled" = true
    AND "activation_enabled" = false;--> statement-breakpoint
UPDATE "bystander_policies"
  SET "activation_judge_timeout_ms" = 8000
  WHERE "bystander_enabled" = true
    AND "activation_judge_timeout_ms" = 4000;
