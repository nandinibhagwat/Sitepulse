ALTER TABLE users ADD COLUMN IF NOT EXISTS max_schedules INTEGER NOT NULL DEFAULT 10 CHECK (max_schedules BETWEEN 0 AND 100);

CREATE TABLE IF NOT EXISTS schedules (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    normalized_host TEXT NOT NULL,
    max_pages INTEGER NOT NULL CHECK (max_pages BETWEEN 1 AND 500),
    max_depth INTEGER NOT NULL CHECK (max_depth BETWEEN 0 AND 10),
    every_days INTEGER NOT NULL CHECK (every_days IN (1, 7, 30)),
    next_run_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Why a due scan has not started yet, such as a quota. NULL when nothing is in the way.
    waiting_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, url)
);
CREATE INDEX IF NOT EXISTS schedules_next_run_idx ON schedules (next_run_at);

-- Scans stay in the history when their schedule is removed.
ALTER TABLE crawls ADD COLUMN IF NOT EXISTS schedule_id UUID REFERENCES schedules(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS crawls_schedule_idx ON crawls (schedule_id, created_at DESC) WHERE schedule_id IS NOT NULL;
