/**
 * Book Notes — a personal reading log inspired by https://sive.rs/book
 *
 * Stack: Express (server + routing), pg (PostgreSQL), EJS (views),
 *        Axios (Open Library API), dotenv (configuration).
 *
 * Data flow:
 *   browser form ──POST──▶ Express route ──validate──▶ Open Library lookup (Axios)
 *                                         ──INSERT/UPDATE/DELETE──▶ PostgreSQL
 *   browser ──GET /?sort=…──▶ SELECT … ORDER BY <whitelisted> ──▶ EJS view
 *   <img> tags load covers directly from covers.openlibrary.org.
 */

require("dotenv").config();

const path = require("path");
const express = require("express");
const axios = require("axios");
const { Pool, types } = require("pg");

// ---------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------

const PORT = Number(process.env.PORT) || 3000;

// node-postgres converts DATE columns into JS Date objects at local
// midnight, which can shift the day when formatted in another time zone.
// A "date read" is a calendar date, so keep it as the plain 'YYYY-MM-DD'
// string PostgreSQL sends (1082 is the type id of DATE).
types.setTypeParser(1082, (value) => value);

// A Pool reuses a small set of connections instead of opening one per request.
const pool = new Pool({
  host: process.env.PG_HOST || "localhost",
  port: Number(process.env.PG_PORT) || 5432,
  database: process.env.PG_DATABASE || "book_notes",
  user: process.env.PG_USER || "postgres",
  password: process.env.PG_PASSWORD,
  max: 10,
  connectionTimeoutMillis: 5000, // fail fast if PostgreSQL is down
  idleTimeoutMillis: 30000,
});

// If an idle connection is dropped (e.g. PostgreSQL restarts), pg emits
// 'error' on the pool. Without a listener that would crash the process.
pool.on("error", (err) => {
  console.error("[db] Unexpected error on idle PostgreSQL client:", err.message);
});

// One shared Axios instance for the Open Library API. Open Library asks
// clients to send a descriptive User-Agent, and the timeout makes sure a
// slow API can never hang one of our requests.
const openLibrary = axios.create({
  baseURL: "https://openlibrary.org",
  timeout: 5000,
  headers: {
    "User-Agent":
      process.env.OPEN_LIBRARY_USER_AGENT || "BookNotesCapstone/1.0 (student project)",
    Accept: "application/json",
  },
});

const COVERS_BASE_URL = "https://covers.openlibrary.org/b";

// Sorting whitelist. ORDER BY clauses cannot be passed as $1 parameters,
// so the query string value (?sort=…) is only used as a key into this
// object: user input never reaches the SQL text itself. Each order has
// tie-breakers so the list is stable.
const SORT_OPTIONS = {
  recency: { label: "Newest", orderBy: "date_read DESC, LOWER(title) ASC, id DESC" },
  rating: { label: "Best", orderBy: "rating DESC, date_read DESC, LOWER(title) ASC" },
  title: { label: "Title", orderBy: "LOWER(title) ASC, date_read DESC, id DESC" },
};
const DEFAULT_SORT = "recency";

// Flash-style messages passed through the redirect URL as short codes.
// Only these fixed strings are displayed, so a crafted URL cannot inject
// arbitrary text into the page.
const NOTICES = {
  created: "Book added.",
  updated: "Book updated.",
  deleted: "Book deleted.",
};
const WARNINGS = {
  "ol-not-found":
    "Saved, but Open Library has no record of that ISBN / Open Library ID, so the cover may be missing. Double-check the number.",
  "ol-unavailable":
    "Saved, but Open Library could not be reached to verify the ISBN / Open Library ID. The cover will still show if it exists.",
  "already-deleted": "That book was already deleted.",
};

const MAX_NOTES_LENGTH = 20000;
const BOOK_COLUMNS =
  "id, title, author, isbn, olid, cover_id, rating, date_read, notes, created_at, updated_at";

// ---------------------------------------------------------------------
// Express setup
// ---------------------------------------------------------------------

