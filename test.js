'use strict';
const fs = require('fs');
const assert = require('assert');
const app = require('./app.js');

// CSV parsing: quotes, embedded commas/newlines, escaped quotes
const grid = app.parseCSV('a,b\r\n"hello, world","say ""hi""\nthere"\r\n1,2');
assert.strictEqual(grid.length, 3);
assert.strictEqual(grid[1][0], 'hello, world');
assert.strictEqual(grid[1][1], 'say "hi"\nthere');

// Sample calendar import + header mapping + eligibility
const rows = app.rowsFromCSV(fs.readFileSync(__dirname + '/sample-calendar.csv', 'utf8'));
assert.strictEqual(rows.length, 5);
assert.strictEqual(rows[0].id, 'S001');
assert.strictEqual(rows[0].igStatus, 'Posted');
assert.ok(rows[2].igCaption.includes('shepherd'));
const eligible = rows.filter(app.rowEligible).map(r => r.id);
assert.deepStrictEqual(eligible, ['S003', 'S004', 'S005']); // Posted/Scheduled skipped

// Drive ID extraction + download URL
assert.strictEqual(app.extractDriveId(rows[0].driveUrl), '1AbCdEfGhIjKlMnOpQrStUvWxYz012345');
assert.ok(app.driveDownloadUrl(rows[0].driveUrl).includes('uc?export=download&id=1AbC'));
assert.strictEqual(app.extractDriveId('https://example.com/nope'), null);

// Sheet ID normalization: bare ID or full link both work
assert.strictEqual(app.normalizeSheetId('1AbCdEfGhIjKlMnOpQrStUvWxYz012345'), '1AbCdEfGhIjKlMnOpQrStUvWxYz012345');
assert.strictEqual(
  app.normalizeSheetId('https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/edit?usp=sharing'),
  '1AbCdEfGhIjKlMnOpQrStUvWxYz012345');
assert.strictEqual(app.normalizeSheetId('  https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345  '),
  '1AbCdEfGhIjKlMnOpQrStUvWxYz012345');
assert.strictEqual(app.normalizeSheetId('not a sheet'), '');

// SGT -> UTC conversion (19:30 SGT = 11:30 UTC)
assert.strictEqual(app.sgtToUtcIso('2026-12-28', '19:30'), '2026-12-28T11:30:00.000Z');
assert.strictEqual(app.sgtToUtcIso('', '19:30'), null);

// Weekday slots: 2026-12-24 is a Thursday (SGT wall clock passed in)
const slots = app.nextWeekdaySlots(3, new Date(Date.UTC(2026, 11, 24, 9, 0)));
assert.deepStrictEqual(slots, ['2026-12-25T19:30', '2026-12-28T19:30', '2026-12-29T19:30']);

// Caption generator
const caps = app.generateCaptions('Scripture', 'Psalm 46:10', 'Be still, and know that I am God.', 0);
assert.ok(caps.igCaption.includes('Psalm 46:10'));
assert.ok(caps.ytTitle.includes('#shorts'));
assert.ok(caps.ttCaption.includes('#bibletok'));

// CSV round-trip
const csv = app.toCSV([['a', 'b,c'], ['x"y', 'line\nbreak']]);
assert.deepStrictEqual(app.parseCSV(csv), [['a', 'b,c'], ['x"y', 'line\nbreak']]);

console.log('All tests passed ✓');
