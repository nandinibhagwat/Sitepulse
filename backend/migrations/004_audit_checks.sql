-- NULL means the crawl ran before SEO checks were recorded.
ALTER TABLE crawl_pages ADD COLUMN IF NOT EXISTS checks JSONB;
ALTER TABLE crawls ADD COLUMN IF NOT EXISTS site_audit JSONB;