const app = express();
app.disable("x-powered-by");
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

// Values every view can use (registered first so even the error page,
// rendered after a body-parsing failure, has them).
app.use((req, res, next) => {
  res.locals.currentPath = req.path;
  next();
});

app.use(express.static(path.join(__dirname, "public")));
app.use(express.urlencoded({ extended: false, limit: "100kb" })); // HTML forms

// ---------------------------------------------------------------------
// Helpers: dates, identifiers, covers
// ---------------------------------------------------------------------

/** Today's date as 'YYYY-MM-DD' in the server's local time zone. */
function today() {
  return new Date().toLocaleDateString("en-CA");
}

/** Format 'YYYY-MM-DD' as e.g. 'May 3, 2026' without time-zone drift. */
function formatDate(isoDate) {
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
}

/** True if 'YYYY-MM-DD' is a real calendar date (rejects 2026-02-31). */
function isRealDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return (
    y >= 1000 &&
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d
  );
}

/** Strip spaces/hyphens and upper-case the trailing X: '978-0-7352…' → '9780735…'. */
function normalizeIsbn(raw) {
  return raw.replace(/[\s-]/g, "").toUpperCase();
}

/** Validate an ISBN-10 or ISBN-13 including its check digit. */
function isValidIsbn(isbn) {
  if (/^\d{9}[\dX]$/.test(isbn)) {
    let sum = 0;
    for (let i = 0; i < 10; i++) {
      const digit = isbn[i] === "X" ? 10 : Number(isbn[i]);
      sum += digit * (10 - i);
    }
    return sum % 11 === 0;
  }
  if (/^\d{13}$/.test(isbn)) {
    let sum = 0;
    for (let i = 0; i < 13; i++) sum += Number(isbn[i]) * (i % 2 === 0 ? 1 : 3);
    return sum % 10 === 0;
  }
  return false;
}

/**
 * Accept an Open Library ID on its own ('OL7353617M') or pasted as a URL
 * ('https://openlibrary.org/works/OL45804W/Fantastic_Mr_Fox').
 * Returns the bare upper-case ID, or null if the input is not one.
 */
