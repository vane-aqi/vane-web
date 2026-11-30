'use strict';

/**
 * Fill the history database with 30 days of simulated readings for the sample
 * rooms (Living room, Bedroom, Kitchen, Office), every 5 minutes.
 *
 *   npm run seed --prefix bridge
 *
 * The numbers come from src/app/core/history-generator.ts, the same generator the
 * web app uses when the bridge isn't running, so both show identical history.
 * It's reproducible: every value depends only on the room, metric, time and time
 * zone. Running it again replaces the sample rooms' history; other rooms are left alone.
 * The database is marked as simulated, and the app labels it that way.
 */

const path = require('node:path');
const { openHistory } = require('./history.js');
const {
  SAMPLE_HISTORY_ROOMS,
  HISTORY_METRIC_IDS,
  DAY_MS,
  sampleTimes,
  sampleValue,
  sampleRoomReports,
} = require('../src/app/core/history-generator.ts');

const DB_FILE = process.env.VANE_DB || path.join(__dirname, 'data', 'vane.db');
const DAYS = 30;

function seed(history, { now = Date.now(), tz = -new Date().getTimezoneOffset() } = {}) {
  const { db } = history;
  const ids = JSON.stringify(SAMPLE_HISTORY_ROOMS.map((r) => r.id));
  db.prepare('DELETE FROM readings WHERE room_id IN (SELECT value FROM json_each(?))').run(ids);
  db.prepare('DELETE FROM room_names WHERE room_id IN (SELECT value FROM json_each(?))').run(ids);
  db.prepare('DELETE FROM rooms WHERE id IN (SELECT value FROM json_each(?))').run(ids);

  const insertRoom = db.prepare('INSERT INTO rooms (id, name, created_at) VALUES (?, ?, ?)');
  const insertName = db.prepare('INSERT INTO room_names (room_id, name, renamed_at) VALUES (?, ?, ?)');
  const from = now - DAYS * DAY_MS;
  const times = sampleTimes(from, now);
  let total = 0;

  for (const [i, room] of SAMPLE_HISTORY_ROOMS.entries()) {
    // Created a moment apart so they list in the same order as on the dashboard.
    insertRoom.run(room.id, room.name, from + i);
    for (const former of room.formerNames) insertName.run(room.id, former.name, now - former.renamedAgoMs);

    const rows = [];
    for (const t of times) {
      if (!sampleRoomReports(room.id, t, now)) continue;
      for (const metric of HISTORY_METRIC_IDS) {
        rows.push([`sample-${room.id}`, room.id, metric, sampleValue(room.id, metric, t, tz), t]);
      }
    }
    history.insertMany(rows);
    total += rows.length;
  }
  history.markSeeded(now);
  return total;
}

if (require.main === module) {
  const history = openHistory(DB_FILE);
  const started = Date.now();
  const rows = seed(history);
  history.close();
  console.log(
    `Seeded ${rows.toLocaleString()} simulated readings (${DAYS} days, ${SAMPLE_HISTORY_ROOMS.length} rooms) into ${path.relative(process.cwd(), DB_FILE)} in ${((Date.now() - started) / 1000).toFixed(1)}s`,
  );
}

module.exports = { seed };
