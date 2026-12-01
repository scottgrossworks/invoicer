# INVOICER / Leedz Chrome Extension — STATUS

_Last updated: 2026-11-09_

Context handoff for the next Claude session. Read this before touching the extension.

---

## Golden rules (violating these is how bugs got reintroduced for months)

1. **Two trees, keep them identical.** Source = `client/` (e.g. `client/js/...`). Loaded/tested build = `client/dist/` (the user loads the unpacked extension from `client/dist`). **Every code edit must be made in `client/` AND copied to `client/dist/`** (`cp <src> <dist>` then `diff -q` to confirm identical). `build.bat` regenerates `dist` from source, so **source is canonical** — but the user runs `dist` live, so patch both or the user won't see the fix.
2. **`build.bat`** (`client/build.bat`) copies `css/`, `lib/`, `icons/`, `js/` (excludes `TMP/`, `*.md`, `*.txt`, `*.copy.js`), `manifest.json`, root `*.html`, `leedz_config.json`, `invoicer_config.json`, `LLM_KEY.json`, `DOCS/VALUE_PROP.md`. It also builds a sanitized distribution ZIP (swaps in `*.template.*`). So any file under those paths in source is picked up on rebuild.
3. **Prompts live in JSON, never hardcoded.** LLM prompts are in `client/leedz_config.json` (`gmailParser.systemPrompt`, `clientParser.systemPrompt`, etc.). Edit the JSON, not code.
4. **No DB schema changes** unless explicitly asked. The user is firm on this.
5. **Dates: never `new Date("YYYY-MM-DD")`** — it's UTC midnight and shifts a day back in Pacific. Parse calendar dates at **local noon** (`new Date(day + 'T12:00:00')`) or build from split parts (`new Date(y, m-1, d)`).
6. **Response style:** the user wants terse, solutions-first answers (≤300 words), no essays/apologies. He is (justifiably) frustrated by a long history of regressions — lead with the fix.
7. `leedz_config.json` differs between trees ON PURPOSE: source `llm.provider = anthropic/claude-sonnet-5`, dist = `openai/gpt-oss-120b` (user's runtime choice). **Don't "fix" this.** A `build.bat` run overwrites dist with source's provider — tell the user if that matters.

---

## Architecture (how a Booking parse works)

- **Sidebar UI** is an iframe (`chrome-extension://.../sidebar.html`) injected into Gmail by `js/content.js`.
- **Booking tab** = `js/pages/Book.js` (extends `js/pages/DataPage.js`, which extends `js/pages/Page.js`).
- **Reload button** → `DataPage.cycleNextBooking()` → `Book.fullParse()` → `Page.reloadParser()`.
- `reloadParser` messages the **content script** (`content.js` `leedz_parse_page`) which runs the parser (`js/parser/gmail_parser.js` → `event_parser.js` → `parser.js`).
- **LLM calls are proxied through the background service worker** (`js/background.js`, `leedz_llm_request` / `leedz_mcp_request`) to dodge CORS and Chrome **Local Network Access** blocking of iframe→localhost fetches.
- `extractClientData()` (gmail_parser) pulls only **name + email** from headers; everything else (phone, company, website, booking fields) comes from the **LLM** via `gmailParser.systemPrompt`, then `_conservativeUpdate` / `mergePageData` (`state.js`) routes flat fields into `Client` vs `Booking` using `Client.getFieldNames()` / `Booking.getFieldNames()`.
- **Business identity / invoice name** comes from `DOCS/VALUE_PROP.md` → `js/utils/ValuePropLoader.js` → `State.reloadBusinessIdentity()` (`js/state.js`) hydrates `STATE.Config`. Called at sidebar init AND by the Startup reload button.
- **Invoice PDF**: `js/render/PDF_template.js` (Handlebars helpers: `formatDate`, `formatTime`, `formatInvoiceDateTimeRange`) + `invoice_template.html` + `css/pdf_invoice.css`.

---

## Bugs fixed this session (2026-10 → 11)

| # | Bug | Fix | File(s) |
|---|-----|-----|---------|
| 1 | Invoice date off by one (10/29→10/28) | Parse bare date at local noon | `js/render/PDF_template.js` `formatDate` |
| 2 | Booking epoch stored a day early | Build date from split parts, local | `js/utils/DateTimeUtils.js` `dateTimeToEpoch` |
| 3 | Calendar crash `Invalid time format: "1"` | Accept bare hour / `H:mm`; 1–7 → PM | `js/pages/Book.js` `combineDateAndTime` |
| 4 | Invoice time printed `undefined` | Default minutes `00`; bare 1–7 → PM | `js/render/PDF_template.js` `formatTime` |
| 5 | "Processing…" spinner hangs forever | Timeout + `lastError` guards on parse msg | `js/pages/Page.js` `reloadParser` |
| 6 | Gmail auth "MCP server offline" | Route gmail calls via background worker | `js/pages/Startup.js` `mcpRequest`, `js/background.js` |
| 7 | Ports hardcoded in HTML, ignored config | Removed `value=`; populate from config | `sidebar.html`, `js/pages/Startup.js` `populateConfigDefaults` |
| 8 | VALUE_PROP edits not picked up on reload | `reloadBusinessIdentity()` + cache-bust | `js/state.js`, `js/sidebar.js`, `js/pages/Startup.js`, `js/utils/ValuePropLoader.js` |
| 9 | Company name wraps on invoice | `.company-info` 45%→60%, `.header-right`→38% | `css/pdf_invoice.css` |
| 10 | Website never parsed on Booking tab | Added `website` to `gmailParser.systemPrompt` | `leedz_config.json` (both trees) |
| 11 | Duplicate calendar entries | Dedup on **date+time+location**, ignore title; PUT-update | `js/pages/Book.js` `_findMatchingEvent`, `addToCalendar` |

**Shared heuristic (keep consistent across #3 and #4):** a bare hour `1–7` with no AM/PM is read as **PM** (gigs are afternoon/evening). If you change it in one place, change both.

---

## Known traps / where to look first

- **Never read email bodies with `textContent`.** It drops line breaks, so `TIME: 2PM - 6PM` + `LOCATION:` became `6PMLOCATION`; the evidence verifier (`DateEvidence`) then blanked the **end time and date** on every multi-line email (fixed 2026-12-01 in `gmail_parser._extractThreadContent` → `innerText`). A blank end time with a filled start time = this bug.
- **Verifier scrubs, backstop refills:** `verifyBookingExtraction` nulls any LLM date/time not found verbatim; `gmail_parser._sendToLLM` then refills blank start/end from `DateEvidence.extractTimeRange(content)`.

- **MV3 service worker sleeps (~30s idle)** → dropped message replies. Any `await new Promise(r => chrome.*.sendMessage(msg, r))` MUST have a timeout + `chrome.runtime.lastError` check, or it hangs forever. `_sendLLMRequest` (parser.js) and `reloadParser` (Page.js) already do; replicate the pattern anywhere new.
- **Chrome Local Network Access (Chrome ~138+)** blocks iframe/page fetches to `127.0.0.1`. Anything hitting localhost from the sidebar must go through `background.js`.
- **`dist` vs source drift** is the #1 recurring cause of "I fixed it but it's still broken." Always `diff -q` after editing.
- Dedup keys on **calendar title? NO** — on date+time+location. If the user renames an event *in Google Calendar* after creation and also changes its time or place, the next push won't find it. The bulletproof fix (persisting the gcal event id on the booking) was declined — **no DB changes**.
- Live servers (when debugging gmail/db): leedz DB API on **4000**, gmail MCP on **3001** (PRECRIME's `mcp_gmail.js`, launched by Goose; its config resets to 3001 on PRECRIME setup). The extension's `leedz_config.json` must match (`db.baseUrl` 4000, `mcp.defaultPort` 3001).

---

## How to verify an extension change (no live run available to Claude)

1. `node --check <file>` on edited JS in both trees.
2. `node -e` with `TZ="America/Los_Angeles"` to prove date/time logic (the bugs are Pacific-specific).
3. `diff -q client/<f> client/dist/<f>` → must be identical.
4. Tell the user to **reload the extension** (`chrome://extensions` → ⟳; full remove+Load-unpacked only if `background.js`/service worker changed).
