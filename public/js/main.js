/**
 * Small progressive enhancements. Everything still works without
 * JavaScript; this only improves the experience.
 */
(function () {
  "use strict";

  // -------------------------------------------------------------------
  // 1. Cover fallback
  // Show the styled "paper cover" when an Open Library image fails to
  // load (404) or loads as a 1×1 placeholder.
  // -------------------------------------------------------------------
  function showFallback(img) {
    const fallback = img.parentElement.querySelector(".cover__fallback");
    if (fallback) fallback.hidden = false;
    img.remove();
  }

  function watchCover(img) {
    const check = () => {
      if (img.naturalWidth <= 1) showFallback(img);
    };
    img.addEventListener("error", () => showFallback(img));
    img.addEventListener("load", check);
    // The image may have finished (or failed) before this script ran.
    if (img.complete) check();
  }

  document.querySelectorAll("img[data-cover]").forEach(watchCover);

  // -------------------------------------------------------------------
  // 2. Confirm before deleting
  // -------------------------------------------------------------------
  document.querySelectorAll("form[data-confirm]").forEach((form) => {
    form.addEventListener("submit", (event) => {
      if (!window.confirm(form.dataset.confirm)) event.preventDefault();
    });
  });

  // -------------------------------------------------------------------
  // 3. "Look up" button on the add/edit form
  // Calls our own GET /api/lookup endpoint, which queries Open Library
  // with Axios on the server, then fills in empty title/author fields.
  // -------------------------------------------------------------------
  const button = document.getElementById("lookup-button");
  if (!button) return;

  const fields = {
    isbn: document.getElementById("isbn"),
    olid: document.getElementById("olid"),
    title: document.getElementById("title"),
    author: document.getElementById("author"),
  };
  const result = document.getElementById("lookup-result");
  button.hidden = false;

  function showResult(message, kind) {
    result.className = "lookup__result lookup__result--" + kind;
    result.textContent = message;
  }

  async function lookUp() {
    const isbn = fields.isbn.value.trim();
    const olid = fields.olid.value.trim();
    if (!isbn && !olid) {
      showResult("Enter an ISBN or Open Library ID first.", "error");
      fields.isbn.focus();
      return;
    }

    const params = new URLSearchParams(isbn ? { isbn } : { olid });
    button.disabled = true;
    button.textContent = "Looking up…";
    showResult("Searching Open Library…", "info");

    try {
      const response = await fetch("/api/lookup?" + params, {
        headers: { Accept: "application/json" },
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        showResult(data.error || "Lookup failed. You can still fill in the details yourself.", "error");
        return;
      }

      // Only fill fields the user hasn't typed into, so we never overwrite their work.
      const filled = [];
      if (data.title && !fields.title.value.trim()) { fields.title.value = data.title; filled.push("title"); }
      if (data.author && !fields.author.value.trim()) { fields.author.value = data.author; filled.push("author"); }
      if (data.olid && !fields.olid.value.trim()) { fields.olid.value = data.olid; filled.push("Open Library ID"); }

      // Build the preview with DOM methods (not innerHTML) so API text can't inject HTML.
      result.className = "lookup__result lookup__result--success";
      result.replaceChildren();
      if (data.coverUrl) {
        const img = document.createElement("img");
        img.src = data.coverUrl;
        img.alt = "";
        img.addEventListener("error", () => img.remove());
        img.addEventListener("load", () => { if (img.naturalWidth <= 1) img.remove(); });
        result.append(img);
      }
      const text = document.createElement("p");
      const strong = document.createElement("strong");
      strong.textContent = data.title || "Untitled";
      text.append("Found: ", strong);
      if (data.author) text.append(" by " + data.author);
      if (data.firstPublishYear) text.append(" (" + data.firstPublishYear + ")");
      text.append(
        filled.length
          ? ". Filled in: " + filled.join(", ") + "."
          : ". Your existing title and author were kept."
      );
      result.append(text);
    } catch (err) {
      console.warn("Lookup request failed", err);
      showResult("Couldn't reach the server. Check your connection and try again.", "error");
    } finally {
      button.disabled = false;
      button.textContent = "Look up";
    }
  }

  button.addEventListener("click", lookUp);
  // Pressing Enter in the ISBN/OLID boxes runs the lookup instead of submitting the form.
  [fields.isbn, fields.olid].forEach((input) =>
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        lookUp();
      }
    })
  );
})();
