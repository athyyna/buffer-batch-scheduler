/* Not So Boring Auntie — Buffer Batch Scheduler
 *
 * Standalone, no build step, no AI. Reads Athena's Google Sheet calendar,
 * lets her pick the next 5/10 Planned/Prepared Bible videos, uploads each
 * video to Buffer and schedules one post per channel (YouTube Shorts,
 * Instagram Reels, TikTok).
 *
 * SECURITY: the Buffer API key is read from the password field and kept only
 * in this browser's localStorage. It is never hard-coded and only ever sent
 * to api.buffer.com / uploads.buffer.com.
 *
 * BUFFER SCHEMA — VERIFY IN BUFFER API EXPLORER before first real run:
 * Buffer's public API is GraphQL at https://api.buffer.com (Bearer key).
 * Researched shape (Dec 2026): createPost(input:{ channelId, text,
 * schedulingType: automatic, mode: customScheduled, dueAt,
 * assets:[{ video:{ id } }], metadata:{...} }), one channelId per call.
 * Media upload lives at https://uploads.buffer.com and returns an asset id
 * to attach. Points marked "VERIFY" below are the uncertain ones:
 *   1. exact account/organizations/channels query field names,
 *   2. URL-import endpoint path + request body field name,
 *   3. local-file upload endpoint/encoding (tus vs multipart),
 *   4. metadata enum casing (instagram type "reel", youtube categoryId),
 *   5. whether dueAt wants ISO-8601 UTC (assumed) — we convert SGT→UTC.
 * Dry Run mode prints every payload so these can be checked safely.
 */
'use strict';

/* ---------- pure helpers (also unit-tested under Node) ---------- */

// RFC-4180-ish CSV parser: quoted fields, embedded commas/newlines, "" escapes.
function parseCSV(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  const s = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(cell => String(cell).trim() !== ''));
}

function toCSV(rows) {
  return rows.map(r => r.map(cell => {
    const v = String(cell == null ? '' : cell);
    return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
  }).join(',')).join('\n');
}

