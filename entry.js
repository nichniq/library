// =============================================================================
// New Entry — transaction form + books added one at a time (by ISBN, LCCN or
// title, with listed cost and provenance) → JSON outputs
//
// Architecture mirrors catalog.js:
//   - Pure data transformations where possible.
//   - State is held in a single `state` object; `render_outputs()` is a
//     pure projection of state into the three readonly textareas.
//   - Mutations are confined to event handlers.
// =============================================================================

import {
  isbn10_to_13,
  isbn13_to_10,
  normalize_lccn,
  parse_isbns,
} from "./isbn.js";

// ---- Existing catalog data (used for dedup, collision detection, locations) -

const load_json = (path) =>
  fetch(path)
    .then((r) => (r.ok ? r.json() : []))
    .catch(() => []);

const load_existing = async () => {
  const [books, locations] = await Promise.all([
    load_json("./books.json"),
    load_json("./locations.json"),
  ]);
  return { books, locations };
};

// Index existing books by ISBN-13, LCCN and title for fast lookup.
const index_books = (books) => {
  const by_isbn13 = new Map();
  const by_lccn = new Map();
  const by_title = new Map();
  for (const b of books) {
    if (b.lccn) by_lccn.set(b.lccn, b);
    if (b.isbn13) by_isbn13.set(b.isbn13, b);
    if (b.isbn10) by_isbn13.set(isbn10_to_13(b.isbn10) ?? "", b);
    if (b.title) {
      if (!by_title.has(b.title)) by_title.set(b.title, []);
      by_title.get(b.title).push(b);
    }
  }
  return { by_isbn13, by_lccn, by_title };
};


// ---- API key persistence ---------------------------------------------------

const KEY_STORAGE = "google_books_api_key";

const load_api_key = () => {
  try {
    return localStorage.getItem(KEY_STORAGE) ?? "";
  } catch {
    return "";
  }
};

const save_api_key = (key) => {
  try {
    if (key) localStorage.setItem(KEY_STORAGE, key);
    else localStorage.removeItem(KEY_STORAGE);
  } catch { /* private mode etc. */ }
};


// ---- Lookups ---------------------------------------------------------------

const google_books_url = (isbn, key) => {
  const base = `https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn}`;
  return key ? `${base}&key=${encodeURIComponent(key)}` : base;
};

const lookup_google = async (isbn, key) => {
  const r = await fetch(google_books_url(isbn, key));
  if (!r.ok) {
    if (r.status === 429 || r.status === 403) {
      throw new Error("Google Books quota exceeded; falling back");
    }
    throw new Error(`Google Books ${r.status}`);
  }
  const data = await r.json();
  const item = data.items?.[0];
  if (!item) return null;
  const v = item.volumeInfo ?? {};
  const ids = v.industryIdentifiers ?? [];
  const find_id = (type) => ids.find((x) => x.type === type)?.identifier ?? null;
  return {
    title: v.title ?? null,
    subtitle: v.subtitle ?? null,
    isbn10: find_id("ISBN_10"),
    isbn13: find_id("ISBN_13"),
    language: v.language ?? null,
    source: "google",
  };
};

// `bibkey` is "ISBN:…" or "LCCN:…" (values are already normalized, so they
// need no escaping).
const lookup_openlibrary = async (bibkey) => {
  const r = await fetch(
    `https://openlibrary.org/api/books?bibkeys=${bibkey}&format=json&jscmd=data`,
  );
  if (!r.ok) throw new Error(`Open Library ${r.status}`);
  const data = await r.json();
  const rec = data[bibkey];
  if (!rec) return null;
  const ids = rec.identifiers ?? {};
  return {
    title: rec.title ?? null,
    subtitle: rec.subtitle ?? null,
    isbn10: ids.isbn_10?.[0] ?? null,
    isbn13: ids.isbn_13?.[0] ?? null,
    lccn: ids.lccn?.[0] ?? null,
    language: null,
    source: "openlibrary",
  };
};

