'use strict';

/**
 * Reading history, stored in SQLite (Node's built-in node:sqlite, no extra dependency).
 *
 * History belongs to a room, not to a monitor or a name:
 *   - renaming a room keeps its history (earlier names are kept in room_names)
 *   - a replacement monitor connected to the same room continues its history
 *   - a monitor moved to another room starts that room's history, not the old one's
 *
 * Readings are stored in long format (one row per metric per reading), so a new
 * sensor needs no migration. Values are in SensorSnapshot units (°C, %, µg/m³, ppm, ppb, hPa).
 *
 * Zone boundaries come from src/app/core/thresholds.json, the same file the app uses.
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const THRESHOLDS = require('../src/app/core/thresholds.json');

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Keep this long, then delete. */
const RETENTION_MS = 90 * DAY_MS;
/** At most one stored row per monitor per metric in this window. */
const THROTTLE_MS = MINUTE_MS;

const METRICS = ['co2', 'pm25', 'pm10', 'temperature', 'humidity', 'pressure', 'co', 'isoprene', 'ethane'];

/** SensorSnapshot field → metric id. */
const SNAPSHOT_FIELDS = {
  co2Ppm: 'co2',
  pm25: 'pm25',
  pm10: 'pm10',
  temperatureC: 'temperature',
  humidityPct: 'humidity',
  pressureHpa: 'pressure',
  coPpm: 'co',
  isoprenePpb: 'isoprene',
  ethanePpb: 'ethane',
};

/** Each range: how far back, and how wide each bucket is. */
const RANGES = {
  '24h': { span: DAY_MS, bucket: 5 * MINUTE_MS, unit: HOUR_MS },
  '7d': { span: 7 * DAY_MS, bucket: HOUR_MS, unit: DAY_MS },
  '30d': { span: 30 * DAY_MS, bucket: 4 * HOUR_MS, unit: DAY_MS },
};

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS rooms (
    id          TEXT    PRIMARY KEY,
    name        TEXT    NOT NULL,
    created_at  INTEGER NOT NULL
  );
  -- A room's earlier names. renamed_at is when it stopped being called this.
  CREATE TABLE IF NOT EXISTS room_names (
    room_id     TEXT    NOT NULL REFERENCES rooms(id),
    name        TEXT    NOT NULL,
    renamed_at  INTEGER NOT NULL,
    PRIMARY KEY (room_id, renamed_at)
  );
  CREATE TABLE IF NOT EXISTS readings (
    id          INTEGER PRIMARY KEY,
    monitor_id  TEXT    NOT NULL,
    room_id     TEXT    NOT NULL,
    metric      TEXT    NOT NULL,   -- co2 | pm25 | pm10 | temperature | humidity | pressure | co | isoprene | ethane
    value       REAL    NOT NULL,   -- SI units as in SensorSnapshot (°C, %, µg/m³, ppm, ppb, hPa)
    recorded_at INTEGER NOT NULL    -- unix ms, UTC
  );
  CREATE INDEX IF NOT EXISTS idx_readings_room_metric_time ON readings (room_id, metric, recorded_at);
  -- Small key/value facts about the database, e.g. 'seeded_at' when it holds simulated history.
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

// ---------------------------------------------------------------------------
// The three history queries. node:sqlite binds JS numbers as REAL, so integer
// division is spelled out with CAST. Every input is a bound parameter; room lists are
// passed as a JSON array and expanded with json_each, so no SQL is ever built
// from strings. Times are shifted by the client's UTC offset (:tz_ms) so
// buckets and hours of the day follow the user's local clock.
// ---------------------------------------------------------------------------

/** Time buckets per room, each with avg/min/max, plus a rolling average of the last 6 buckets. */
const SERIES_SQL = `
  WITH buckets AS (
    SELECT room_id,
           CAST((recorded_at + :tz_ms) / :bucket_ms AS INTEGER) * :bucket_ms - :tz_ms AS bucket,
           AVG(value) AS avg, MIN(value) AS min, MAX(value) AS max, COUNT(*) AS n
    FROM readings
    WHERE room_id IN (SELECT value FROM json_each(:rooms))
      AND metric = :metric
      AND recorded_at >= :since AND recorded_at < :until
    GROUP BY room_id, bucket
  )
  SELECT room_id AS room, bucket, avg, min, max, n,
         AVG(avg) OVER (PARTITION BY room_id ORDER BY bucket ROWS BETWEEN 5 PRECEDING AND CURRENT ROW) AS rolling
  FROM buckets
  ORDER BY room_id, bucket`;

