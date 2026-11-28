CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    daily_crawl_limit INTEGER NOT NULL DEFAULT 20 CHECK (daily_crawl_limit BETWEEN 1 AND 500),
    max_concurrent_crawls INTEGER NOT NULL DEFAULT 3 CHECK (max_concurrent_crawls BETWEEN 1 AND 20),
    max_pages_per_crawl INTEGER NOT NULL DEFAULT 500 CHECK (max_pages_per_crawl BETWEEN 1 AND 500),
    max_depth INTEGER NOT NULL DEFAULT 10 CHECK (max_depth BETWEEN 0 AND 10),
    retention_days INTEGER NOT NULL DEFAULT 30 CHECK (retention_days BETWEEN 1 AND 365)
);

ALTER TABLE crawls ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS crawls_user_created_idx ON crawls (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS crawls_user_active_idx ON crawls (user_id, status) WHERE status IN ('queued','running');