// LCCNs can only be looked up through Open Library (Google Books has no LCCN
// search, and loc.gov doesn't allow requests from a browser page).
const lookup_lccn = async (lccn) => {
  try {
    const result = await lookup_openlibrary(`LCCN:${lccn}`);
    return result ?? { not_found: true, errors: [] };
  } catch (e) {
    return { not_found: true, errors: [e.message] };
  }
};

// Try Google first if we have a key, otherwise Open Library first
// (Google works without a key but limits are tight per-IP).
const lookup_with_fallback = async (isbn, key) => {
  const providers = key
    ? [() => lookup_google(isbn, key), () => lookup_openlibrary(`ISBN:${isbn}`)]
    : [() => lookup_openlibrary(`ISBN:${isbn}`), () => lookup_google(isbn, null)];

  const errors = [];
  for (const provider of providers) {
    try {
      const result = await provider();
      if (result) return result;
    } catch (e) {
      errors.push(e.message);
    }
  }
  return { not_found: true, errors };
};

// Fill in missing ISBN-10/13 from the query and via 10↔13 conversion.
const backfill_isbns = (record, query) => {
  const query_len = query.length;
  let isbn10 = record.isbn10 ?? (query_len === 10 ? query : null);
  let isbn13 = record.isbn13 ?? (query_len === 13 ? query : null);
  if (!isbn13 && isbn10) isbn13 = isbn10_to_13(isbn10);
  if (!isbn10 && isbn13) isbn10 = isbn13_to_10(isbn13);
  return { ...record, isbn10, isbn13 };
};


// ---- State -----------------------------------------------------------------
//
// `state.books` is the array of editable book records, in the order added
//    (the page shows them newest first; the JSON keeps this order).
// `state.txn` holds the transaction form values.
// `state.new_location` holds the inline new-location form values, used iff
//    `state.txn.location_id === "__new__"`.

const TXN_TYPES = [
  ["purchased", "Purchased"],
  ["given", "Given (to me)"],
  ["gifted", "Gifted"],
  ["ordered", "Ordered"],
  ["found", "Found"],
  ["inherited", "Inherited"],
  ["won", "Won"],
  ["gave", "Gave (away)"],
  ["stolen", "Stolen"],
];

const new_state = () => ({
  books: [],
  txn: {
    type: "purchased",
    date: today_string(),
    cost: "",
    location_id: "",
    giver: "",
    receiver: "",
    note: "",
  },
  new_location: {
    id: "",
    name: "",
    address: "",
    type: "bookstore",
    note: "",
  },
});

const today_string = () => {
  const d = new Date();
  const month = d.toLocaleString("en-US", { month: "long" });
  return `${month} ${d.getDate()}, ${d.getFullYear()}`;
};


// ---- Book record helpers ---------------------------------------------------
//
// A "book record" in state is an editable object with the same fields we'd
// output to books.json, plus the per-book transaction fields (`cost`,
// `provenance`) and UI bookkeeping: a stable `uid`, how it was added
// (`added_by` + `query`), and lookup state (`pending`, `not_found`).

const PROVENANCES = ["new", "used"];

let next_uid = 1;

const new_record = (fields) => ({
  uid: next_uid++,
  added_by: "title", // "isbn" | "lccn" | "title"
  query: "",
  title: "",
  subtitle: "",
  isbn10: null,
  isbn13: null,
  lccn: null,
  language: null,
  disambiguation: "",
  note: "",
  cost: "",
  provenance: "",
  source: null,
  pending: false,
  not_found: false,
  lookup_errors: [],
  ...fields,
});

// Merge a lookup result into a pending record (mutates it).
const apply_lookup = (record, lookup) => {
  record.pending = false;
  if (lookup.not_found) {
    record.not_found = true;
    record.lookup_errors = lookup.errors ?? [];
    return;
  }
  record.title = lookup.title ?? "";
  record.subtitle = lookup.subtitle ?? "";
  record.language = lookup.language;
  record.source = lookup.source;
  record.isbn10 = lookup.isbn10 ?? record.isbn10;
  record.isbn13 = lookup.isbn13 ?? record.isbn13;
  if (record.added_by === "isbn") Object.assign(record, backfill_isbns(record, record.query));
  if (record.added_by === "lccn") record.lccn = lookup.lccn ?? record.lccn;
};