function normalizeOlid(raw) {
  const match = raw
    .trim()
    .match(/^(?:https?:\/\/(?:www\.)?openlibrary\.org\/(?:works|books)\/)?(OL\d+[MW])(?:[/?#].*)?$/i);
  return match ? match[1].toUpperCase() : null;
}

/**
 * Build an Open Library Covers API URL for a book.
 * Preference order:
 *   1. cover_id  — the cover's numeric id. These URLs are not rate-limited.
 *   2. ISBN      — the exact edition. `?default=false` makes Open Library
 *                  answer 404 instead of a blank image when no cover exists,
 *                  so the browser's error handler can show our fallback.
 *   3. edition OLID (OL…M). Work ids (OL…W) are not supported by the
 *      Covers API, so for works we rely on cover_id from the lookup.
 */
function coverUrl(book, size = "M") {
  if (book.cover_id) return `${COVERS_BASE_URL}/id/${book.cover_id}-${size}.jpg`;
  if (book.isbn) return `${COVERS_BASE_URL}/isbn/${book.isbn}-${size}.jpg?default=false`;
  if (book.olid && book.olid.endsWith("M")) {
    return `${COVERS_BASE_URL}/olid/${book.olid}-${size}.jpg?default=false`;
  }
  return null;
}

/** Add display-only fields (cover URL, formatted date) to a database row. */
function decorateBook(row) {
  return {
    ...row,
    coverUrl: coverUrl(row),
    dateReadLabel: formatDate(row.date_read),
    openLibraryUrl: row.olid
      ? `https://openlibrary.org/${row.olid.endsWith("W") ? "works" : "books"}/${row.olid}`
      : row.isbn
        ? `https://openlibrary.org/isbn/${row.isbn}`
        : null,
  };
}

/** Parse a route :id into a positive integer, or null if it is not one. */
function parseId(raw) {
  return /^\d{1,9}$/.test(raw) && Number(raw) > 0 ? Number(raw) : null;
}

// ---------------------------------------------------------------------
// Open Library API (Axios)
// ---------------------------------------------------------------------

/**
 * One-line description of an error for logs. Connection failures arrive as
 * an AggregateError whose message is empty, so fall back to its code.
 */
function describeError(err) {
  return [err.code, err.message].filter(Boolean).join(": ") || String(err);
}

/** Log an Axios failure with enough detail to debug it, without crashing. */
function logAxiosError(context, err) {
  if (err.response) {
    // The server answered, but with a non-2xx status.
    console.warn(`[openlibrary] ${context}: HTTP ${err.response.status}`);
  } else if (err.code === "ECONNABORTED" || err.code === "ETIMEDOUT") {
    console.warn(`[openlibrary] ${context}: request timed out`);
  } else {
    // DNS failure, connection refused, offline, etc.
    console.warn(`[openlibrary] ${context}: ${err.code || err.message}`);
  }
}

/**
 * Look a book up on Open Library by ISBN or Open Library ID using the
 * Search API (https://openlibrary.org/dev/docs/api/search). One endpoint
 * handles all three identifier kinds and returns the title, author names
 * and cover id in a single response.
 *
 * Never throws. Resolves to one of:
 *   { status: "found", book: { title, author, coverId, olid, firstPublishYear } }
 *   { status: "not-found" }     — the API answered but has no such book
 *   { status: "unavailable" }   — network error, timeout, 5xx, bad JSON…
 *   { status: "skipped" }       — no identifier was given
 */
async function lookupOpenLibrary({ isbn, olid }) {
  let query;
  if (isbn) query = `isbn:${isbn}`;
  else if (olid) query = olid.endsWith("W") ? `key:/works/${olid}` : `edition_key:${olid}`;
  else return { status: "skipped" };

  try {
    const response = await openLibrary.get("/search.json", {
      params: {
        q: query,
        fields: "key,title,author_name,cover_i,first_publish_year",
        limit: 1,
      },
    });

    // Don't trust the shape of third-party data: check every field.
    const docs = response.data && Array.isArray(response.data.docs) ? response.data.docs : null;
    if (!docs) {
      console.warn(`[openlibrary] lookup ${query}: unexpected response shape`);
      return { status: "unavailable" };
    }
    if (docs.length === 0) return { status: "not-found" };

    const doc = docs[0];
    const workKey = typeof doc.key === "string" ? doc.key.match(/OL\d+W/) : null;
    return {
      status: "found",
      book: {
        title: typeof doc.title === "string" ? doc.title.slice(0, 255) : "",
        author: Array.isArray(doc.author_name)
          ? doc.author_name.filter((a) => typeof a === "string").slice(0, 3).join(", ").slice(0, 255)
          : "",
        coverId: Number.isInteger(doc.cover_i) && doc.cover_i > 0 ? doc.cover_i : null,
        olid: workKey ? workKey[0] : null,
        firstPublishYear: Number.isInteger(doc.first_publish_year) ? doc.first_publish_year : null,
      },
    };
  } catch (err) {
    // A 404 from Open Library means "no such book"; anything else is an outage.
    if (err.response && err.response.status === 404) return { status: "not-found" };
    logAxiosError(`lookup ${query}`, err);
    return { status: "unavailable" };
  }
}

// ---------------------------------------------------------------------
// Form validation
// ---------------------------------------------------------------------

/**
 * Read and validate the add/edit form.
 * Returns:
 *   form   — the trimmed raw values, used to re-fill the form on errors
 *            so nothing the user typed is lost
 *   data   — normalized values ready for the database
 *   errors — { fieldName: message } (empty when the input is valid)
 */
function readBookForm(body = {}) {
  const str = (value) => (typeof value === "string" ? value.trim() : "");
  const form = {
    title: str(body.title),
    author: str(body.author),
    isbn: str(body.isbn),
    olid: str(body.olid),
    rating: str(body.rating),
    date_read: str(body.date_read),
    notes: typeof body.notes === "string" ? body.notes.replace(/\r\n/g, "\n").trim() : "",
  };
  const errors = {};
  const data = { title: form.title, author: form.author, notes: form.notes, cover_id: null };

  if (form.title.length > 255) errors.title = "Title must be 255 characters or fewer.";
  if (form.author.length > 255) errors.author = "Author must be 255 characters or fewer.";

  data.isbn = form.isbn ? normalizeIsbn(form.isbn) : null;
  if (data.isbn && !isValidIsbn(data.isbn)) {
    errors.isbn = "That isn't a valid ISBN-10 or ISBN-13 (check for a typo in the digits).";
  }

  data.olid = null;
  if (form.olid) {
    data.olid = normalizeOlid(form.olid);
    if (!data.olid) {
      errors.olid = "Use an Open Library ID like OL7353617M or OL45804W (or paste its URL).";
    }
  }

  const rating = Number(form.rating);
  if (!/^\d{1,2}$/.test(form.rating) || rating < 1 || rating > 10) {
    errors.rating = "Choose a rating from 1 to 10.";
  } else {
    data.rating = rating;
  }

  if (!form.date_read) {
    errors.date_read = "Enter the date you finished the book.";
  } else if (!isRealDate(form.date_read)) {
    errors.date_read = "Enter a real date in the form YYYY-MM-DD.";
  } else if (form.date_read > today()) {
    errors.date_read = "The date read can't be in the future.";
  } else {
    data.date_read = form.date_read;
  }

  if (form.notes.length > MAX_NOTES_LENGTH) {
    errors.notes = `Notes must be ${MAX_NOTES_LENGTH.toLocaleString()} characters or fewer.`;
  }

  return { form, data, errors };
}

/**
 * Validate the form, then verify the identifier with Open Library:
 *   - found       → store its cover_id, and fill a blank title/author
 *   - not found   → still save, but warn the user
 *   - unavailable → still save (keeping the old cover_id when editing an
 *                   unchanged identifier) and warn the user
 * Title and author are required, but may be left blank when an ISBN/OLID
 * is given, so Open Library can fill them in.
 */
async function prepareBook(body, existing = null) {
  const { form, data, errors } = readBookForm(body);
  if (Object.keys(errors).length > 0) return { form, errors };

  let warning = null;
  const lookup = await lookupOpenLibrary(data);
  if (lookup.status === "found") {
    data.cover_id = lookup.book.coverId;
    if (!data.title) data.title = lookup.book.title;
    if (!data.author) data.author = lookup.book.author;
  } else if (lookup.status === "not-found") {
    warning = "ol-not-found";
  } else if (lookup.status === "unavailable") {
    warning = "ol-unavailable";
    if (existing && existing.isbn === data.isbn && existing.olid === data.olid) {
      data.cover_id = existing.cover_id;
    }
  }

  const hasIdentifier = Boolean(data.isbn || data.olid);
  const blankHint = hasIdentifier ? " Open Library couldn't fill it in for you." : "";
  if (!data.title) errors.title = `Title is required.${blankHint}`;
  if (!data.author) errors.author = `Author is required.${blankHint}`;
  if (Object.keys(errors).length > 0) return { form, errors };

  return { data, warning };
}

/**
 * True when an error means PostgreSQL itself is unavailable or misconfigured
 * (as opposed to a bad value or a bug in our SQL). SQLSTATE classes:
 * 08 connection, 28 authentication, 3D unknown database, 53 resources,
 * 57P server shutting down; 42P01 = the books table is missing.
 */
function isConnectionError(err) {
  const code = String(err.code || "");
  return (
    /^(08|28|3D|53|57P)/.test(code) ||
    code === "42P01" ||
    ["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "EHOSTUNREACH"].includes(code) ||
    /timeout exceeded when trying to connect|Connection terminated/i.test(err.message || "")
  );
}

/**
 * Translate a PostgreSQL error into a message for the form.
 * Constraint violations are the user's to fix (400); anything else is a
 * server or connection problem (503) and is logged in full.
 */
function describeDbError(err, action) {
  const userFixable = {
    23514: "One of the values breaks a database rule (check the rating, ISBN and Open Library ID).",
    22001: "One of the values is too long.",
    22007: "The date read isn't valid.",
    22008: "The date read is out of range.",
  };
  if (userFixable[err.code]) {
    console.warn(`[db] ${action} rejected (${err.code}): ${err.message}`);
    return { status: 400, message: userFixable[err.code] };
  }
  if (isConnectionError(err)) console.error(`[db] ${action} failed: ${describeError(err)}`);
  else console.error(`[db] ${action} failed:`, err); // full stack for real bugs
  return isConnectionError(err)
    ? {
        status: 503,
        message:
          "The database couldn't be reached, so nothing was saved. Your input is still below. Please try again in a moment.",
      }
    : {
        status: 500,
        message: "Something went wrong while saving, so nothing was saved. Your input is still below.",
      };
}

/** Render the add/edit form, keeping the user's input. */
function renderForm(res, view, { status = 200, form, errors = {}, formError = null, book = null }) {
  res.status(status).render(view, { form, errors, formError, book, today: today() });
}

/** Build a redirect URL back to the list, keeping the current sort. */
function listUrl(params) {
  const query = new URLSearchParams(
    Object.entries(params).filter(([, value]) => value)
  ).toString();
  return query ? `/?${query}` : "/";
}

/** Fetch one book by id, or null. Database errors propagate to the caller. */
async function findBook(id) {
  const { rows } = await pool.query(`SELECT ${BOOK_COLUMNS} FROM books WHERE id = $1`, [id]);
  return rows[0] || null;
}

// ---------------------------------------------------------------------
// Routes: READ
// ---------------------------------------------------------------------

// GET / — list every book, sorted by ?sort=recency|rating|title
app.get("/", async (req, res) => {
  const requested = typeof req.query.sort === "string" ? req.query.sort : "";
  const sort = Object.hasOwn(SORT_OPTIONS, requested) ? requested : DEFAULT_SORT;

  let books = [];
  let dbError = null;
  try {
    // Safe interpolation: orderBy comes from our own SORT_OPTIONS object.
    const { rows } = await pool.query(
      `SELECT ${BOOK_COLUMNS} FROM books ORDER BY ${SORT_OPTIONS[sort].orderBy}`
    );
    books = rows.map(decorateBook);
  } catch (err) {
    console.error("[db] Failed to load books:", describeError(err));
    dbError =
      "Your books couldn't be loaded because the database isn't reachable. Check that PostgreSQL is running and your .env settings are correct, then refresh.";
    res.status(503);
  }

  res.render("index", {
    books,
    sort,
    sortOptions: SORT_OPTIONS,
    notice: NOTICES[req.query.notice] || null,
    warning: WARNINGS[req.query.warning] || null,
    dbError,
  });
});

// ---------------------------------------------------------------------
// Routes: CREATE
// ---------------------------------------------------------------------

// GET /books/new — empty form (today's date pre-filled)
app.get("/books/new", (req, res) => {
  renderForm(res, "new", {
    form: { title: "", author: "", isbn: "", olid: "", rating: "", date_read: today(), notes: "" },
  });
});

// POST /books — validate, verify with Open Library, then INSERT
app.post("/books", async (req, res) => {
  const { form, errors, data, warning } = await prepareBook(req.body);
  if (errors) {
    return renderForm(res, "new", {
      status: 422,
      form,
      errors,
      formError: "Please fix the highlighted fields.",
    });
  }

  try {
    // Parameterized query: values are sent separately from the SQL text,
    // so they can never change the meaning of the query (no SQL injection).
    await pool.query(
      `INSERT INTO books (title, author, isbn, olid, cover_id, rating, date_read, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [data.title, data.author, data.isbn, data.olid, data.cover_id, data.rating, data.date_read, data.notes]
    );
  } catch (err) {
    const { status, message } = describeDbError(err, "insert");
    return renderForm(res, "new", { status, form: readBookForm(req.body).form, formError: message });
  }

  res.redirect(303, listUrl({ notice: "created", warning }));
});

// ---------------------------------------------------------------------
// Routes: UPDATE
// ---------------------------------------------------------------------

// GET /books/:id/edit — form pre-filled from the database
app.get("/books/:id/edit", async (req, res, next) => {
  const id = parseId(req.params.id);
  const book = id && (await findBook(id)); // DB errors go to the error handler
  if (!book) return next(); // falls through to the 404 handler

  renderForm(res, "edit", {
    book: decorateBook(book),
    form: {
      title: book.title,
      author: book.author,
      isbn: book.isbn || "",
      olid: book.olid || "",
      rating: String(book.rating),
      date_read: book.date_read,
      notes: book.notes,
    },
  });
});

// POST /books/:id/edit — validate, verify, then UPDATE
// (HTML forms can only send GET and POST, so updates use POST.)
app.post("/books/:id/edit", async (req, res, next) => {
  const id = parseId(req.params.id);
  const existing = id && (await findBook(id));
  if (!existing) return next();

  const book = decorateBook(existing);
  const { form, errors, data, warning } = await prepareBook(req.body, existing);
  if (errors) {
    return renderForm(res, "edit", {
      status: 422,
      book,
      form,
      errors,
      formError: "Please fix the highlighted fields.",
    });
  }

  try {
    const { rowCount } = await pool.query(
      `UPDATE books
          SET title = $1, author = $2, isbn = $3, olid = $4, cover_id = $5,
              rating = $6, date_read = $7, notes = $8, updated_at = NOW()
        WHERE id = $9`,
      [data.title, data.author, data.isbn, data.olid, data.cover_id, data.rating, data.date_read, data.notes, id]
    );
    // The book may have been deleted (e.g. in another tab) after we loaded it.
    if (rowCount === 0) return res.redirect(303, listUrl({ warning: "already-deleted" }));
  } catch (err) {
    const { status, message } = describeDbError(err, "update");
    return renderForm(res, "edit", { status, book, form: readBookForm(req.body).form, formError: message });
  }

  res.redirect(303, listUrl({ notice: "updated", warning }));
});

// ---------------------------------------------------------------------
// Routes: DELETE
// ---------------------------------------------------------------------

// POST /books/:id/delete
app.post("/books/:id/delete", async (req, res, next) => {
  const id = parseId(req.params.id);
  if (!id) return next();

  const { rowCount } = await pool.query("DELETE FROM books WHERE id = $1", [id]);
  res.redirect(303, listUrl(rowCount > 0 ? { notice: "deleted" } : { warning: "already-deleted" }));
});

// ---------------------------------------------------------------------
// Routes: JSON API (used by the "Look up" button on the form)
// ---------------------------------------------------------------------

// GET /api/lookup?isbn=… or ?olid=… — query Open Library through Axios
// and return a small, predictable JSON object to the browser.
app.get("/api/lookup", async (req, res) => {
  const rawIsbn = typeof req.query.isbn === "string" ? req.query.isbn.trim() : "";
  const rawOlid = typeof req.query.olid === "string" ? req.query.olid.trim() : "";

  const isbn = rawIsbn ? normalizeIsbn(rawIsbn) : null;
  const olid = !isbn && rawOlid ? normalizeOlid(rawOlid) : null;

  if (!isbn && !olid && !rawOlid) {
    return res.status(400).json({ error: "Enter an ISBN or Open Library ID to look up." });
  }
  if (isbn && !isValidIsbn(isbn)) {
    return res.status(400).json({ error: "That isn't a valid ISBN-10 or ISBN-13." });
  }
  if (!isbn && !olid) {
    return res.status(400).json({ error: "That isn't a valid Open Library ID (e.g. OL7353617M)." });
  }

  const result = await lookupOpenLibrary({ isbn, olid });
  if (result.status === "not-found") {
    return res.status(404).json({ error: "Open Library has no book with that identifier." });
  }
  if (result.status !== "found") {
    return res
      .status(502)
      .json({ error: "Open Library isn't responding right now. You can still fill in the details yourself." });
  }

  const { book } = result;
  res.json({
    title: book.title,
    author: book.author,
    olid: book.olid,
    firstPublishYear: book.firstPublishYear,
    coverUrl: coverUrl({ cover_id: book.coverId, isbn, olid }, "M"),
  });
});

// ---------------------------------------------------------------------
// Error handling
// ---------------------------------------------------------------------

// 404 for any route not matched above (and for unknown book ids).
app.use((req, res) => {
  res.status(404).render("error", {
    status: 404,
    title: "Page not found",
    message: "That page or book doesn't exist. It may have been deleted.",
  });
});

// Central error handler. Express 5 forwards errors thrown in async route
// handlers here automatically, so a failed query never crashes the server.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  // Errors with a 4xx status come from bad requests (e.g. a malformed body).
  const isDbError = isConnectionError(err);
  const clientError = err.status >= 400 && err.status < 500;
  const status = isDbError ? 503 : clientError ? err.status : 500;

  if (isDbError) console.error(`[db] ${req.method} ${req.originalUrl}: ${describeError(err)}`);
  else if (clientError) console.warn(`[app] ${req.method} ${req.originalUrl}: ${err.message}`);
  else console.error(`[app] ${req.method} ${req.originalUrl} failed:`, err); // full stack

  if (res.headersSent) return next(err);

  const pages = {
    503: ["Database unavailable", "The database isn't reachable right now. Check that PostgreSQL is running, then try again."],
    413: ["Too much text", "That submission was too large. Please shorten your notes and try again."],
    500: ["Something went wrong", "An unexpected error happened. It has been logged. Please try again."],
  };
  const [title, message] = pages[status] || ["Bad request", "The request couldn't be understood."];

  res.status(status).render("error", { status, title, message }, (renderErr, html) => {
    // Last resort if the error page itself fails to render.
    if (renderErr) {
      console.error("[app] Error page failed to render:", renderErr);
      return res.type("text").send("Something went wrong.");
    }
    res.send(html);
  });
});

process.on("unhandledRejection", (reason) => {
  console.error("[app] Unhandled promise rejection:", reason);
});

// ---------------------------------------------------------------------
// Start-up
// ---------------------------------------------------------------------

/** Check the database once at start-up and print a helpful hint if it fails. */
async function checkDatabase() {
  try {
    const { rows } = await pool.query("SELECT COUNT(*)::int AS count FROM books");
    console.log(`[db] Connected to "${pool.options.database}" (${rows[0].count} books).`);
  } catch (err) {
    const hints = {
      "3D000": `Database "${pool.options.database}" doesn't exist. Create it: createdb -U ${pool.options.user} ${pool.options.database}`,
      "42P01": "Table \"books\" doesn't exist. Run: psql -U <user> -d book_notes -f schema.sql",
      "28P01": "Wrong PostgreSQL username or password. Check PG_USER / PG_PASSWORD in .env.",
      "28000": "PostgreSQL rejected the login. Check PG_USER / PG_PASSWORD in .env.",
      ECONNREFUSED: "PostgreSQL isn't running, or PG_HOST / PG_PORT in .env are wrong.",
    };
    console.warn(`[db] Start-up check failed: ${describeError(err)}`);
    console.warn(`[db] Hint: ${hints[err.code] || "Check your .env settings."}`);
    console.warn("[db] The server will keep running and show an error page until the database is available.");
  }
}

const server = app.listen(PORT, () => {
  console.log(`Book Notes running at http://localhost:${PORT}`);
  checkDatabase();
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`[app] Port ${PORT} is already in use. Set a different PORT in .env.`);
  } else {
    console.error("[app] Server error:", err);
  }
  process.exit(1);
});

// Close connections cleanly on Ctrl+C / kill.
function shutdown(signal) {
  console.log(`\n${signal} received, shutting down…`);
  server.close(() => pool.end().finally(() => process.exit(0)));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
