# 📚 Book Notes

A personal reading log: the books I've read, how strongly I recommend each one, when I read it, and my notes, so I remember what mattered.

Inspired by [Derek Sivers' book notes](https://sive.rs/book). Built with **Node.js, Express, PostgreSQL (`pg`), EJS and Axios**, with covers and book data from the [Open Library API](https://openlibrary.org/developers/api).

---

## Features

- **Create, read, update, delete** book entries stored in PostgreSQL
- **Sort** by **Newest** (date read), **Best** (rating) or **Title**
- **Book covers** from the [Open Library Covers API](https://openlibrary.org/dev/docs/api/covers), with a styled fallback cover when an image is missing or fails to load
- **Open Library lookup**: type an ISBN or Open Library ID and press **Look up** to fill in the title, author and cover. Or leave the title and author blank and they're filled in when you save.
- **Verification**: every saved ISBN or Open Library ID is checked against Open Library, and you're warned if it isn't found
- **Friendly errors**: invalid input is highlighted without losing what you typed; database or API outages show clear messages instead of crashing
- Responsive layout, keyboard and screen-reader friendly, and everything works without JavaScript

---

## 1. Planning

### What is stored

| Field | Why |
|---|---|
| title, author | What the book is |
| isbn / olid | Identifiers used to fetch the cover and verify the book on Open Library |
| cover_id | Open Library's numeric cover id, saved by the lookup (these cover URLs aren't rate-limited) |
| rating (1–10) | How strongly I recommend it, as on sive.rs |
| date_read | When I finished it (used for "Newest" sorting) |
| notes | My notes, one idea per line |
| created_at, updated_at | Bookkeeping |

### How data flows

```
Browser form ──POST──▶ Express route ──▶ validate input
                                     ──▶ Axios → Open Library search API (verify ISBN/OLID, get cover id, fill title/author)
                                     ──▶ pg Pool → INSERT / UPDATE / DELETE (parameterized SQL)
                                     ──▶ redirect to / with a success or warning notice

Browser ──GET /?sort=rating──▶ Express ──▶ SELECT … ORDER BY <whitelisted clause> ──▶ EJS view
<img> tags ─────────────────────────────▶ covers.openlibrary.org (loaded directly by the browser)
```

### Routes

| Method | Path | Purpose |
|---|---|---|
| GET | `/` (`?sort=recency\|rating\|title`) | List all books, sorted |
| GET | `/books/new` | "Add a book" form |
| POST | `/books` | Create a book |
| GET | `/books/:id/edit` | Edit form |
| POST | `/books/:id/edit` | Update a book |
| POST | `/books/:id/delete` | Delete a book |
| GET | `/api/lookup?isbn=…` or `?olid=…` | JSON lookup via Open Library (used by the **Look up** button) |

HTML forms can only send GET and POST, so updates and deletes use POST routes instead of PUT/PATCH/DELETE.

---

## 2. Database schema & ERD

The full SQL is in [`schema.sql`](schema.sql). It is safe to re-run: it only creates what's missing and only seeds an empty table.

### ERD (to recreate in draw.io)

In draw.io, choose **Arrange → Insert → Advanced → SQL** and paste the `CREATE TABLE` statement from `schema.sql`, or draw it by hand from this table. (If the importer complains, delete the `CHECK (…)` clauses from the pasted copy; they're constraints, not columns.) Use the **Entity Relation → Table** shape.

**Entity: `books`**

| Column | Type | Key / constraints |
|---|---|---|
| id | SERIAL | **PK** |
| title | VARCHAR(255) | NOT NULL, not blank |
| author | VARCHAR(255) | NOT NULL, not blank |
| isbn | VARCHAR(13) | NULL, ISBN-10 or ISBN-13 digits only |
| olid | VARCHAR(20) | NULL, matches `OL…M` (edition) or `OL…W` (work) |
| cover_id | INTEGER | NULL, > 0 |
| rating | SMALLINT | NOT NULL, CHECK 1–10 |
| date_read | DATE | NOT NULL |
| notes | TEXT | NOT NULL, default `''` |
| created_at | TIMESTAMPTZ | NOT NULL, default `NOW()` |
| updated_at | TIMESTAMPTZ | NOT NULL, default `NOW()` |

Indexes: `(rating DESC, date_read DESC)`, `(date_read DESC)`, `(LOWER(title))`, one for each sort order.

### Optional normalized tables (if expanding later)

One table is right for this project. If you later want several notes per book or tags, the diagram would grow like this:

```
books 1 ──< book_notes          books >──< tags   (through book_tags)
```

| Table | Columns | Relationship |
|---|---|---|
| `book_notes` | id **PK**, book_id **FK → books.id** (ON DELETE CASCADE), note TEXT, page INT NULL, created_at | one book has many notes |
| `tags` | id **PK**, name VARCHAR(50) UNIQUE | |
| `book_tags` | book_id **FK → books.id**, tag_id **FK → tags.id**, **PK (book_id, tag_id)** | many-to-many join table |

In draw.io, use the crow's-foot connectors: "one-to-many" from `books` to `book_notes`, and "one-to-many" from both `books` and `tags` into `book_tags`.

---

## 3. Setup

### Prerequisites

- [Node.js](https://nodejs.org/) 18 or newer (`node -v`)
- [PostgreSQL](https://www.postgresql.org/download/) 13 or newer, running locally (`psql --version`)

### Install dependencies

```bash
npm install          # or: npm i
```

This installs `express`, `pg`, `ejs`, `axios`, `dotenv` and, for development, `nodemon`.
(The project was created with `npm init -y`, then `npm i express pg ejs axios dotenv` and `npm i -D nodemon`.)

### Create the database and run `schema.sql`

Use your PostgreSQL superuser (usually `postgres`). Each command asks for its password.

```bash
# 1. Create the database
createdb -U postgres book_notes
#    …or from inside psql:   CREATE DATABASE book_notes;

# 2. Create the table, indexes and sample data
psql -U postgres -d book_notes -f schema.sql

# 3. Check it worked
psql -U postgres -d book_notes -c "SELECT id, title, rating, date_read FROM books;"
```

> **"command not found: psql" on macOS?** With the EnterpriseDB installer, the tools live in `/Library/PostgreSQL/<version>/bin`. Add them to your PATH, e.g. `export PATH="/Library/PostgreSQL/15/bin:$PATH"`, or use the full path. With Homebrew, run `brew services start postgresql@15`.
>
> **Using pgAdmin instead?** Create a database named `book_notes`, open the Query Tool on it, then paste and run the contents of `schema.sql`.

> **No password prompts:** after creating the database and setting `PG_PASSWORD` in `.env` (next section), you can apply the schema with `npm run db:setup` instead of `psql`. It uses the same `.env` settings as the app and prints the books it finds. Password prompts only work in an interactive terminal, so if a tool or editor runs commands for you without keyboard input, run `psql`/`createdb` in the macOS Terminal app instead.

To start over with an empty library: `psql -U postgres -d book_notes -c "TRUNCATE books RESTART IDENTITY;"`

### Configure `.env`

```bash
cp .env.example .env
```

Then edit `.env` and set at least `PG_PASSWORD`:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | Port for the web server |
| `PG_HOST` | `localhost` | PostgreSQL host |
| `PG_PORT` | `5432` | PostgreSQL port |
| `PG_DATABASE` | `book_notes` | Database name |
| `PG_USER` | `postgres` | Database user |
| `PG_PASSWORD` | *(none)* | Database password |
| `OPEN_LIBRARY_USER_AGENT` | `BookNotesCapstone/1.0 (student project)` | Identifies the app to Open Library. They ask clients to include contact info, so you may add your own here. |

`.env` is listed in `.gitignore`, so your password is never committed.

### Start the server

```bash
npx nodemon index.js   # development: restarts when you save a file (same as: npm run dev)
# or, if nodemon is installed globally:  nodemon index.js
node index.js          # plain start (same as: npm start)
```

Open **http://localhost:3000**. On start-up the terminal prints either
`[db] Connected to "book_notes" (4 books).` or a hint explaining what to fix (wrong password, missing database, missing table…).

---

## 4. How it works

### Database (`pg`)

- One shared `Pool` (`index.js`) reuses connections. A `pool.on("error")` listener stops a dropped idle connection from crashing the app.
- Every query that includes user data is **parameterized** (`$1, $2, …`), so values are never pasted into SQL text and SQL injection isn't possible.
- **Sorting whitelist:** `ORDER BY` can't be parameterized, so `?sort=` is only used to pick an entry from the `SORT_OPTIONS` object. Any other value falls back to "Newest".
- `DATE` columns are kept as `'YYYY-MM-DD'` strings, to avoid the classic off-by-one-day time-zone bug.

### Open Library (Axios)

- One Axios instance with `baseURL`, a **5-second timeout**, and a descriptive **`User-Agent`** header.
- `lookupOpenLibrary()` calls the [Search API](https://openlibrary.org/dev/docs/api/search) (`/search.json?q=isbn:…`), which handles ISBNs, edition IDs (`OL…M`) and work IDs (`OL…W`) and returns the title, authors and cover id in one request. Every field of the response is type-checked before use. The function never throws: it returns `found`, `not-found` or `unavailable`.
- Cover URLs prefer `/b/id/<cover_id>-M.jpg`, because those aren't rate-limited. They fall back to `/b/isbn/<isbn>-M.jpg?default=false` (`default=false` returns 404 instead of a blank image, which triggers the fallback cover).

### Error handling

| Situation | What happens |
|---|---|
| Invalid form input | Status 422; each field shows its own message, and everything typed is kept |
| Unknown ISBN/OLID | The book is saved, with a yellow warning that the cover may be missing |
| Open Library down or slow | The book is still saved (keeping its old cover when editing) and a warning is shown; `/api/lookup` returns a friendly 502 JSON error |
| PostgreSQL down | The list shows a 503 message; the forms show a 503 message *and keep your input*; the server keeps running and recovers by itself |
| Unknown page or book id | 404 page |
| Any unexpected error | Logged with its stack trace (`console.error`); the user sees a generic 500 page |

Server logs are prefixed `[db]`, `[openlibrary]` or `[app]`.

---

## 5. Project structure

```
book-notes-capstone/
├── index.js                 # Express server: config, routes, DB queries, Axios, error handling
├── schema.sql               # CREATE TABLE, constraints, indexes, sample data
├── db-setup.js              # npm run db:setup: applies schema.sql using .env
├── package.json
├── .env.example             # template for .env (copy it; .env is git-ignored)
├── .gitignore
├── public/
│   ├── css/styles.css       # responsive styles
│   └── js/main.js           # cover fallback, delete confirmation, "Look up" button
└── views/
    ├── index.ejs            # book list + sort controls
    ├── new.ejs              # add form
    ├── edit.ejs             # edit form + delete
    ├── error.ejs            # 404 / 500 / 503 page
    └── partials/
        ├── header.ejs, footer.ejs
        ├── book-form.ejs    # form shared by new + edit
        ├── cover.ejs        # cover image with fallback
        └── messages.ejs     # success / warning / error banners
```

---

## 6. Sharing on GitHub

1. Create an **empty** repository on GitHub (no README or .gitignore), e.g. `book-notes-capstone`.
2. In this folder, run:

```bash
git init
git add .
git status                       # check: .env and node_modules/ must NOT be listed
git commit -m "Book notes capstone: Express + PostgreSQL + Open Library"
git branch -M main
git remote add origin https://github.com/<your-username>/book-notes-capstone.git
git push -u origin main
```

If you ever committed `.env` by mistake, remove it from git with `git rm --cached .env`, commit, and change that password.

Then share the repository link in the course Q&A area, and tweet it at `@yu_angela` if you'd like.

---

## Credits

- Concept: [sive.rs/book](https://sive.rs/book) by Derek Sivers
- Covers & metadata: [Open Library](https://openlibrary.org/) (Internet Archive)
- References: [Express](https://expressjs.com/en/starter/installing.html) · [Node.js](https://nodejs.org/en/docs) · [Axios](https://axios-http.com/docs/intro) · [PostgreSQL](https://www.postgresql.org/docs/) · [node-postgres](https://node-postgres.com/)