// Flags shown on a card, computed from its current fields.
const record_flags = (record, existing_index) => {
  const isbn13 = record.isbn13 || isbn10_to_13(record.isbn10);
  const existing =
    (isbn13 && existing_index.by_isbn13.get(isbn13)) ||
    (record.lccn && existing_index.by_lccn.get(record.lccn)) ||
    null;
  const duplicate = !!existing;
  // A book that's already in books.json shouldn't collide with itself.
  const same_title = existing_index.by_title.get(record.title) ?? [];
  const title_collision = same_title.some((b) => b !== existing);
  const id_hint = record.isbn13 || (record.lccn ? `lccn ${record.lccn}` : "");
  return {
    duplicate,
    title_collision,
    suggested_disambiguation: title_collision && id_hint
      ? `${record.title} (${id_hint})`
      : "",
  };
};

// Strip fields we don't want in the final book JSON.
const book_record_to_json = (record) => {
  const out = { title: record.title };
  if (record.subtitle) out.subtitle = record.subtitle;
  if (record.isbn10) out.isbn10 = record.isbn10;
  if (record.isbn13) out.isbn13 = record.isbn13;
  if (record.lccn) out.lccn = record.lccn;
  if (record.language && record.language !== "en") out.language = record.language;
  if (record.disambiguation) out.disambiguation = record.disambiguation;
  if (record.note) out.note = record.note;
  return out;
};

// How a book is referenced in a transaction: `{ disambiguation }` if set,
// otherwise `{ title }`, plus the per-book listed `cost` (pre-tax) if given.
const book_reference = (record) => {
  const out = record.disambiguation
    ? { disambiguation: record.disambiguation }
    : { title: record.title };
  if (record.cost) out.cost = record.cost;
  if (record.provenance) out.provenance = record.provenance;
  return out;
};


// ---- Transaction → JSON ----------------------------------------------------

// A book goes into the JSON once its lookup is done and it has a title.
const is_ready = (record) => !record.pending && !!record.title;

const txn_to_json = (state) => {
  const { txn, books, new_location } = state;
  const book_refs = books.filter(is_ready).map(book_reference);

  const out = { type: txn.type };

  // Location/giver/receiver depend on type.
  if (["purchased", "ordered", "found"].includes(txn.type)) {
    const loc_id = txn.location_id === "__new__" ? new_location.id : txn.location_id;
    if (loc_id) out.location = loc_id;
  }
  if (["given", "gifted", "inherited", "won"].includes(txn.type) && txn.giver) {
    out.giver = txn.giver;
  }
  if (txn.type === "gave" && txn.receiver) {
    out.receiver = txn.receiver;
  }

  if (txn.date) out.date = txn.date;
  out.books = book_refs;
  if (txn.cost) out.cost = txn.cost;
  if (txn.note) out.note = txn.note;
  return out;
};

const new_location_to_json = (loc) => {
  if (!loc.id || !loc.name) return null;
  const out = { id: loc.id, name: loc.name };
  if (loc.address) out.address = loc.address;
  if (loc.type) out.type = loc.type;
  if (loc.note) out.note = loc.note;
  return out;
};


// ---- DOM helpers -----------------------------------------------------------

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

// Create an element with attributes and children (children may be strings).
const el = (tag, attrs = {}, ...children) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, "");
    else if (v != null && v !== false) e.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    e.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return e;
};


// ---- Rendering: provenance picker ------------------------------------------
//
// new/used radios plus a ✕ that clears the choice (shown only when one is
// picked). Used on each card and in the Add book box.

const provenance_controls = (name, value, on_pick) => [
  ...PROVENANCES.map((option) =>
    el("label", { class: "inline" },
      el("input", {
        type: "radio",
        name,
        value: option,
        checked: value === option,
        onchange: () => on_pick(option),
      }),
      option,
    ),
  ),
  value
    ? el("button", {
        class: "clear",
        type: "button",
        title: "Clear provenance",
        "aria-label": "Clear provenance",
        onclick: () => on_pick(""),
      }, "✕")
    : null,
];


