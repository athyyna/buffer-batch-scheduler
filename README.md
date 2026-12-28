# Not So Boring Auntie — Buffer Batch Scheduler

A standalone, single-page web app that batch-schedules Athena's 10-second
Bible videos to **YouTube Shorts, Instagram Reels and TikTok** through Buffer.
No build step, no server, no daily AI token burn: the page reads the posting
calendar, picks the next batch, and talks to Buffer's API from the browser.

## Files

| File | Purpose |
|---|---|
| `index.html` | The page (Setup / Calendar / Schedule / Caption generator / Results) |
| `styles.css` | Warm, Auntie-friendly styling, mobile-usable |
| `app.js` | All logic: CSV import, batch selection, Buffer GraphQL + uploads, caption templates |
| `sample-calendar.csv` | Tiny sample in the sheet's format, for testing import |
| `test.js` | Node tests for CSV parsing, eligibility, Drive IDs, SGT→UTC, captions |
| `buffer-proxy-worker.js` | Cloudflare Worker CORS proxy (Buffer blocks direct browser calls) |

## How Athena uses it (batch day)

1. **Setup (once):** In Buffer → **Settings → API**, create a personal API key
   with posts + assets read/write permissions. Paste it into the app and press
   **Test connection / load channels**. The key is stored only in that
   browser's `localStorage` — never in code, never sent anywhere except Buffer.
   The app maps the YouTube / Instagram / TikTok channel IDs automatically.
   (Instagram must be a business/creator account and TikTok a business profile
   for Buffer auto-publishing.)
2. **Calendar:** Paste your Google Sheet ID in Setup (it is saved only in
   that browser), then press **Fetch from Google Sheet**. The sheet must be shared
   "Anyone with the link can view"; otherwise export CSV from Sheets and use
   **Upload CSV file**.
3. **Pick the batch:** Toggle **Next 5 / Next 10**. The app auto-selects the
   next rows whose statuses are Planned/Prepared, skipping Posted/Scheduled.
   Tick/untick to adjust. (Buffer's free plan queues **10 posts per channel**,
   which is why batches are 5 or 10.)
4. **Review:** Edit publish date/time (default 19:30 SGT, weekdays) and the
   per-platform captions. The validation panel flags missing captions/video
   links, duplicate slots, past times and batches over 10.
5. **Dry Run first (default on):** validates and prints the exact GraphQL
   payloads without sending anything.
6. **Run for real:** untick Dry Run, press **Run batch**. For each video the
   app imports the file into Buffer from its Google Drive direct-download link
   (Drive file must be link-shared), then creates one scheduled post per
   channel. If Drive import fails, pick the local video file in that row's
   card and re-run.
7. **Results:** copy/download the CSV summary (Content ID, new statuses,
   Buffer post IDs) and paste it back into the sheet.

### Caption generator tab

Offline, template-based (no AI): pick Scripture / Prayer / Calm, enter a verse
reference + line — or generate the next 10 from the built-in verse list — and
get Instagram / YouTube / TikTok captions in the existing style. Add them to
the calendar as Planned rows, or export CSV for the sheet. Add each Drive
video link after rendering the clip.

## Proxy (required — Buffer blocks direct browser calls)

Buffer's API sends no CORS headers and its docs say calls should come from a
server, not a browser, so the page cannot call `api.buffer.com` directly
(you'll see "Network/CORS error … Failed to fetch"). The fix is your own tiny
Cloudflare Worker:

1. Cloudflare dashboard → **Workers & Pages → Create → Worker**, paste
   `buffer-proxy-worker.js`, **Deploy** (free tier is plenty).
2. Copy the worker URL (`https://….workers.dev`) into the scheduler's
   **Setup → Proxy URL** and save.
3. The proxy only accepts requests from `https://athyyna.github.io`, only
   forwards to Buffer's GraphQL/upload endpoints, and stores nothing — the
   API key passes through it on each request.

## Hosting (GitHub Pages)

The app is plain static files, so:

1. Create a GitHub repo (e.g. `buffer-batch-scheduler`), push these files.
2. Repo **Settings → Pages** → deploy from `main`, root folder.
3. Open `https://<username>.github.io/buffer-batch-scheduler/`.

Or just open `index.html` locally in a browser — everything except possibly
Buffer CORS works the same. Note: `localStorage` is per-origin, so the API key
must be pasted once per browser/domain.

## Security notes

- The Buffer API key lives only in browser `localStorage`; it is never
  committed to the repo. **Never paste the key into chat or code.**
- If a key was previously shared with another tool (e.g. Manus), revoke it in
  Buffer and create a fresh one for this app.
- Anyone with access to the unlocked browser profile can read localStorage —
  use a personal device/profile, and "Forget key" when done on a shared one.
- The Google Sheet fetch uses the public CSV export; keep the sheet
  link-shared only if its contents are safe to be link-visible, otherwise use
  the CSV-upload fallback.

## Known unknowns — verify in Buffer API Explorer before first real run

Buffer's API is GraphQL at `https://api.buffer.com` (Bearer personal key),
media upload at `https://uploads.buffer.com`, `createPost` takes one
`channelId` per call with `schedulingType: automatic`,
`mode: customScheduled`, `dueAt`, `assets: [{ video: { id } }]` and
per-network `metadata`. These points are implemented from research and marked
`VERIFY` in `app.js`; confirm each in Buffer's API Explorer with a Dry Run
payload before scheduling a real batch:

1. **Account/channels query** field names (`account { organizations { channels
   { id name service } } }`). The app tries three shapes and harvests any
   `{id, service}` objects; adjust `CHANNEL_QUERIES` if Buffer differs.
2. **URL-import upload**: endpoint `POST https://uploads.buffer.com/uploads/url`
   and body field `url`; response asset-id location.
3. **Local-file upload** encoding (tus vs multipart) at
   `POST https://uploads.buffer.com/uploads`.
4. **Metadata enums**: Instagram `{ type: "reel", shouldShareToFeed: true }`,
   YouTube `{ title, categoryId: "22" }` (22 = People & Blogs).
5. **`createPost` return fields** (`id status dueAt channelId`) and the input
   type name (`CreatePostInput`).
6. **`dueAt` format** — assumed ISO-8601 UTC; the app converts SGT (UTC+8)
   correctly either way, but confirm Buffer doesn't want an offset string.
7. **CORS**: confirmed Dec 28, 2026 — Buffer blocks direct browser calls
   ("Failed to fetch" from GitHub Pages). Solved with the Cloudflare Worker
   proxy above; the browser supplies the key per request, the proxy stores
   nothing.
8. **Drive download links**: `drive.google.com/uc?export=download&id=…` works
   for link-shared files under Drive's virus-scan size threshold; large files
   may return an interstitial page instead of the video. The local-file
   fallback covers this.

## Tests

```bash
node --check app.js   # syntax
node test.js          # CSV parse, eligibility, Drive ID, SGT→UTC, captions
```