/** Average by weekday (0 = Sunday) × hour of day, in the client's local time. */
const PATTERN_SQL = `
  SELECT CAST(strftime('%w', (recorded_at + :tz_ms) / 1000, 'unixepoch') AS INTEGER) AS weekday,
         CAST(strftime('%H', (recorded_at + :tz_ms) / 1000, 'unixepoch') AS INTEGER) AS hour,
         AVG(value) AS avg, COUNT(*) AS n
  FROM readings
  WHERE room_id = :room AND metric = :metric AND recorded_at >= :since AND recorded_at < :until
  GROUP BY weekday, hour
  ORDER BY weekday, hour`;

/** Readings in the current period, labeled with their zone (zones passed as JSON from thresholds.json). */
const ZONED_CTE = `
  zones AS (
    SELECT json_extract(value, '$.lo') AS lo, json_extract(value, '$.hi') AS hi, json_extract(value, '$.tone') AS tone
    FROM json_each(:zones)
  ),
  zoned AS (
    SELECT r.value, r.recorded_at, z.tone
    FROM readings r JOIN zones z ON r.value >= z.lo AND r.value < z.hi
    WHERE r.room_id = :room AND r.metric = :metric AND r.recorded_at >= :from AND r.recorded_at < :until
  )`;

/** Share of the period in each zone, and the overall average. */
const SUMMARY_ZONES_SQL = `
  WITH ${ZONED_CTE}
  SELECT tone, COUNT(*) AS n, AVG(value) AS avg FROM zoned GROUP BY tone`;

/**
 * Per hour of day: average, and how bad it tends to be. Readings outside the healthy
 * zone count 1, unhealthy (alert) ones count 2, so the "worst hour" is the one most
 * often out of range, with unhealthy readings weighing double.
 */
const SUMMARY_HOURS_SQL = `
  WITH ${ZONED_CTE}
  SELECT CAST(strftime('%H', (recorded_at + :tz_ms) / 1000, 'unixepoch') AS INTEGER) AS hour,
         AVG(value) AS avg,
         AVG(CASE tone WHEN 'good' THEN 0.0 WHEN 'watch' THEN 1.0 ELSE 2.0 END) AS badness
  FROM zoned
  GROUP BY hour`;

/**
 * This period against the one before: daily (hourly for 24h) averages, grouped
 * into the two periods, compared with LAG().
 */
const SUMMARY_CHANGE_SQL = `
  WITH ${ZONED_CTE},
  daily AS (
    SELECT CAST((recorded_at + :tz_ms) / :unit_ms AS INTEGER) AS unit,
           MIN(recorded_at) AS starts,
           AVG(value) AS avg,
           AVG(CASE WHEN tone = 'good' THEN 1.0 ELSE 0.0 END) AS good
    FROM zoned
    GROUP BY unit
  ),
  periods AS (
    SELECT CASE WHEN starts >= :since THEN 1 ELSE 0 END AS current,
           AVG(avg) AS avg, AVG(good) AS good, COUNT(*) AS units
    FROM daily
    GROUP BY current
  )
  SELECT current, avg, good, units,
         LAG(avg)  OVER (ORDER BY current) AS prev_avg,
         LAG(good) OVER (ORDER BY current) AS prev_good
  FROM periods
  ORDER BY current`;

function slug(name) {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40) || 'room'
  );
}

/** A metric's zones as [lo, hi) with the outer ends open, so out-of-scale values still land in a zone. */
function zonesFor(metric) {
  const zones = THRESHOLDS[metric].zones;
  return zones.map((z, i) => ({
    lo: i === 0 ? -1e12 : z.from,
    hi: i === zones.length - 1 ? 1e12 : z.to,
    tone: z.tone,
  }));
}

/**
 * Open (or create) the history database. `file` is a path or ':memory:'.
 * `now` can be replaced in tests.
 */
