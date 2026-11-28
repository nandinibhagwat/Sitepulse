ALTER TABLE crawls ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE crawls DROP CONSTRAINT IF EXISTS crawls_progress_order_check;
ALTER TABLE crawls ADD CONSTRAINT crawls_progress_order_check CHECK (pages_completed <= pages_discovered AND pages_completed <= max_pages);
CREATE INDEX IF NOT EXISTS crawl_pages_status_idx ON crawl_pages (crawl_id, status_code);
CREATE INDEX IF NOT EXISTS crawls_retention_idx ON crawls (created_at) WHERE status IN ('completed','failed','cancelled');

CREATE OR REPLACE FUNCTION enforce_crawl_transition() RETURNS trigger AS $$
BEGIN
    IF OLD.status = NEW.status THEN
        NEW.updated_at = now();
        RETURN NEW;
    END IF;
    IF NOT (
        (OLD.status = 'queued' AND NEW.status IN ('running','failed','cancelled')) OR
        (OLD.status = 'running' AND NEW.status IN ('queued','completed','failed','cancelled'))
    ) THEN
        RAISE EXCEPTION 'invalid crawl status transition: % -> %', OLD.status, NEW.status
            USING ERRCODE = '23514';
    END IF;
    NEW.updated_at = now();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS crawl_status_transition ON crawls;
CREATE TRIGGER crawl_status_transition BEFORE UPDATE OF status ON crawls
FOR EACH ROW EXECUTE FUNCTION enforce_crawl_transition();