// ---- Rendering: book cards -------------------------------------------------
//
// Cards are drawn newest first. Each is keyed by the record's `uid` (not its
// position), so one card can be redrawn in place when its lookup finishes
// without disturbing typing in the others.

const render_books = (ctx) => {
  $("#results").replaceChildren(
    ...[...ctx.state.books].reverse().map((book) => render_book_card(book, ctx)),
  );
};

const refresh_book_card = (book, ctx) => {
  $(`#results > li[data-uid="${book.uid}"]`)?.replaceWith(render_book_card(book, ctx));
};

const card_label = (book) => {
  const how = {
    isbn: `ISBN: ${book.query}`,
    lccn: `LCCN: ${book.query}`,
    title: "Added by title",
  }[book.added_by];
  return book.source ? `${how} · ${book.source}` : how;
};

const remove_button = (book, ctx) =>
  el("button", {
    class: "remove",
    type: "button",
    onclick: () => {
      const i = ctx.state.books.findIndex((b) => b.uid === book.uid);
      if (i !== -1) ctx.state.books.splice(i, 1);
      ctx.on_change();
    },
  }, "Remove ✕");

// The hint lines under a card's header. Redrawn on every edit so they track
// the title and IDs as you type.
const card_hints = (book, ctx) => {
  const flags = record_flags(book, ctx.existing_index);
  const hints = [];
  if (!book.title) {
    const why = book.not_found
      ? `No record found${book.lookup_errors.length ? ` (${book.lookup_errors.join("; ")})` : ""}. `
      : "";
    hints.push(el("p", { class: "disambig-hint warn" },
      `${why}Enter the title — this book is left out of the JSON until it has one.`));
  }
  const notes = [];
  if (flags.duplicate) notes.push("Already in books.json (matching ISBN or LCCN)");
  if (flags.title_collision && !book.disambiguation) {
    notes.push("Title collides with existing book(s) — consider disambiguation");
  }
  if (notes.length) hints.push(el("p", { class: "disambig-hint" }, notes.join(" · ")));
  return hints;
};

const render_book_card = (book, ctx) => {
  const id = (prefix) => `${prefix}-${book.uid}`;

  if (book.pending) {
    return el("li", { class: "card pending", "data-uid": book.uid },
      el("header", {},
        el("span", { class: "query" }, card_label(book)),
        remove_button(book, ctx),
      ),
      el("p", { class: "pending-msg" }, "Looking up…"),
    );
  }

  const hints_box = el("div", { class: "hints" }, card_hints(book, ctx));
  const needs_title = () => book.not_found && !book.title;
  let card = null;
  const update = (field, value) => {
    book[field] = value;
    hints_box.replaceChildren(...card_hints(book, ctx));
    card.classList.toggle("not-found", needs_title());
    ctx.on_change({ skip_book_render: true });
  };
  const text_field = (prefix, label, field, attrs = {}) =>
    el("div", { class: attrs.full ? "full" : "" },
      el("label", { for: id(prefix) }, label),
      el("input", {
        id: id(prefix),
        type: "text",
        class: attrs.serif ? "serif" : null,
        placeholder: attrs.placeholder ?? null,
        value: book[field] ?? "",
        oninput: (e) => update(field, e.target.value),
      }),
    );

  const flags = record_flags(book, ctx.existing_index);

  card = el("li", {
    class: `card${needs_title() ? " not-found" : ""}`,
    "data-uid": book.uid,
  },
    el("header", {},
      el("span", { class: "query" }, card_label(book)),
      remove_button(book, ctx),
    ),
    hints_box,

    el("div", { class: "field-grid" },
      text_field("t", "Title", "title", { full: true, serif: true }),
      text_field("s", "Subtitle", "subtitle", { full: true, serif: true }),
      text_field("i13", "ISBN-13", "isbn13"),
      text_field("i10", "ISBN-10", "isbn10"),
      text_field("l", "LCCN", "lccn"),
      text_field("c", "Listed cost (optional, pre-tax)", "cost", { placeholder: "$12.00" }),
      el("div", {},
        el("span", { class: "field-label" }, "Provenance (optional)"),
        el("div", { class: "radio-row provenance-row" },
          provenance_controls(id("p"), book.provenance, (value) => {
            book.provenance = value;
            refresh_book_card(book, ctx);
            ctx.on_change({ skip_book_render: true });
          }),
        ),
      ),
      el("div", { class: "full" },
        el("label", { for: id("d") },
          "Disambiguation (used as the txn reference if set)",
        ),
        el("input", {
          id: id("d"),
          type: "text",
          placeholder: flags.suggested_disambiguation
            ? `Suggested: ${flags.suggested_disambiguation}`
            : "(leave blank unless title collides)",
          value: book.disambiguation ?? "",
          oninput: (e) => update("disambiguation", e.target.value),
        }),
        flags.suggested_disambiguation && !book.disambiguation
          ? el("button", {
              class: "secondary",
              type: "button",
              style: "margin-top: 0.35rem;",
              onclick: () => {
                book.disambiguation = flags.suggested_disambiguation;
                refresh_book_card(book, ctx);
                ctx.on_change({ skip_book_render: true });
              },
            }, `Use suggested`)
          : null,
      ),
      el("div", { class: "full" },
        el("label", { for: id("n") }, "Note (optional, goes in books.json)"),
        el("textarea", {
          id: id("n"),
          rows: 2,
          oninput: (e) => update("note", e.target.value),
        }, book.note ?? ""),
      ),
    ),
  );
  return card;
};


