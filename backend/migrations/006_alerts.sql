-- Where the account's alerts are sent. The address is a secret: whoever has it can post to the channel.
ALTER TABLE users ADD COLUMN IF NOT EXISTS alert_webhook_url TEXT;

-- Problems that the previous scan of the same schedule did not have. NULL until a worker has compared them.
ALTER TABLE crawls ADD COLUMN IF NOT EXISTS new_problems INTEGER;
CREATE INDEX IF NOT EXISTS crawls_unchecked_idx ON crawls (created_at) WHERE schedule_id IS NOT NULL AND new_problems IS NULL;

CREATE TABLE IF NOT EXISTS alerts (
    crawl_id UUID PRIMARY KEY REFERENCES crawls(id) ON DELETE CASCADE,
    message JSONB NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    -- NULL when the alert was sent or given up.
    next_attempt_at TIMESTAMPTZ DEFAULT now(),
    sent_at TIMESTAMPTZ,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS alerts_next_attempt_idx ON alerts (next_attempt_at) WHERE next_attempt_at IS NOT NULL;