function openHistory(file, { now = Date.now } = {}) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);

  const stmt = {
    roomByName: db.prepare('SELECT id FROM rooms WHERE lower(name) = lower(?)'),
    roomById: db.prepare('SELECT id, name, created_at FROM rooms WHERE id = ?'),
    insertRoom: db.prepare('INSERT INTO rooms (id, name, created_at) VALUES (?, ?, ?)'),
    renameRoom: db.prepare('UPDATE rooms SET name = ? WHERE id = ?'),
    insertFormerName: db.prepare('INSERT OR REPLACE INTO room_names (room_id, name, renamed_at) VALUES (?, ?, ?)'),
    rooms: db.prepare(`
      SELECT r.id, r.name, r.created_at,
             (SELECT json_group_array(json_object('name', n.name, 'renamedAt', n.renamed_at))
                FROM (SELECT * FROM room_names WHERE room_id = r.id ORDER BY renamed_at) n) AS former,
             (SELECT MAX(recorded_at) FROM readings WHERE room_id = r.id) AS last_at
      FROM rooms r ORDER BY r.created_at, r.id`),
    insertReading: db.prepare(
      'INSERT INTO readings (monitor_id, room_id, metric, value, recorded_at) VALUES (?, ?, ?, ?, ?)',
    ),
    prune: db.prepare('DELETE FROM readings WHERE recorded_at < ?'),
    series: db.prepare(SERIES_SQL),
    pattern: db.prepare(PATTERN_SQL),
    summaryZones: db.prepare(SUMMARY_ZONES_SQL),
    summaryHours: db.prepare(SUMMARY_HOURS_SQL),
    summaryChange: db.prepare(SUMMARY_CHANGE_SQL),
    getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
    setMeta: db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)'),
  };

  // The summary queries share one parameter object; each uses only some of it.
  for (const s of [stmt.summaryZones, stmt.summaryHours, stmt.summaryChange]) s.setAllowUnknownNamedParameters(true);

  /** monitorId:metric → when a row was last stored. */
  const lastWrite = new Map();

  function transaction(fn) {
    db.exec('BEGIN');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function roomInfo(row) {
    return {
      id: row.id,
      name: row.name,
      formerNames: JSON.parse(row.former ?? '[]'),
      lastReadingAt: row.last_at ?? null,
    };
  }

  return {
    db,

    /** The room called `name` (any case), created if it doesn't exist yet. Returns its id. */
    ensureRoom(name, at = now()) {
      const existing = stmt.roomByName.get(name);
      if (existing) return existing.id;
      const base = slug(name);
      let id = base;
      for (let n = 2; stmt.roomById.get(id); n++) id = `${base}-${n}`;
      stmt.insertRoom.run(id, name, at);
      return id;
    },

    /** Give a room a new name, keeping its history. Null if no such room; throws 409 if the name is taken. */
    renameRoom(id, name, at = now()) {
      const room = stmt.roomById.get(id);
      if (!room) return null;
      if (room.name === name) return roomInfo(stmt.rooms.all().find((r) => r.id === id));
      const clash = stmt.roomByName.get(name);
      if (clash && clash.id !== id) {
        const err = new Error('Another room already has that name.');
        err.status = 409;
        throw err;
      }
      transaction(() => {
        // A case-only change ("bedroom" → "Bedroom") isn't worth remembering as a former name.
        if (room.name.toLowerCase() !== name.toLowerCase()) stmt.insertFormerName.run(id, room.name, at);
        stmt.renameRoom.run(name, id);
      });
      return roomInfo(stmt.rooms.all().find((r) => r.id === id));
    },

    /** Every room with its earlier names and when it last reported. */
    rooms() {
      return stmt.rooms.all().map(roomInfo);
    },

    hasRoom(id) {
      return Boolean(stmt.roomById.get(id));
    },

    /** A room's current name, or null. */
    roomName(id) {
      return stmt.roomById.get(id)?.name ?? null;
    },

    /**
     * Store a monitor's latest reading: one row per metric it reports, at most one
     * row per monitor per metric per minute, all in one transaction. Returns rows written.
     */
    record(monitorId, roomId, snapshot, at = now()) {
      const rows = [];
      for (const [field, metric] of Object.entries(SNAPSHOT_FIELDS)) {
        const value = snapshot?.[field];
        if (typeof value !== 'number' || !Number.isFinite(value)) continue;
        const key = `${monitorId}:${metric}`;
        const last = lastWrite.get(key);
        if (last !== undefined && at - last < THROTTLE_MS) continue;
        rows.push([metric, value, key]);
      }
      if (!rows.length) return 0;
      transaction(() => {
        for (const [metric, value] of rows) stmt.insertReading.run(monitorId, roomId, metric, value, at);
      });
      for (const [, , key] of rows) lastWrite.set(key, at);
      return rows.length;
    },

    /** Delete readings older than the retention window. Returns how many were removed. */
    prune(at = now()) {
      return Number(stmt.prune.run(at - RETENTION_MS).changes);
    },

    /** Many rows at once, for the seed script. rows: [monitorId, roomId, metric, value, recordedAt][] */
    insertMany(rows) {
      transaction(() => {
        for (const r of rows) stmt.insertReading.run(...r);
      });
    },

    markSeeded(at = now()) {
      stmt.setMeta.run('seeded_at', String(at));
    },

    /** True when the database holds seeded (simulated) history. */
    isSimulated() {
      return Boolean(stmt.getMeta.get('seeded_at'));
    },

    /** Bucketed history for up to four rooms. */
    series({ metric, rooms, range, tz = 0, at = now() }) {
      const { span, bucket } = RANGES[range];
      const tzMs = tz * MINUTE_MS;
      const until = Math.floor((at + tzMs) / bucket) * bucket - tzMs + bucket;
      const since = until - Math.round(span / bucket) * bucket;
      const rows = stmt.series.all({
        rooms: JSON.stringify(rooms),
        metric,
        since,
        until,
        bucket_ms: bucket,
        tz_ms: tzMs,
      });
      return {
        metric,
        range,
        bucketMs: bucket,
        from: since,
        to: until,
        rooms: rooms.map((room) => ({
          room,
          buckets: rows
            .filter((r) => r.room === room)
            .map((r) => ({ t: r.bucket, avg: r.avg, min: r.min, max: r.max, rolling: r.rolling, n: r.n })),
        })),
      };
    },

    /** Average by weekday × hour of day, over the last `days` days. */
    dailyPattern({ metric, room, days, tz = 0, at = now() }) {
      const cells = stmt.pattern.all({ room, metric, since: at - days * DAY_MS, until: at + 1, tz_ms: tz * MINUTE_MS });
      return { metric, room, days, cells: cells.map((c) => ({ weekday: c.weekday, hour: c.hour, avg: c.avg, n: c.n })) };
    },

    /** Average, share of time in each zone, worst and peak hour, and the change against the previous period. */
    summary({ metric, room, range, tz = 0, at = now() }) {
      const { span, unit } = RANGES[range];
      const params = {
        room,
        metric,
        zones: JSON.stringify(zonesFor(metric)),
        until: at + 1,
        tz_ms: tz * MINUTE_MS,
      };
      const since = at - span;

      const zoneRows = stmt.summaryZones.all({ ...params, from: since });
      const total = zoneRows.reduce((sum, r) => sum + r.n, 0);
      const share = { good: 0, watch: 0, alert: 0 };
      let weighted = 0;
      for (const r of zoneRows) {
        share[r.tone] = total ? r.n / total : 0;
        weighted += r.avg * r.n;
      }

      const hours = stmt.summaryHours.all({ ...params, from: since });
      const peak = hours.reduce((best, h) => (!best || h.avg > best.avg ? h : best), null);
      const worst = hours.reduce((best, h) => (h.badness > 0 && (!best || h.badness > best.badness) ? h : best), null);

      const change = stmt.summaryChange.all({ ...params, from: since - span, since, unit_ms: unit });
      const current = change.find((r) => r.current === 1);

      return {
        metric,
        room,
        range,
        readings: total,
        avg: total ? weighted / total : null,
        zones: share,
        peakHour: peak ? peak.hour : null,
        worstHour: worst ? worst.hour : null,
        worstHourAvg: worst ? worst.avg : null,
        previous:
          current && current.prev_avg !== null ? { avg: current.prev_avg, good: current.prev_good } : null,
      };
    },

    close() {
      db.close();
    },
  };
}

module.exports = {
  openHistory,
  METRICS,
  RANGES,
  RETENTION_MS,
  THROTTLE_MS,
  SERIES_SQL,
  PATTERN_SQL,
  SUMMARY_CHANGE_SQL,
  slug,
};
