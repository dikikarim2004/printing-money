ALTER TABLE "user_feed_configs"
  ADD COLUMN IF NOT EXISTS "gmgnApiKeyEncrypted" TEXT;
