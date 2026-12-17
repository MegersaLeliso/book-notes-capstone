-- =====================================================================
--  Book Notes — PostgreSQL schema
--
--  Run with:   psql -U postgres -d book_notes -f schema.sql
--
--  The script is safe to re-run: the table is only created if missing,
--  and the sample rows are only inserted when the table is empty.
-- =====================================================================

CREATE TABLE IF NOT EXISTS books (
    id          SERIAL        PRIMARY KEY,

    -- Core bibliographic data
    title       VARCHAR(255)  NOT NULL CHECK (length(btrim(title))  > 0),
    author      VARCHAR(255)  NOT NULL CHECK (length(btrim(author)) > 0),

    -- Identifiers used to fetch covers / metadata from Open Library.
    -- Both are optional; ISBN is stored without hyphens (10 or 13 chars).
    isbn        VARCHAR(13)   CHECK (isbn IS NULL OR isbn ~ '^([0-9]{9}[0-9X]|[0-9]{13})$'),
    -- Open Library ID: an edition (OL…M) or a work (OL…W)
    olid        VARCHAR(20)   CHECK (olid IS NULL OR olid ~ '^OL[0-9]+[MW]$'),
    -- Open Library numeric cover id (filled automatically by the lookup)
    cover_id    INTEGER       CHECK (cover_id IS NULL OR cover_id > 0),

    -- My review
    rating      SMALLINT      NOT NULL CHECK (rating BETWEEN 1 AND 10),
    date_read   DATE          NOT NULL,
    notes       TEXT          NOT NULL DEFAULT '',

    -- Bookkeeping
    created_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

-- Indexes that back the three sort orders offered on the home page.
CREATE INDEX IF NOT EXISTS books_rating_idx    ON books (rating DESC, date_read DESC);
CREATE INDEX IF NOT EXISTS books_date_read_idx ON books (date_read DESC);
CREATE INDEX IF NOT EXISTS books_title_idx     ON books (LOWER(title));

-- ---------------------------------------------------------------------
--  Optional sample data (only inserted into an empty table).
--  Delete this block if you want to start with an empty library.
-- ---------------------------------------------------------------------
INSERT INTO books (title, author, isbn, olid, cover_id, rating, date_read, notes)
SELECT * FROM (VALUES
    ('Anything You Want', 'Derek Sivers', '9781936719112', NULL, 13065727, 9, DATE '2026-02-14',
     E'Start a business to serve people, not to get rich.\nIf it is not a "hell yeah!", it is a "no".\nYou are always free to make it simple.'),
    ('Atomic Habits', 'James Clear', '9780735211292', NULL, 12539702, 8, DATE '2026-05-03',
     E'Habits are the compound interest of self-improvement.\nMake it obvious, attractive, easy, and satisfying.\nFocus on systems, not goals.'),
    ('Deep Work', 'Cal Newport', '9781455586691', NULL, 7988607, 8, DATE '2026-08-21',
     E'Deep work is rare and valuable, so it is a competitive advantage.\nSchedule every minute; embrace boredom; quit shallow social media.'),
    ('Thinking, Fast and Slow', 'Daniel Kahneman', '9780374533557', NULL, 13290711, 7, DATE '2025-11-09',
     E'System 1 is fast and intuitive; System 2 is slow and deliberate.\nWe overrate what we can see ("what you see is all there is").')
) AS seed(title, author, isbn, olid, cover_id, rating, date_read, notes)
WHERE NOT EXISTS (SELECT 1 FROM books);
