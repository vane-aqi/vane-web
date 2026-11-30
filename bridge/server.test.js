'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseLine } = require('./server.js');

test('maps the device fields onto the app fields', () => {
  assert.deepEqual(parseLine('{"temperature": 25.5, "humidity": 60, "pm25": 35, "pm10": 50}'), {
    temperatureC: 25.5,
    humidityPct: 60,
    pm25: 35,
    pm10: 50,
  });
});

test('leaves missing sensors out instead of reporting 0', () => {
  assert.deepEqual(parseLine('{"pm25": 8.1}'), { pm25: 8.1 });
});

test('ignores non-numeric values', () => {
  assert.deepEqual(parseLine('{"humidity": "high", "pm10": 20}'), { pm10: 20 });
});

test('rejects lines that are not usable', () => {
  assert.throws(() => parseLine('not json'));
  assert.throws(() => parseLine('{"battery": 90}'));
});

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

const { openHistory, SERIES_SQL, PATTERN_SQL, SUMMARY_CHANGE_SQL, RETENTION_MS, THROTTLE_MS } = require('./history.js');
const { createApp } = require('./server.js');
const { seed } = require('./seed.js');

const NOW = Date.UTC(2026, 10, 30, 12, 0, 0); // a Monday, noon UTC
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

/** A server on a random port over an in-memory database seeded with the sample rooms. */
async function seededServer() {
  const history = openHistory(':memory:', { now: () => NOW });
  seed(history, { now: NOW, tz: 0 });
  const server = createApp(history).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (url, init) => {
    const res = await fetch(base + url, init);
    return { status: res.status, body: await res.json() };
  };
  return { history, get, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('history: stores one row per reported metric, at most once a minute per monitor', () => {
  const h = openHistory(':memory:');
  const room = h.ensureRoom('Bedroom');
  assert.equal(h.record('m1', room, { temperatureC: 21, pm25: 4, humidityPct: undefined }, NOW), 2);
  assert.equal(h.record('m1', room, { temperatureC: 21.2, pm25: 5 }, NOW + 30_000), 0, 'within the minute: skipped');
  assert.equal(h.record('m2', room, { temperatureC: 21.1 }, NOW + 30_000), 1, 'another monitor has its own throttle');
  assert.equal(h.record('m1', room, { temperatureC: 21.3, co2Ppm: 700 }, NOW + THROTTLE_MS), 2);
  const rows = h.db.prepare('SELECT metric, COUNT(*) AS n FROM readings GROUP BY metric ORDER BY metric').all();
  assert.deepEqual(
    rows.map((r) => [r.metric, r.n]),
    [
      ['co2', 1],
      ['pm25', 1],
      ['temperature', 3],
    ],
  );
});

test('history: deletes readings older than 90 days', () => {
  const h = openHistory(':memory:');
  const room = h.ensureRoom('Kitchen');
  h.insertMany([
    ['m', room, 'co2', 600, NOW - RETENTION_MS - DAY],
    ['m', room, 'co2', 610, NOW - RETENTION_MS + MIN],
    ['m', room, 'co2', 620, NOW],
  ]);
  assert.equal(h.prune(NOW), 1);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM readings').get().n, 2);
});

test('history: a room keeps its history and earlier names when renamed', () => {
  const h = openHistory(':memory:');
  const id = h.ensureRoom('Bedroom');
  h.record('m1', id, { co2Ppm: 900 }, NOW);
  assert.equal(h.ensureRoom('bedroom'), id, 'same room, any case');

  const renamed = h.renameRoom(id, 'Main bedroom', NOW + DAY);
  assert.equal(renamed.id, id);
  assert.equal(renamed.name, 'Main bedroom');
  assert.deepEqual(renamed.formerNames, [{ name: 'Bedroom', renamedAt: NOW + DAY }]);
  assert.equal(h.ensureRoom('Main bedroom'), id, 'a replacement monitor joins the same room');
  assert.notEqual(h.ensureRoom('Bedroom'), id, 'the old name is free for a new room');

  assert.equal(h.renameRoom(id, 'main BEDROOM', NOW + 2 * DAY).formerNames.length, 1, 'case-only changes are not kept');
  assert.throws(() => h.renameRoom(id, 'Bedroom'), { status: 409 });
  assert.equal(h.renameRoom('nope', 'Attic'), null);
});

test('history: the queries use the (room, metric, time) index', () => {
  const h = openHistory(':memory:');
  const plan = (sql, params) =>
    h.db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(params)
      .map((r) => r.detail)
      .join('\n');
  const usesIndex = /SEARCH (readings|r) USING INDEX idx_readings_room_metric_time \(room_id=\? AND metric=\? AND recorded_at>\? AND recorded_at<\?\)/;
  const base = { metric: 'co2', until: 1, tz_ms: 0 };
  assert.match(plan(SERIES_SQL, { ...base, rooms: '["a"]', since: 0, bucket_ms: 1 }), usesIndex);
  assert.match(plan(PATTERN_SQL, { ...base, room: 'a', since: 0 }), usesIndex);
  const change = h.db.prepare(`EXPLAIN QUERY PLAN ${SUMMARY_CHANGE_SQL}`);
  change.setAllowUnknownNamedParameters(true);
  const changePlan = change
    .all({ ...base, room: 'a', zones: '[]', from: 0, since: 0, unit_ms: 1 })
    .map((r) => r.detail)
    .join('\n');
  assert.match(changePlan, usesIndex);
});

test('GET /api/rooms lists rooms with their earlier names', async () => {
  const s = await seededServer();
  try {
    const { status, body } = await s.get('/api/rooms');
    assert.equal(status, 200);
    assert.equal(body.simulated, true);
    assert.deepEqual(
      body.rooms.map((r) => r.id),
      ['living-room', 'bedroom', 'kitchen', 'office'],
    );
    assert.equal(body.rooms[3].formerNames[0].name, 'Study');
  } finally {
    await s.close();
  }
});

test('GET /api/history returns buckets per room with avg, min, max and a rolling average', async () => {
  const s = await seededServer();
  try {
    for (const [range, count, width] of [
      ['24h', 288, 5 * MIN],
      ['7d', 168, 60 * MIN],
      ['30d', 180, 240 * MIN],
    ]) {
      const { status, body } = await s.get(`/api/history?metric=co2&rooms=bedroom,kitchen&range=${range}&tz=0`);
      assert.equal(status, 200);
      assert.equal(body.bucketMs, width);
      assert.equal(body.simulated, true);
      const bedroom = body.rooms.find((r) => r.room === 'bedroom');
      assert.equal(bedroom.buckets.length, count, range);
      for (const b of bedroom.buckets) {
        assert.ok(b.min <= b.avg && b.avg <= b.max);
        assert.equal((b.t - body.from) % width, 0, 'aligned to the bucket grid');
      }
    }
    // The rolling average is the mean of up to 6 buckets.
    const { body } = await s.get('/api/history?metric=co2&rooms=bedroom&range=7d&tz=0');
    const b = body.rooms[0].buckets;
    const mean = b.slice(10, 16).reduce((sum, x) => sum + x.avg, 0) / 6;
    assert.ok(Math.abs(b[15].rolling - mean) < 1e-9);
    // Office went quiet two days ago: nothing in the last day.
    const office = await s.get('/api/history?metric=co2&rooms=office&range=24h&tz=0');
    assert.equal(office.body.rooms[0].buckets.length, 0);
  } finally {
    await s.close();
  }
});

test('GET /api/history/daily-pattern averages by weekday and hour, in local time', async () => {
  const s = await seededServer();
  try {
    const utc = await s.get('/api/history/daily-pattern?metric=co2&room=bedroom&days=28&tz=0');
    assert.equal(utc.status, 200);
    assert.equal(utc.body.cells.length, 7 * 24);
    const cell = (cells, weekday, hour) => cells.find((c) => c.weekday === weekday && c.hour === hour);
    // Doors shut overnight: 4am is far stuffier than 3pm.
    assert.ok(cell(utc.body.cells, 2, 4).avg > cell(utc.body.cells, 2, 15).avg + 200);
    // Shifting the clock moves the pattern: 3am at UTC+1 is 2am UTC.
    const plusOne = await s.get('/api/history/daily-pattern?metric=co2&room=bedroom&days=28&tz=60');
    assert.equal(cell(plusOne.body.cells, 2, 3).avg, cell(utc.body.cells, 2, 2).avg);
  } finally {
    await s.close();
  }
});

test('GET /api/history/summary gives zone shares, worst hour and the previous period', async () => {
  const s = await seededServer();
  try {
    const { status, body } = await s.get('/api/history/summary?metric=pm25&room=kitchen&range=7d&tz=0');
    assert.equal(status, 200);
    const { good, watch, alert } = body.zones;
    assert.ok(Math.abs(good + watch + alert - 1) < 1e-9);
    assert.ok(alert > 0, 'dinners push PM2.5 into the unhealthy zone');
    assert.ok(body.worstHour >= 17 && body.worstHour <= 20, `kitchen is worst around dinner, got ${body.worstHour}`);
    assert.ok(body.previous && body.previous.avg > 0 && body.previous.good > 0);
    // 30 days back there is nothing earlier to compare with.
    const month = await s.get('/api/history/summary?metric=pm25&room=kitchen&range=30d&tz=0');
    assert.equal(month.body.previous, null);
  } finally {
    await s.close();
  }
});

test('history routes reject anything outside the allowlist with a 400', async () => {
  const s = await seededServer();
  try {
    const bad = [
      '/api/history?metric=radon&rooms=bedroom&range=7d',
      '/api/history?metric=co2&rooms=bedroom&range=1y',
      '/api/history?metric=co2&range=7d',
      '/api/history?metric=co2&rooms=attic&range=7d',
      "/api/history?metric=co2&rooms=bedroom'%20OR%201=1--&range=7d",
      '/api/history?metric=co2&rooms=bedroom,kitchen,office,living-room,bedroom&range=7d',
      '/api/history?metric=co2&rooms=bedroom,bedroom&range=7d',
      '/api/history?metric=co2&rooms=bedroom&range=7d&tz=900',
      '/api/history?metric=co2&rooms=bedroom&range=7d&tz=1.5',
      '/api/history?metric=co2&metric=pm25&rooms=bedroom&range=7d',
      '/api/history/daily-pattern?metric=co2&room=bedroom&days=0',
      '/api/history/daily-pattern?metric=co2&room=bedroom&days=91',
      '/api/history/daily-pattern?metric=co2&room=bedroom,kitchen&days=7',
      '/api/history/summary?metric=co2&room=bedroom',
    ];
    for (const url of bad) {
      const { status, body } = await s.get(url);
      assert.equal(status, 400, url);
      assert.equal(typeof body.error, 'string');
    }
  } finally {
    await s.close();
  }
});

test('PATCH /api/rooms/:id renames a room and keeps its history', async () => {
  const s = await seededServer();
  try {
    const patch = (id, name) =>
      s.get(`/api/rooms/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
    const ok = await patch('bedroom', 'Main bedroom');
    assert.equal(ok.status, 200);
    assert.equal(ok.body.name, 'Main bedroom');
    assert.equal(ok.body.formerNames.at(-1).name, 'Bedroom');
    const after = await s.get('/api/history?metric=co2&rooms=bedroom&range=24h&tz=0');
    assert.equal(after.body.rooms[0].buckets.length, 288, 'history is untouched');

    assert.equal((await patch('bedroom', 'Kitchen')).status, 409);
    assert.equal((await patch('bedroom', '   ')).status, 400);
    assert.equal((await patch('attic', 'Loft')).status, 404);
  } finally {
    await s.close();
  }
});