const normHeader = h => String(h || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// Map sheet headers (tolerant of spacing/casing) to internal field names.
const HEADER_MAP = {
  batch: 'batch', contentid: 'id', id: 'id', category: 'category',
  drivefile: 'driveFile', filename: 'driveFile',
  driveurl: 'driveUrl', driveurl2: 'driveUrl', videourl: 'driveUrl', url: 'driveUrl',
  publishdate: 'date', date: 'date',
  publishtimesgt: 'time', publishtime: 'time', time: 'time',
  instagramcaption: 'igCaption', igcaption: 'igCaption',
  youtubetitle: 'ytTitle', yttitle: 'ytTitle',
  youtubedescription: 'ytDesc', ytdescription: 'ytDesc',
  tiktokcaption: 'ttCaption', ttCaption: 'ttCaption',
  instagramstatus: 'igStatus', igstatus: 'igStatus',
  youtubestatus: 'ytStatus', ytstatus: 'ytStatus',
  tiktokstatus: 'ttStatus', ttstatus: 'ttStatus',
  status: 'status', notes: 'notes', note: 'notes'
};

function rowsFromCSV(text) {
  const grid = parseCSV(text);
  if (!grid.length) return [];
  const headers = grid[0].map(h => HEADER_MAP[normHeader(h)] || normHeader(h));
  return grid.slice(1).map(cells => {
    const r = {};
    headers.forEach((h, i) => { r[h] = (cells[i] || '').trim(); });
    r.id = r.id || '';
    // A single combined status column, if present, fills any missing ones.
    ['igStatus', 'ytStatus', 'ttStatus'].forEach(k => { if (!r[k] && r.status) r[k] = r.status; });
    return r;
  }).filter(r => r.id || r.driveUrl || r.igCaption);
}

const isDone = s => /^(posted|scheduled|published|done)$/i.test(String(s || '').trim());
const isReady = s => /^(planned|prepared|ready|draft)?$/i.test(String(s || '').trim());

// A row is batch-eligible when at least one platform still needs scheduling
// and no platform is already Posted/Scheduled (avoid double-posting).
function rowEligible(r) {
  const sts = [r.igStatus, r.ytStatus, r.ttStatus];
  if (sts.some(isDone)) return false;
  return sts.some(s => /planned|prepared/i.test(s || '')) || sts.every(s => !String(s || '').trim());
}

function extractDriveId(url) {
  const s = String(url || '');
  let m = s.match(/\/file\/d\/([A-Za-z0-9_-]{10,})/) || s.match(/[?&]id=([A-Za-z0-9_-]{10,})/) ||
          s.match(/\/d\/([A-Za-z0-9_-]{10,})/);
  return m ? m[1] : null;
}
const driveDownloadUrl = url => {
  const id = extractDriveId(url);
  return id ? 'https://drive.google.com/uc?export=download&id=' + id : null;
};

// Accept either a bare Google Sheet ID or the full Sheets link, and return
// just the ID. Pasting the whole link used to produce a 404 on fetch.
function normalizeSheetId(input) {
  const s = String(input || '').trim();
  const m = s.match(/spreadsheets\/d\/([A-Za-z0-9_-]{10,})/) || s.match(/\/d\/([A-Za-z0-9_-]{10,})/);
  if (m) return m[1];
  return /^[A-Za-z0-9_-]{10,}$/.test(s) ? s : '';
}

// "2026-12-28" + "19:30" SGT (UTC+8, no DST) -> ISO UTC for Buffer dueAt.
function sgtToUtcIso(dateStr, timeStr) {
  const m = String(dateStr || '').match(/(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const t = String(timeStr || '19:30').match(/(\d{1,2}):(\d{2})/) || [null, '19', '30'];
  const utc = Date.UTC(+m[1], +m[2] - 1, +m[3], +t[1] - 8, +t[2], 0);
  return new Date(utc).toISOString();
}

// Next weekday (Mon–Fri) dates at 19:30 SGT, starting tomorrow SGT.
function nextWeekdaySlots(count, fromDate) {
  const slots = [];
  const d = fromDate ? new Date(fromDate) : new Date(Date.now() + 8 * 3600e3); // now in SGT wall-clock
  d.setUTCDate(d.getUTCDate() + 1);
  while (slots.length < count) {
    const dow = d.getUTCDay();
    if (dow >= 1 && dow <= 5) {
      slots.push(d.toISOString().slice(0, 10) + 'T19:30');
    }
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return slots;
}

/* ---------- caption templates (her existing style, offline) ---------- */

const VERSES = [
  ['Psalm 46:10', 'Be still, and know that I am God.'],
  ['Isaiah 41:10', 'Do not fear, for I am with you.'],
  ['Philippians 4:13', 'I can do all things through Christ who strengthens me.'],
  ['Psalm 23:1', 'The Lord is my shepherd; I shall not want.'],
  ['Proverbs 3:5', 'Trust in the Lord with all your heart.'],
  ['Joshua 1:9', 'Be strong and courageous… for the Lord your God will be with you.'],
  ['Psalm 121:2', 'My help comes from the Lord, the Maker of heaven and earth.'],
  ['Lamentations 3:22-23', 'Great is Thy faithfulness.'],
  ['John 14:27', 'Peace I leave with you; my peace I give you.'],
  ['Romans 15:13', 'May the God of hope fill you with all joy and peace.'],
  ['Psalm 34:18', 'The Lord is close to the brokenhearted.'],
  ['Matthew 11:28', 'Come to me, all you who are weary, and I will give you rest.'],
  ['Zephaniah 3:17', 'He will quiet you with His love.'],
  ['Psalm 55:22', 'Cast your cares on the Lord and He will sustain you.'],
  ['Isaiah 40:31', 'Those who hope in the Lord will renew their strength.'],
  ['1 Peter 5:7', 'Cast all your anxiety on Him because He cares for you.'],
  ['Psalm 19:14', 'May the words of my mouth be pleasing in Your sight, Lord.'],
  ['Hebrews 13:8', 'Jesus Christ is the same yesterday and today and forever.'],
  ['Psalm 90:12', 'Teach us to number our days, that we may gain a heart of wisdom.'],
  ['Micah 6:8', 'Act justly, love mercy, walk humbly with your God.']
];

const HOOKS = {
  Scripture: ['A verse for your heart today', 'Pause. Breathe. Read this slowly', '10 seconds of Scripture for your day'],
  Prayer: ['A short prayer for you today', 'Pray this with me', 'For anyone who needs this prayer'],
  Calm: ['Slow down for 10 seconds', 'A calm moment before the rush', 'Breathe in. Breathe out.']
};
const HASHTAGS = '#bibleverse #verseoftheday #christian #faith #prayer #notsoboringauntie';

function generateCaptions(category, ref, line, seed) {
  const hooks = HOOKS[category] || HOOKS.Scripture;
  const hook = hooks[Math.abs(seed || 0) % hooks.length];
  const verse = (line || '').trim();
  const reference = (ref || '').trim();
  const ig = `${hook} 🙏\n\n“${verse}”\n— ${reference}\n\nSave this for a hard day, and share it with someone who needs it today.\n\n${HASHTAGS}`;
  const ytTitle = `${reference} | ${hook} #shorts`;
  const ytDesc = `“${verse}” — ${reference}\n\nA 10-second Bible moment from Not So Boring Auntie. New verse videos every weekday.\n\n${HASHTAGS} #shorts`;
  const tt = `${hook} 🙏 “${verse}” — ${reference} ${HASHTAGS} #bibletok`;
  return { igCaption: ig, ytTitle, ytDesc, ttCaption: tt };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { parseCSV, toCSV, rowsFromCSV, rowEligible, extractDriveId,
    driveDownloadUrl, normalizeSheetId, sgtToUtcIso, nextWeekdaySlots, generateCaptions, VERSES };
}

/* ---------- browser app ---------- */
if (typeof document !== 'undefined') {
  const $ = id => document.getElementById(id);
  const LS = { key: 'bufferApiKey', sheet: 'bufferSheetId', channels: 'bufferChannels', proxy: 'bufferProxyUrl' };
  let rows = [];              // calendar rows
  let selected = new Set();   // content IDs
  let batchSize = 5;
  let channels = {};          // {youtube:{id,name}, instagram:{...}, tiktok:{...}}
  let localFiles = {};        // contentId -> File (fallback upload)
  let results = [];           // scheduling outcomes

  try { channels = JSON.parse(localStorage.getItem(LS.channels) || '{}'); } catch (e) { channels = {}; }

  /* tabs */
  document.querySelectorAll('.tab').forEach(btn => btn.addEventListener('click', () => showTab(btn.dataset.tab)));
  document.querySelectorAll('.next-tab').forEach(btn => btn.addEventListener('click', () => showTab(btn.dataset.goto)));
  function showTab(name) {
    document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
    document.querySelectorAll('.panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + name));
    if (name === 'schedule') renderBatchEditor();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function setStatus(el, msg, kind) {
    el.textContent = msg || '';
    el.className = 'status' + (kind ? ' ' + kind : '');
  }
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /* ----- setup: API key ----- */
  $('apiKey').value = localStorage.getItem(LS.key) || '';
  if (localStorage.getItem(LS.sheet)) $('sheetId').value = localStorage.getItem(LS.sheet);
  $('toggleKey').addEventListener('click', () => {
    const f = $('apiKey'); f.type = f.type === 'password' ? 'text' : 'password';
    $('toggleKey').textContent = f.type === 'password' ? 'Show' : 'Hide';
  });
  $('saveKey').addEventListener('click', () => {
    localStorage.setItem(LS.key, $('apiKey').value.trim());
    setStatus($('connectionStatus'), 'Key saved in this browser only. Now test the connection.');
  });
  $('clearKey').addEventListener('click', () => {
    localStorage.removeItem(LS.key); $('apiKey').value = '';
    setStatus($('connectionStatus'), 'Key forgotten on this browser.', 'warn');
  });
  $('saveSheet').addEventListener('click', () => {
    const id = normalizeSheetId($('sheetId').value);
    $('sheetId').value = id;
    localStorage.setItem(LS.sheet, id);
    $('sheetSaved').textContent = id ? 'Saved ✓' : 'That does not look like a Sheet ID or link.';
  });
  if (localStorage.getItem(LS.proxy)) $('proxyUrl').value = localStorage.getItem(LS.proxy);
  $('saveProxy').addEventListener('click', () => {
    localStorage.setItem(LS.proxy, $('proxyUrl').value.trim().replace(/\/+$/, ''));
    $('proxySaved').textContent = 'Saved ✓';
  });

  const apiKey = () => ($('apiKey').value.trim() || localStorage.getItem(LS.key) || '');
  // Buffer sends no CORS headers, so browser calls go through Athena's own
  // Cloudflare Worker proxy (buffer-proxy-worker.js) when a proxy URL is set.
  const proxyBase = () => (($('proxyUrl') && $('proxyUrl').value.trim()) ||
    localStorage.getItem(LS.proxy) || '').replace(/\/+$/, '');
  const graphqlUrl = () => proxyBase() ? proxyBase() + '/graphql' : 'https://api.buffer.com';
  const uploadsUrl = path => proxyBase() ? proxyBase() + path : 'https://uploads.buffer.com' + path;

  async function bufferGraphQL(query, variables) {
    let res;
    try {
      res = await fetch(graphqlUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey() },
        body: JSON.stringify({ query, variables: variables || {} })
      });
    } catch (e) {
      throw new Error('Network/CORS error reaching Buffer (' + e.message + '). ' +
        (proxyBase()
          ? 'Check the proxy URL in Setup is your deployed Worker URL, then retry.'
          : 'Buffer blocks direct browser calls — deploy buffer-proxy-worker.js as a Cloudflare Worker and paste its URL into Setup under Proxy URL.'));
    }
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch (e) { json = { raw: text }; }
    if (!res.ok) throw new Error('Buffer API HTTP ' + res.status + ': ' + text.slice(0, 400));
    if (json.errors && json.errors.length)
      throw new Error('Buffer GraphQL error: ' + json.errors.map(e => e.message).join('; '));
    return json.data;
  }

  // Buffer docs (Dec 2026): first account { organizations { id } }, then
  // channels(input: { organizationId }) per organization.
  const ORG_QUERY = `query GetOrganizations { account { organizations { id name } } }`;
  const CHANNELS_QUERY = `query GetChannels($organizationId: OrganizationId!) {
    channels(input: { organizationId: $organizationId }) { id name service }
  }`;

  $('testConnection').addEventListener('click', async () => {
    if (!apiKey()) { setStatus($('connectionStatus'), 'Paste your Buffer API key first (Buffer → Settings → API).', 'error'); return; }
    localStorage.setItem(LS.key, apiKey());
    if (proxyBase()) localStorage.setItem(LS.proxy, proxyBase());
    setStatus($('connectionStatus'), 'Contacting Buffer…');
    try {
      const orgData = await bufferGraphQL(ORG_QUERY);
      const orgs = (orgData && orgData.account && orgData.account.organizations) || [];
      if (!orgs.length) throw new Error('Connected, but no organizations found for this key.');
      const found = [];
      for (const org of orgs) {
        const data = await bufferGraphQL(CHANNELS_QUERY, { organizationId: org.id });
        ((data && data.channels) || []).forEach(ch => found.push(ch));
      }
      if (!found.length) throw new Error('Connected, but no channels found in your organization(s).');
      channels = {};
      found.forEach(ch => {
        const svc = String(ch.service).toLowerCase();
        if (svc.includes('youtube')) channels.youtube = ch;
        else if (svc.includes('instagram')) channels.instagram = ch;
        else if (svc.includes('tiktok')) channels.tiktok = ch;
      });
      localStorage.setItem(LS.channels, JSON.stringify(channels));
      renderChannels();
      const missing = ['youtube', 'instagram', 'tiktok'].filter(k => !channels[k]);
      setStatus($('connectionStatus'),
        'Connected ✓ Mapped ' + Object.keys(channels).join(', ') + '.' +
        (missing.length ? ' Missing: ' + missing.join(', ') + ' — connect them in Buffer first.' : ' All three channels ready.'),
        missing.length ? 'warn' : '');
    } catch (e) {
      setStatus($('connectionStatus'),
        'Could not load channels. ' + e.message +
        '\nCheck: key copied fully, account/posts/assets permissions enabled, proxy URL saved, and the account owns the channels.',
        'error');
    }
  });

  function renderChannels() {
    const names = { youtube: 'YouTube Shorts', instagram: 'Instagram Reels', tiktok: 'TikTok' };
    $('channelMap').innerHTML = '<div class="channel-grid">' + Object.keys(names).map(k => {
      const ch = channels[k];
      return `<div class="channel"><div class="svc">${names[k]}</div>` +
        (ch ? `<div>${esc(ch.name || '')}</div><code>${esc(ch.id)}</code>`
            : '<div>Not mapped yet — test connection.</div>') + '</div>';
    }).join('') + '</div>';
  }
  renderChannels();

  /* ----- calendar import ----- */
  $('fetchSheet').addEventListener('click', async () => {
    const id = normalizeSheetId($('sheetId').value);
    if (!id) { setStatus($('importStatus'), 'Enter the Google Sheet ID or link in Setup first.', 'error'); return; }
    $('sheetId').value = id;
    localStorage.setItem(LS.sheet, id);
    setStatus($('importStatus'), 'Fetching sheet as CSV…');
    // Live fetch each time, so weekly edits to the sheet are picked up.
    // Try the export endpoint first, then the gviz endpoint as a fallback.
    const urls = [
      'https://docs.google.com/spreadsheets/d/' + encodeURIComponent(id) + '/export?format=csv',
      'https://docs.google.com/spreadsheets/d/' + encodeURIComponent(id) + '/gviz/tq?tqx=out:csv'
    ];
    let lastError = '';
    for (const url of urls) {
      try {
        const res = await fetch(url);
        if (!res.ok) { lastError = 'HTTP ' + res.status; continue; }
        const text = await res.text();
        if (/^\s*</.test(text)) { lastError = 'Google returned a web page, not CSV'; continue; }
        loadRows(text, 'Google Sheet');
        return;
      } catch (e) { lastError = e.message; }
    }
    setStatus($('importStatus'),
      'Could not fetch the sheet (' + lastError + '). Check the ID/link in Setup and that the sheet is shared as “Anyone with the link can view”, then fetch again.',
      'error');
  });

  $('csvFile').addEventListener('change', async e => {
    const f = e.target.files[0]; if (!f) return;
    loadRows(await f.text(), f.name);
  });

  function loadRows(csvText, source) {
    rows = rowsFromCSV(csvText);
    selected = new Set();
    autoSelect();
    renderTable();
    const eligible = rows.filter(rowEligible).length;
    setStatus($('importStatus'),
      `Imported ${rows.length} rows from ${source}. ${eligible} still Planned/Prepared. Auto-selected the next ${selected.size}.`);
  }

  document.querySelectorAll('.seg-btn').forEach(b => b.addEventListener('click', () => {
    batchSize = +b.dataset.batch;
    document.querySelectorAll('.seg-btn').forEach(x => x.classList.toggle('active', x === b));
    autoSelect(); renderTable();
  }));
  $('selectNext').addEventListener('click', () => { autoSelect(); renderTable(); });

  function autoSelect() {
    selected = new Set(rows.filter(rowEligible).slice(0, batchSize).map(r => r.id));
  }

  $('statusFilter').addEventListener('change', renderTable);
  $('searchBox').addEventListener('input', renderTable);

  const badge = s => s ? `<span class="badge ${esc(String(s).toLowerCase())}">${esc(s)}</span>` : '—';

  function renderTable() {
    const f = $('statusFilter').value, q = $('searchBox').value.toLowerCase();
    const visible = rows.filter(r => {
      const sts = [r.igStatus, r.ytStatus, r.ttStatus];
      if (f && !sts.some(s => String(s).toLowerCase() === f.toLowerCase())) return false;
      if (q && !JSON.stringify(r).toLowerCase().includes(q)) return false;
      return true;
    });
    $('calendarTable').querySelector('tbody').innerHTML = visible.length ? visible.map(r => `
      <tr class="${selected.has(r.id) ? 'selected' : ''}">
        <td><input type="checkbox" data-select="${esc(r.id)}" ${selected.has(r.id) ? 'checked' : ''} aria-label="Select ${esc(r.id)}"></td>
        <td><strong>${esc(r.id)}</strong></td><td>${esc(r.batch)}</td><td>${esc(r.category)}</td>
        <td>${esc(r.date)} ${esc(r.time)}</td>
        <td>${r.driveUrl ? `<a href="${esc(r.driveUrl)}" target="_blank" rel="noopener">${esc(r.driveFile || 'Drive video')}</a>` : '<span class="ok" style="color:#b3261e">missing</span>'}</td>
        <td>${badge(r.igStatus)}</td><td>${badge(r.ytStatus)}</td><td>${badge(r.ttStatus)}</td>
        <td>${esc(r.notes)}</td>
      </tr>`).join('')
      : '<tr><td colspan="10" class="empty">No rows match. Import the calendar or clear the filter.</td></tr>';
    document.querySelectorAll('[data-select]').forEach(cb => cb.addEventListener('change', () => {
      cb.checked ? selected.add(cb.dataset.select) : selected.delete(cb.dataset.select);
      renderTable();
    }));
    $('selectionSummary').textContent = selected.size + ' selected (batch of ' + batchSize + ')';
  }

  /* ----- batch editor + validation ----- */
  const selectedRows = () => rows.filter(r => selected.has(r.id));

  function defaultSlotFor(r, i, slots) {
    if (r.date && /^\d{4}-\d{2}-\d{2}/.test(r.date))
      return r.date.slice(0, 10) + 'T' + ((r.time || '19:30').match(/\d{1,2}:\d{2}/) || ['19:30'])[0].padStart(5, '0');
    return slots[i] || slots[slots.length - 1];
  }

  function renderBatchEditor() {
    const sel = selectedRows();
    const slots = nextWeekdaySlots(Math.max(sel.length, 1));
    $('batchEditor').innerHTML = sel.length ? sel.map((r, i) => `
      <div class="card" data-row="${esc(r.id)}">
        <h3>${esc(r.id)} · ${esc(r.category || 'Bible video')}</h3>
        <div class="hint">${r.driveUrl ? `<a href="${esc(r.driveUrl)}" target="_blank" rel="noopener">${esc(r.driveFile || r.driveUrl)}</a>` : 'No Drive URL in sheet — pick the video file below.'}</div>
        <div class="grid2">
          <label>Publish (SGT)<input type="datetime-local" data-field="when" value="${defaultSlotFor(r, i, slots)}"></label>
          <label>Video file fallback (if Drive import fails)
            <input type="file" accept="video/*" data-field="file"></label>
        </div>
        <div class="grid3">
          <label>Instagram caption<textarea rows="5" data-field="igCaption">${esc(r.igCaption)}</textarea></label>
          <label>YouTube title<input type="text" data-field="ytTitle" value="${esc(r.ytTitle)}">
            Description<textarea rows="4" data-field="ytDesc">${esc(r.ytDesc)}</textarea></label>
          <label>TikTok caption<textarea rows="5" data-field="ttCaption">${esc(r.ttCaption)}</textarea></label>
        </div>
      </div>`).join('')
      : '<p class="hint">Nothing selected yet — go to the Calendar tab and auto-select the next batch.</p>';
    document.querySelectorAll('[data-field="file"]').forEach(inp => inp.addEventListener('change', e => {
      const id = e.target.closest('[data-row]').dataset.row;
      if (e.target.files[0]) localFiles[id] = e.target.files[0];
      validate();
    }));
    document.querySelectorAll('#batchEditor input, #batchEditor textarea')
      .forEach(el => el.addEventListener('input', validate));
    validate();
  }

  function readBatch() {
    return selectedRows().map(r => {
      const card = document.querySelector(`[data-row="${CSS.escape(r.id)}"]`);
      const get = f => card ? card.querySelector(`[data-field="${f}"]`).value.trim() : '';
      const when = get('when'); // yyyy-mm-ddThh:mm SGT
      return {
        row: r, id: r.id,
        date: when.slice(0, 10), time: when.slice(11, 16) || '19:30',
        dueAtUtc: sgtToUtcIso(when.slice(0, 10), when.slice(11, 16)),
        igCaption: get('igCaption'), ytTitle: get('ytTitle'),
        ytDesc: get('ytDesc'), ttCaption: get('ttCaption'),
        driveUrl: r.driveUrl, file: localFiles[r.id] || null
      };
    });
  }

  function validate() {
    const batch = readBatch();
    const errors = [], warnings = [];
    if (!batch.length) warnings.push('No rows selected.');
    if (batch.length > 10) errors.push(`Batch is ${batch.length} — Buffer's free plan queues max 10 per channel. Reduce to 10 or fewer.`);
    const seen = {};
    batch.forEach(b => {
      if (!b.driveUrl && !b.file) errors.push(`${b.id}: no Drive URL and no local file picked.`);
      if (b.driveUrl && !extractDriveId(b.driveUrl) && !b.file)
        warnings.push(`${b.id}: Drive URL has no recognisable file ID — URL import may fail; pick the local file as backup.`);
      if (!b.igCaption) errors.push(`${b.id}: Instagram caption is empty.`);
      if (!b.ytTitle) errors.push(`${b.id}: YouTube title is empty.`);
      if (!b.ttCaption) errors.push(`${b.id}: TikTok caption is empty.`);
      if (!b.dueAtUtc) errors.push(`${b.id}: publish date/time is invalid.`);
      else if (new Date(b.dueAtUtc) < new Date()) warnings.push(`${b.id}: publish time is in the past — Buffer may post immediately or reject it.`);
      const key = b.date + ' ' + b.time;
      if (seen[key]) warnings.push(`${b.id} and ${seen[key]} share the same slot (${key} SGT) — fine if intentional.`);
      seen[key] = b.id;
    });
    ['youtube', 'instagram', 'tiktok'].forEach(k => {
      if (!channels[k]) warnings.push(`${k} channel not mapped yet — run Test connection in Setup (needed for a real run, not Dry Run).`);
    });
    const panel = $('validationPanel');
    panel.className = 'validation' + (errors.length ? ' has-error' : warnings.length ? ' has-warn' : '');
    panel.innerHTML = errors.length || warnings.length
      ? '<strong>' + (errors.length ? 'Fix before scheduling:' : 'Heads-up:') + '</strong><ul>' +
        errors.concat(warnings).map(m => '<li>' + esc(m) + '</li>').join('') + '</ul>'
      : `<strong>All checks pass ✓</strong> ${batch.length} video(s) ready.`;
    return { batch, errors, warnings };
  }

  /* ----- Buffer upload + createPost ----- */

  // VERIFY endpoint/body in Buffer API Explorer. Researched: POST
  // https://uploads.buffer.com/uploads/url with the source URL, returns an
  // asset with an id. We accept several response shapes defensively.
  async function uploadFromUrl(url) {
    const res = await fetch(uploadsUrl('/uploads/url'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey() },
      body: JSON.stringify({ url })
    });
    const text = await res.text();
    if (!res.ok) throw new Error('URL import HTTP ' + res.status + ': ' + text.slice(0, 300));
    const j = JSON.parse(text);
    const id = j.id || (j.asset && j.asset.id) || (j.data && (j.data.id || (j.data.asset && j.data.asset.id)));
    if (!id) throw new Error('URL import returned no asset id: ' + text.slice(0, 300));
    return id;
  }

  // VERIFY: researched uploads service supports tus; a plain multipart POST
  // may or may not be accepted. If this fails, the error is shown per-row and
  // the fallback is: upload the file in Buffer's own UI, or make the Drive
  // link public ("Anyone with the link") and retry URL import.
  async function uploadLocalFile(file) {
    const form = new FormData();
    form.append('file', file);
    const res = await fetch(uploadsUrl('/uploads'), {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + apiKey() },
      body: form
    });
    const text = await res.text();
    if (!res.ok) throw new Error('File upload HTTP ' + res.status + ': ' + text.slice(0, 300) +
      ' — verify the upload encoding (tus) in Buffer API Explorer, or use a public Drive link instead.');
    const j = JSON.parse(text);
    const id = j.id || (j.asset && j.asset.id) || (j.data && j.data.id);
    if (!id) throw new Error('File upload returned no asset id: ' + text.slice(0, 300));
    return id;
  }

  const CREATE_POST = `mutation CreatePost($input: CreatePostInput!) {
    createPost(input: $input) {
      ... on PostActionSuccess { post { id status dueAt channelId } }
      ... on MutationError { message }
    }
  }`;
  // VERIFY: return-field names + metadata enums in Buffer API Explorer.
  // YouTube categoryId 22 = People & Blogs (safe default for Shorts).

  function buildPayloads(b, assetId) {
    const base = {
      schedulingType: 'automatic', mode: 'customScheduled', dueAt: b.dueAtUtc,
      assets: [{ video: { id: assetId } }]
    };
    return {
      instagram: { ...base, channelId: channels.instagram && channels.instagram.id,
        text: b.igCaption,
        metadata: { instagram: { type: 'reel', shouldShareToFeed: true } } },
      youtube: { ...base, channelId: channels.youtube && channels.youtube.id,
        text: b.ytDesc || b.ytTitle,
        metadata: { youtube: { title: b.ytTitle, categoryId: '22' } } },
      tiktok: { ...base, channelId: channels.tiktok && channels.tiktok.id,
        text: b.ttCaption }
    };
  }

  $('runSchedule').addEventListener('click', async () => {
    const dry = $('dryRun').checked;
    const { batch, errors } = validate();
    if (errors.length) { setStatus($('scheduleStatus'), 'Fix the errors above first — nothing was sent.', 'error'); return; }
    if (!dry && !apiKey()) { setStatus($('scheduleStatus'), 'No Buffer API key saved. Add it in Setup, or tick Dry Run.', 'error'); return; }
    if (!dry && !confirm(`Schedule ${batch.length} video(s) × 3 channels in Buffer now?`)) return;

    $('runSchedule').disabled = true;
    results = [];
    const log = [];
    try {
      for (const b of batch) {
        setStatus($('scheduleStatus'), `${dry ? 'Dry-running' : 'Scheduling'} ${b.id}…`);
        let assetId = 'DRY-RUN-ASSET-ID';
        const outcome = { id: b.id, date: b.date, time: b.time,
          igStatus: '', ytStatus: '', ttStatus: '', igPostId: '', ytPostId: '', ttPostId: '', notes: '' };
        if (!dry) {
          try {
            const dl = driveDownloadUrl(b.driveUrl);
            if (dl) {
              try { assetId = await uploadFromUrl(dl); }
              catch (e) {
                if (!b.file) throw new Error('Drive URL import failed (' + e.message + '). ' +
                  'Make sure the Drive file is shared “Anyone with the link can view”, or pick the local video file in the batch editor and re-run this row.');
                assetId = await uploadLocalFile(b.file);
              }
            } else if (b.file) assetId = await uploadLocalFile(b.file);
            else throw new Error('No video source.');
          } catch (e) {
            outcome.notes = 'Upload failed: ' + e.message;
            outcome.igStatus = outcome.ytStatus = outcome.ttStatus = 'Prepared';
            results.push(outcome); log.push({ id: b.id, error: e.message }); continue;
          }
        }
        const payloads = buildPayloads(b, assetId);
        for (const [platform, input] of Object.entries(payloads)) {
          const statusKey = { instagram: 'igStatus', youtube: 'ytStatus', tiktok: 'ttStatus' }[platform];
          const idKey = { instagram: 'igPostId', youtube: 'ytPostId', tiktok: 'ttPostId' }[platform];
          if (dry) {
            log.push({ id: b.id, platform, mutation: CREATE_POST, variables: { input } });
            outcome[statusKey] = 'Dry run';
            continue;
          }
          try {
            const data = await bufferGraphQL(CREATE_POST, { input });
            if (data && data.createPost && data.createPost.message)
              throw new Error('Buffer rejected the post: ' + data.createPost.message);
            const post = data && data.createPost && (data.createPost.post || data.createPost);
            outcome[idKey] = (post && post.id) || '';
            outcome[statusKey] = 'Scheduled';
            log.push({ id: b.id, platform, response: data });
          } catch (e) {
            outcome[statusKey] = 'Prepared';
            outcome.notes += ` ${platform} failed: ${e.message}`;
            log.push({ id: b.id, platform, error: e.message, variables: { input } });
          }
        }
        results.push(outcome);
      }
      $('payloadDetails').hidden = false;
      $('payloadLog').textContent = JSON.stringify(log, null, 2);
      renderResults(dry);
      setStatus($('scheduleStatus'), dry
        ? `Dry Run complete ✓ ${batch.length} video(s) validated, payloads below. Nothing was sent to Buffer. Untick Dry Run to schedule for real.`
        : `Batch finished. Check the Results tab and paste the summary back into your sheet.`);
      if (!dry) showTab('results');
    } finally {
      $('runSchedule').disabled = false;
    }
  });

  function renderResults(dry) {
    const header = ['Content ID', 'Publish date', 'Publish time (SGT)',
      'Instagram status', 'YouTube status', 'TikTok status',
      'Buffer IG post ID', 'Buffer YT post ID', 'Buffer TikTok post ID', 'Notes'];
    const lines = results.map(r => [r.id, r.date, r.time, r.igStatus, r.ytStatus, r.ttStatus,
      r.igPostId, r.ytPostId, r.ttPostId, dry ? 'Dry run only — not scheduled' : r.notes]);
    $('resultsCsv').value = toCSV([header].concat(lines));
  }

  $('copyResults').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('resultsCsv').value); $('copyStatus').textContent = 'Copied ✓'; }
    catch (e) { $('resultsCsv').select(); document.execCommand('copy'); $('copyStatus').textContent = 'Copied ✓'; }
  });
  $('downloadResults').addEventListener('click', () => {
    const blob = new Blob([$('resultsCsv').value], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'buffer-batch-results.csv'; a.click();
    URL.revokeObjectURL(a.href);
  });

  /* ----- caption generator ----- */
  let genSeed = 0, generated = [];
  $('verseList').innerHTML = VERSES.map(([ref, text], i) =>
    `<div class="verse"><b>${esc(ref)}</b><br>${esc(text)}<br>
     <button class="btn ghost" data-verse="${i}" style="margin-top:8px;padding:6px 12px">Use this</button></div>`).join('');
  document.querySelectorAll('[data-verse]').forEach(b => b.addEventListener('click', () => {
    const [ref, text] = VERSES[+b.dataset.verse];
    $('genRef').value = ref; $('genLine').value = text;
    generateOne();
  }));

  function nextContentId() {
    const nums = rows.concat(generated).map(r => parseInt(String(r.id).replace(/\D/g, ''), 10)).filter(n => !isNaN(n));
    return 'S' + String((nums.length ? Math.max(...nums) : 0) + 1).padStart(3, '0');
  }

  function makeRow(category, ref, line) {
    const caps = generateCaptions(category, ref, line, genSeed++);
    return { id: nextContentId(), batch: '', category, driveFile: '', driveUrl: '',
      date: '', time: '19:30', ...caps,
      igStatus: 'Planned', ytStatus: 'Planned', ttStatus: 'Planned',
      notes: ref + ' — add Drive video link after rendering' };
  }

  function generateOne() {
    const row = makeRow($('genCategory').value, $('genRef').value, $('genLine').value);
    generated.push(row); renderGenerated();
  }
  $('genOne').addEventListener('click', generateOne);
  $('genFromList').addEventListener('click', () => {
    const start = generated.length % VERSES.length;
    for (let i = 0; i < 10; i++) {
      const [ref, text] = VERSES[(start + i) % VERSES.length];
      generated.push(makeRow($('genCategory').value, ref, text));
    }
    renderGenerated();
  });

  function renderGenerated() {
    if (!generated.length) { $('genOutput').innerHTML = ''; return; }
    $('genOutput').innerHTML =
      generated.map(r => `<div class="card"><h3>${esc(r.id)} · ${esc(r.category)}</h3>
        <p><strong>YouTube:</strong> ${esc(r.ytTitle)}</p>
        <p style="white-space:pre-wrap"><strong>Instagram:</strong>\n${esc(r.igCaption)}</p>
        <p><strong>TikTok:</strong> ${esc(r.ttCaption)}</p></div>`).join('') +
      `<div class="row wrap-row">
         <button class="btn primary" id="addGenerated">Add ${generated.length} row(s) to calendar as Planned</button>
         <button class="btn" id="exportGenerated">Export CSV for the sheet</button>
       </div>`;
    $('addGenerated').addEventListener('click', () => {
      rows = rows.concat(generated); generated = [];
      renderGenerated(); autoSelect(); renderTable(); showTab('calendar');
    });
    $('exportGenerated').addEventListener('click', () => {
      const header = ['Batch', 'Content ID', 'Category', 'Drive file', 'Drive URL', 'Publish date',
        'Publish time (SGT)', 'Instagram caption', 'YouTube title', 'YouTube description',
        'TikTok caption', 'Instagram status', 'YouTube status', 'TikTok status', 'Notes'];
      const csv = toCSV([header].concat(generated.map(r => [r.batch, r.id, r.category, r.driveFile,
        r.driveUrl, r.date, r.time, r.igCaption, r.ytTitle, r.ytDesc, r.ttCaption,
        r.igStatus, r.ytStatus, r.ttStatus, r.notes])));
      const blob = new Blob([csv], { type: 'text/csv' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = 'new-planned-videos.csv'; a.click();
      URL.revokeObjectURL(a.href);
    });
  }
}
