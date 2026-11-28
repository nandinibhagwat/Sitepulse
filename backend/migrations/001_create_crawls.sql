CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS crawls (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    url TEXT NOT NULL,
    normalized_host TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
    max_pages INTEGER NOT NULL CHECK (max_pages BETWEEN 1 AND 500),
    max_depth INTEGER NOT NULL CHECK (max_depth BETWEEN 0 AND 10),
    pages_discovered INTEGER NOT NULL DEFAULT 0 CHECK (pages_discovered >= 0),
    pages_completed INTEGER NOT NULL DEFAULT 0 CHECK (pages_completed >= 0),
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS crawls_created_at_idx ON crawls (created_at DESC);
CREATE INDEX IF NOT EXISTS crawls_status_idx ON crawls (status);

CREATE TABLE IF NOT EXISTS crawl_pages (
    id BIGSERIAL PRIMARY KEY,
    crawl_id UUID NOT NULL REFERENCES crawls(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    status_code INTEGER NOT NULL DEFAULT 0,
    response_time_ms INTEGER NOT NULL DEFAULT 0,
    page_title TEXT NOT NULL DEFAULT 'Missing Title',
    h1_present BOOLEAN NOT NULL DEFAULT FALSE,
    meta_desc TEXT NOT NULL DEFAULT 'Missing',
    has_analytics TEXT NOT NULL DEFAULT 'None',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (crawl_id, url)
);

CREATE INDEX IF NOT EXISTS crawl_pages_crawl_id_idx ON crawl_pages (crawl_id, id);