// ---- Rendering: location picker -------------------------------------------

const render_location_dropdown = (state, locations, on_change) => {
  const input = $("#txn-location");
  const dropdown = $("#location-dropdown");
  const picker = $("#location-picker");
  const query = input.value.trim().toLowerCase();

  const matches = locations
    .filter((l) =>
      !query
        ? true
        : l.name.toLowerCase().includes(query) ||
          l.id.toLowerCase().includes(query) ||
          (l.address ?? "").toLowerCase().includes(query),
    )
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 25);

  const items = [
    ...matches.map((loc) =>
      el("button", {
        type: "button",
        onclick: () => {
          state.txn.location_id = loc.id;
          input.value = loc.name;
          picker.classList.remove("open");
          $("#new-location").hidden = true;
          on_change();
        },
      },
        loc.name,
        el("span", { class: "id" }, loc.id),
      ),
    ),
    // "Online" pseudo-location
    !query || "online".includes(query)
      ? el("button", {
          type: "button",
          onclick: () => {
            state.txn.location_id = "online";
            input.value = "Online";
            picker.classList.remove("open");
            $("#new-location").hidden = true;
            on_change();
          },
        }, "Online", el("span", { class: "id" }, "online"))
      : null,
    el("button", {
      type: "button",
      class: "add-new",
      onclick: () => {
        state.txn.location_id = "__new__";
        input.value = "+ New location…";
        picker.classList.remove("open");
        $("#new-location").hidden = false;
        $("#new-loc-id").focus();
        on_change();
      },
    }, "+ Add new location…"),
  ].filter(Boolean);

  dropdown.replaceChildren(...items);
};


// ---- Rendering: txn type → which extra fields show ------------------------

const render_txn_type_fields = (state) => {
  const type = state.txn.type;
  const uses_location = ["purchased", "ordered", "found"].includes(type);
  $("#location-field").hidden = !uses_location;
  $("#giver-field").hidden = !["given", "gifted", "inherited", "won"].includes(type);
  $("#receiver-field").hidden = type !== "gave";
  // If we're not using location at all, also hide the new-location form.
  if (!uses_location) $("#new-location").hidden = true;
};


// ---- Rendering: the three output JSON blobs --------------------------------

const fmt_json = (value) => JSON.stringify(value, null, 2);

