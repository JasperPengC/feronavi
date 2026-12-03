ALTER TABLE ai_provider_config ADD COLUMN chat_revision uuid NOT NULL DEFAULT gen_random_uuid(), ADD COLUMN embedding_revision uuid NOT NULL DEFAULT gen_random_uuid();