// One-line object, e.g. `{ "title": "Gem", "cost": "$8.00" }`, matching how
// book entries are written in transactions.json.
const fmt_inline = (obj) =>
  "{ " + Object.entries(obj)
    .map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`)
    .join(", ") + " }";

// Pretty-print a transaction, but keep each `books[]` entry on one line.
const fmt_txn = (txn) => {
  const placeholder = (i) => `__book_${i}__`;
  const text = fmt_json({ ...txn, books: txn.books.map((_, i) => placeholder(i)) });
  return txn.books.reduce(
    (out, book, i) => out.replace(JSON.stringify(placeholder(i)), fmt_inline(book)),
    text,
  );
};

const render_outputs = (state) => {
  const books_json = state.books.filter(is_ready).map(book_record_to_json);

  // Render books as a comma-separated list of objects (suitable for pasting
  // inside an existing array). Each item gets indented two spaces.
  const books_text = books_json.length
    ? books_json
        .map((b) => fmt_json(b).split("\n").map((l) => "  " + l).join("\n"))
        .join(",\n") + ","
    : "";
  $("#out-books").value = books_text;

  // Always shown, so the transaction can be filled in before any books.
  const txn_text =
    fmt_txn(txn_to_json(state)).split("\n").map((l) => "  " + l).join("\n") + ",";
  $("#out-txn").value = txn_text;

  const type_uses_location = ["purchased", "ordered", "found"].includes(state.txn.type);
  const loc_json = type_uses_location && state.txn.location_id === "__new__"
    ? new_location_to_json(state.new_location)
    : null;
  $("#out-location-block").hidden = !loc_json;
  $("#out-location").value = loc_json
    ? fmt_json(loc_json).split("\n").map((l) => "  " + l).join("\n") + ","
    : "";
};


// ---- Main wiring -----------------------------------------------------------

const main = async () => {
  const { books: existing_books, locations } = await load_existing();
  const existing_index = index_books(existing_books);

  const state = new_state();

  // --- API key wiring

  const key_input = $("#api-key");
  const key_status = $("#key-status");
  const update_key_status = () => {
    if (key_input.value) {
      key_status.textContent = `Key set (${key_input.value.length} chars). Saved locally.`;
      key_status.classList.add("set");
    } else {
      key_status.textContent = "No key set — using anonymous quota.";
      key_status.classList.remove("set");
    }
  };
  key_input.value = load_api_key();
  if (key_input.value) $("#advanced").open = true;
  update_key_status();
  key_input.addEventListener("input", () => {
    save_api_key(key_input.value.trim());
    update_key_status();
  });

  // --- Render functions tied to state

  const rerender = (opts = {}) => {
    if (!opts.skip_book_render) render_books(ctx);
    render_outputs(state);
  };
  // What the card renderers need: state, the catalog index, and a callback.
  const ctx = { state, existing_index, on_change: rerender };

  // --- Type radio buttons

  const type_row = $("#txn-type-row");
  type_row.replaceChildren(
    ...TXN_TYPES.map(([value, label]) =>
      el("label", { class: "inline" },
        el("input", {
          type: "radio",
          name: "txn-type",
          value,
          checked: value === state.txn.type ? "" : false,
          onchange: (e) => {
            state.txn.type = e.target.value;
            render_txn_type_fields(state);
            rerender();
          },
        }),
        label,
      ),
    ),
  );
  render_txn_type_fields(state);

  // --- Simple text fields wired into state.txn

  const wire_field = (id, key, source = "txn") => {
    const input = $(id);
    input.value = state[source][key];
    input.addEventListener("input", (e) => {
      state[source][key] = e.target.value;
      rerender({ skip_book_render: true });
    });
  };

  wire_field("#txn-date", "date");
  wire_field("#txn-cost", "cost");
  wire_field("#txn-giver", "giver");
  wire_field("#txn-receiver", "receiver");
  wire_field("#txn-note", "note");

  wire_field("#new-loc-id", "id", "new_location");
  wire_field("#new-loc-name", "name", "new_location");
  wire_field("#new-loc-address", "address", "new_location");
  wire_field("#new-loc-note", "note", "new_location");

  $("#new-loc-type").addEventListener("change", (e) => {
    state.new_location.type = e.target.value;
    rerender({ skip_book_render: true });
  });

  // --- Location picker

  const loc_input = $("#txn-location");
  const picker = $("#location-picker");
  loc_input.addEventListener("focus", () => {
    render_location_dropdown(state, locations, rerender);
    picker.classList.add("open");
  });
  loc_input.addEventListener("input", () => {
    render_location_dropdown(state, locations, rerender);
    picker.classList.add("open");
  });
  document.addEventListener("click", (e) => {
    if (!picker.contains(e.target)) picker.classList.remove("open");
  });

  // --- Add book box

  const add_value = $("#add-value");
  const add_cost = $("#add-cost");
  const add_status = $("#add-status");
  const ADD_HELP = add_status.textContent;
  // Provenance stays picked across adds (a used-bookstore trip is all used).
  let add_provenance = "";

  const render_add_provenance = () => {
    $("#add-provenance").replaceChildren(
      ...provenance_controls("add-provenance", add_provenance, (value) => {
        add_provenance = value;
        render_add_provenance();
      }).filter(Boolean),
    );
  };
  render_add_provenance();

  const show_add_status = (text, is_error = false) => {
    add_status.textContent = text;
    add_status.classList.toggle("error", is_error);
  };

  // Exactly one ISBN in the field (spaces and hyphens allowed), else null.
  const read_isbn = () => {
    const isbns = parse_isbns(add_value.value.replace(/[\s-]/g, ""));
    return isbns.length === 1 ? isbns[0] : null;
  };

  // Push a new record built from the Add box, then reset the box (keeping
  // provenance) for the next book.
  const add_record = (fields) => {
    const record = new_record({
      ...fields,
      cost: add_cost.value.trim(),
      provenance: add_provenance,
    });
    state.books.push(record);
    add_value.value = "";
    add_cost.value = "";
    show_add_status(ADD_HELP);
    add_value.focus();
    rerender();
    return record;
  };

  // Run a lookup for a pending record and redraw just its card.
  const finish_lookup = async (record, lookup_promise) => {
    apply_lookup(record, await lookup_promise);
    if (!state.books.includes(record)) return; // removed while loading
    refresh_book_card(record, ctx);
    render_outputs(state);
  };

  const add_by_isbn = () => {
    const isbn = read_isbn();
    if (!isbn) {
      show_add_status("Not a valid ISBN — enter one ISBN-10 or ISBN-13.", true);
      return;
    }
    const record = add_record({
      added_by: "isbn",
      query: isbn,
      ...backfill_isbns({}, isbn),
      pending: true,
    });
    finish_lookup(record, lookup_with_fallback(isbn, key_input.value.trim()));
  };

  const add_by_lccn = () => {
    const lccn = normalize_lccn(add_value.value);
    if (!lccn) {
      show_add_status("Not a valid LCCN (e.g. 76-77762 or 2001012345).", true);
      return;
    }
    const record = add_record({ added_by: "lccn", query: lccn, lccn, pending: true });
    finish_lookup(record, lookup_lccn(lccn));
  };

  const add_by_title = () => {
    const title = add_value.value.trim();
    if (!title) {
      show_add_status("Enter a title first.", true);
      return;
    }
    add_record({ added_by: "title", query: title, title });
  };

  $("#add-isbn").addEventListener("click", add_by_isbn);
  $("#add-lccn").addEventListener("click", add_by_lccn);
  $("#add-title").addEventListener("click", add_by_title);
  add_value.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    if (read_isbn()) add_by_isbn();
    else show_add_status("Enter only adds by ISBN — use Add by LCCN or Add by Title.", true);
  });

  // --- Copy buttons

  for (const btn of $$("button.copy")) {
    btn.addEventListener("click", async () => {
      const target = document.getElementById(btn.dataset.copy);
      const text = target.value;
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        target.select();
        document.execCommand("copy");
      }
      const original_text = btn.textContent;
      btn.textContent = "Copied ✓";
      btn.classList.add("copied");
      setTimeout(() => {
        btn.textContent = original_text;
        btn.classList.remove("copied");
      }, 1500);
    });
  }

  // First render
  rerender();
};

main().catch((err) => {
  console.error(err);
  document.body.insertAdjacentHTML(
    "afterbegin",
    `<p class="status error" style="padding:1rem;">Failed to load: ${err.message}</p>`,
  );
});
