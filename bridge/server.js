'use strict';

/**
 * Vane bridge.
 *
 * Browsers can't read serial ports, so this small server does it for them.
 * Each Vane monitor plugs in over USB and prints one JSON object per line:
 *
 *   {"temperature": 25.5, "humidity": 60, "pm25": 35, "pm10": 50}
 *
 * The bridge keeps one connection per monitor (one per room) and streams every
 * monitor's latest reading to the web app with server-sent events.
 *
 *   npm start          real serial ports
 *   npm run mock       two fake monitors on fake ports, for trying it without hardware
 *
 * API (all JSON):
 *   GET    /api/health              { ok: true }
 *   GET    /api/ports               serial ports on this computer
 *   GET    /api/monitors            every monitor and its latest reading
 *   GET    /api/monitors/stream     the same list, pushed on every change (text/event-stream)
 *   POST   /api/monitors            connect one: { "portPath": "/dev/tty.usbserial-1", "name": "Bedroom" }
 *   DELETE /api/monitors/:id        disconnect one
 *
 * History (stored in SQLite at bridge/data/vane.db; see history.js). History belongs to a
 * room, so renaming a room or replacing its monitor keeps it. Every parameter is checked
 * against an allowlist and anything else gets a 400.
 *   GET    /api/rooms               every room with history: { id, name, formerNames, lastReadingAt }
 *   PATCH  /api/rooms/:id           rename a room, keeping its history: { "name": "Main bedroom" }
 *   GET    /api/history?metric=co2&rooms=bedroom,kitchen&range=24h|7d|30d&tz=-300
 *                                   time buckets per room (5 min for 24h, 1 h for 7d, 4 h for 30d),
 *                                   each with avg, min, max and a rolling average of the last 6 buckets
 *   GET    /api/history/daily-pattern?metric=co2&room=bedroom&days=30&tz=-300
 *                                   average by weekday × hour of day, for a heatmap
 *   GET    /api/history/summary?metric=co2&room=bedroom&range=7d&tz=-300
 *                                   average, share of time in each zone, worst and peak hour,
 *                                   and the previous period for comparison
 *   metric: co2 | pm25 | pm10 | temperature | humidity | pressure | co | isoprene | ethane
 *   rooms:  1–4 room ids from /api/rooms, comma-separated (room: exactly one)
 *   tz:     the browser's offset from UTC in minutes, east positive (-new Date().getTimezoneOffset())
 *   days:   1–90
 *   Every history reply also says whether the data is simulated (seeded with `npm run seed`).
 *
 * History is written as readings arrive (at most one row per monitor per metric per
 * minute) and anything older than 90 days is deleted on start-up and once a day.
 */

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { SerialPort, SerialPortMock } = require('serialport');
const { ReadlineParser } = require('@serialport/parser-readline');
const { openHistory, METRICS, RANGES } = require('./history.js');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'device-config.json'), 'utf8'));
const MOCK = process.argv.includes('--mock');
const PORT = Number(process.env.PORT) || config.server.port;
const BAUD_RATE = config.device.baudRate;
const STALE_AFTER_MS = config.device.staleAfterMs;
const Port = MOCK ? SerialPortMock : SerialPort;
const DB_FILE = process.env.VANE_DB || path.join(__dirname, 'data', 'vane.db');

/** The history database. Set by createApp(). */
let history = null;

/** id -> { id, name, portPath, port, reading, lastSeen, error, closing, retries } */
const monitors = new Map();
/** Open server-sent-event responses. */
const clients = new Set();

// ---------------------------------------------------------------------------
// Device data
// ---------------------------------------------------------------------------

/**
 * Turn one line from a device into the app's reading fields. Only fields the
 * device actually sent are included; a missing sensor stays missing rather
 * than turning into 0. Throws if the line isn't usable.
 */
function parseLine(line) {
  const raw = JSON.parse(line);
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  let temperatureC = num(raw.temperature);
  if (temperatureC !== undefined && config.device.temperatureUnit === 'fahrenheit') {
    temperatureC = ((temperatureC - 32) * 5) / 9;
  }
  const reading = {
    temperatureC,
    humidityPct: num(raw.humidity),
    pm25: num(raw.pm25),
    pm10: num(raw.pm10),
    // Not sent by the current device, but read if newer firmware adds them.
    co2Ppm: num(raw.co2),
    pressureHpa: num(raw.pressure),
    coPpm: num(raw.co),
    isoprenePpb: num(raw.isoprene),
    ethanePpb: num(raw.ethane),
  };
  for (const key of Object.keys(reading)) if (reading[key] === undefined) delete reading[key];
  if (!Object.keys(reading).length) throw new Error('No known sensor fields');
  return reading;
}

/** What the web app sees for one monitor. */
function toFeed(m) {
  const fresh = m.lastSeen !== null && Date.now() - m.lastSeen < STALE_AFTER_MS;
  const online = Boolean(m.port && m.port.isOpen) && fresh;
  return {
    id: m.id,
    name: m.name,
    roomId: m.roomId,
    portPath: m.portPath,
    online,
    simulated: MOCK,
    error: m.error,
    lastSeen: m.lastSeen ? new Date(m.lastSeen).toISOString() : null,
    snapshot: online && m.reading ? { ...m.reading, takenAt: new Date(m.lastSeen).toISOString() } : null,
  };
}

function list() {
  return [...monitors.values()].map(toFeed);
}

function broadcast() {
  const message = `event: monitors\ndata: ${JSON.stringify(list())}\n\n`;
  for (const res of clients) res.write(message);
}

// ---------------------------------------------------------------------------
// Serial connections
// ---------------------------------------------------------------------------

function slugFor(name) {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'monitor';
  let id = base;
  for (let n = 2; monitors.has(id); n++) id = `${base}-${n}`;
  return id;
}

function openPort(portPath) {
  return new Promise((resolve, reject) => {
    const port = new Port({ path: portPath, baudRate: BAUD_RATE, autoOpen: false });
    port.open((err) => (err ? reject(err) : resolve(port)));
  });
}

async function attach(m) {
  const port = await openPort(m.portPath);
  m.port = port;
  m.retries = 0;
  m.error = null;

  const parser = port.pipe(new ReadlineParser({ delimiter: '\n' }));
  parser.on('data', (line) => {
    const text = String(line).trim();
    if (!text) return;
    try {
      m.reading = { ...m.reading, ...parseLine(text) };
      m.lastSeen = Date.now();
      m.error = null;
      history?.record(m.id, m.roomId, m.reading, m.lastSeen);
    } catch {
      m.error = 'The monitor sent data the bridge could not read.';
    }
    broadcast();
  });

  port.on('error', (err) => {
    m.error = err.message;
    broadcast();
  });

  port.on('close', () => {
    broadcast();
    if (!m.closing) reconnect(m);
  });

  if (MOCK) startFakeFirmware(m);
}

/** Unplugged or crashed? Try a few times before giving up. */
function reconnect(m) {
  if (m.retries >= config.device.reconnectAttempts) {
    m.error = 'Lost connection to the monitor.';
    broadcast();
    return;
  }
  m.retries += 1;
  setTimeout(() => {
    if (!monitors.has(m.id) || m.closing) return;
    attach(m).catch((err) => {
      m.error = err.message;
      reconnect(m);
    });
  }, config.device.reconnectDelayMs);
}

async function connectMonitor({ portPath, name }) {
  if ([...monitors.values()].some((m) => m.portPath === portPath)) {
    const err = new Error('That port is already connected.');
    err.status = 409;
    throw err;
  }
  // The room this monitor reports for. An existing room with this name (any case) keeps its
  // history, and the monitor takes the room's name as it's stored ("bedroom" joins "Bedroom").
  const roomId = history ? history.ensureRoom(name) : null;
  if (roomId) name = history.roomName(roomId) ?? name;
  const m = {
    id: slugFor(name),
    name,
    roomId,
    portPath,
    port: null,
    reading: null,
    lastSeen: null,
    error: null,
    closing: false,
    retries: 0,
  };
  await attach(m);
  monitors.set(m.id, m);
  broadcast();
  return toFeed(m);
}

function disconnectMonitor(id) {
  const m = monitors.get(id);
  if (!m) return false;
  m.closing = true;
  clearInterval(m.fakeTimer);
  monitors.delete(id);
  if (m.port && m.port.isOpen) m.port.close();
  broadcast();
  return true;
}

// ---------------------------------------------------------------------------
// Mock mode: fake ports with fake firmware printing JSON lines
// ---------------------------------------------------------------------------

const MOCK_PORTS = ['/dev/vane-mock-1', '/dev/vane-mock-2'];

function setUpMockPorts() {
  for (const p of MOCK_PORTS) SerialPortMock.binding.createPort(p, { echo: false, record: false });
}

function startFakeFirmware(m) {
  const base = m.portPath.endsWith('2')
    ? { temperature: 24.6, humidity: 58, pm25: 14, pm10: 41 }
    : { temperature: 21.3, humidity: 44, pm25: 6.2, pm10: 18 };
  const jitter = (v, spread) => Math.round((v + (Math.random() - 0.5) * spread) * 10) / 10;
  clearInterval(m.fakeTimer);
  m.fakeTimer = setInterval(() => {
    if (!m.port || !m.port.isOpen) return;
    const line = JSON.stringify({
      temperature: jitter(base.temperature, 0.6),
      humidity: Math.round(jitter(base.humidity, 3)),
      pm25: jitter(base.pm25, 2),
      pm10: Math.round(jitter(base.pm10, 6)),
    });
    m.port.port.emitData(`${line}\n`);
  }, 2000);
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

/**
 * The HTTP app, using the given history database. Tests pass an in-memory one.
 */
function createApp(historyDb) {
  history = historyDb;
  const app = express();
  app.use(express.json());

  app.get('/api/health', (req, res) => res.json({ ok: true, mock: MOCK }));

  app.get('/api/ports', async (req, res) => {
    try {
      const ports = await Port.list();
      const used = new Set([...monitors.values()].map((m) => m.portPath));
      res.json(ports.map((p) => ({ path: p.path, manufacturer: p.manufacturer ?? null, inUse: used.has(p.path) })));
    } catch (err) {
      res.status(500).json({ error: 'Could not list serial ports.', details: err.message });
    }
  });

  app.get('/api/monitors', (req, res) => res.json(list()));

  app.get('/api/monitors/stream', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    res.write(`event: monitors\ndata: ${JSON.stringify(list())}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
  });

  app.post('/api/monitors', async (req, res) => {
    const portPath = typeof req.body?.portPath === 'string' ? req.body.portPath.trim() : '';
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 40) : '';
    if (!portPath || !name) {
      return res.status(400).json({ error: 'Both a port and a room name are required.' });
    }
    try {
      res.status(201).json(await connectMonitor({ portPath, name }));
    } catch (err) {
      res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not open that port.', details: err.message });
    }
  });

  app.delete('/api/monitors/:id', (req, res) => {
    if (!disconnectMonitor(req.params.id)) return res.status(404).json({ error: 'No monitor with that id.' });
    res.status(204).end();
  });

  // History -------------------------------------------------------------------

  const ROOM_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;

  /** A 400 with a readable message. */
  function badRequest(res, message) {
    return res.status(400).json({ error: message });
  }

  /** Read and check the shared history params. Returns { ok, ... } or { error }. */
  function historyParams(query, { multipleRooms = false, needsRange = true, needsDays = false } = {}) {
    const str = (v) => (typeof v === 'string' ? v : undefined);
    const metric = str(query.metric);
    if (!metric || !METRICS.includes(metric)) return { error: `metric must be one of: ${METRICS.join(', ')}.` };

    const out = { metric };
    if (needsRange) {
      const range = str(query.range);
      if (!range || !Object.hasOwn(RANGES, range)) return { error: 'range must be 24h, 7d or 30d.' };
      out.range = range;
    }
    if (needsDays) {
      const days = Number(str(query.days) ?? '30');
      if (!Number.isInteger(days) || days < 1 || days > 90) return { error: 'days must be a whole number from 1 to 90.' };
      out.days = days;
    }

    const tzRaw = str(query.tz) ?? '0';
    const tz = Number(tzRaw);
    if (!/^-?\d{1,3}$/.test(tzRaw) || tz < -840 || tz > 840) return { error: 'tz must be minutes from UTC, -840 to 840.' };
    out.tz = tz;

    const raw = str(multipleRooms ? query.rooms : query.room);
    const rooms = raw ? raw.split(',').map((r) => r.trim()) : [];
    if (!rooms.length) return { error: multipleRooms ? 'rooms is required.' : 'room is required.' };
    if (!multipleRooms && rooms.length > 1) return { error: 'room takes exactly one room id.' };
    if (rooms.length > 4) return { error: 'Compare at most 4 rooms at once.' };
    if (new Set(rooms).size !== rooms.length) return { error: 'Each room may only be listed once.' };
    for (const r of rooms) {
      if (!ROOM_ID.test(r) || !history.hasRoom(r)) return { error: `Unknown room: ${r.slice(0, 48)}.` };
    }
    if (multipleRooms) out.rooms = rooms;
    else out.room = rooms[0];
    return out;
  }

  app.get('/api/rooms', (req, res) => res.json({ simulated: history.isSimulated(), rooms: history.rooms() }));

  app.patch('/api/rooms/:id', (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 40) : '';
    if (!name) return badRequest(res, 'A room name is required.');
    if (!ROOM_ID.test(req.params.id)) return res.status(404).json({ error: 'No room with that id.' });
    try {
      const room = history.renameRoom(req.params.id, name);
      if (!room) return res.status(404).json({ error: 'No room with that id.' });
      // Monitors in this room take the new name too.
      for (const m of monitors.values()) if (m.roomId === room.id) m.name = room.name;
      broadcast();
      res.json(room);
    } catch (err) {
      res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not rename the room.' });
    }
  });

  app.get('/api/history', (req, res) => {
    const p = historyParams(req.query, { multipleRooms: true });
    if (p.error) return badRequest(res, p.error);
    res.json({ simulated: history.isSimulated(), ...history.series(p) });
  });

  app.get('/api/history/daily-pattern', (req, res) => {
    const p = historyParams(req.query, { needsRange: false, needsDays: true });
    if (p.error) return badRequest(res, p.error);
    res.json({ simulated: history.isSimulated(), ...history.dailyPattern(p) });
  });

  app.get('/api/history/summary', (req, res) => {
    const p = historyParams(req.query);
    if (p.error) return badRequest(res, p.error);
    res.json({ simulated: history.isSimulated(), ...history.summary(p) });
  });

  // Serve the built web app too, so one command runs everything (`npm run build` in the app first).
  const webApp = path.join(__dirname, '..', 'dist', 'vane', 'browser');
  if (fs.existsSync(webApp)) {
    app.use(express.static(webApp));
    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api/')) return next();
      res.sendFile(path.join(webApp, 'index.html'));
    });
  }

  return app;
}

function start() {
  const app = createApp(openHistory(DB_FILE));
  // Drop history past the retention window now and once a day.
  history.prune();
  setInterval(() => history.prune(), 24 * 60 * 60 * 1000).unref();
  // Re-send every few seconds so monitors that go quiet show as offline, and connections stay open.
  setInterval(broadcast, 5000);
  if (MOCK) setUpMockPorts();

  app.listen(PORT, async () => {
    console.log(`Vane bridge on http://localhost:${PORT}${MOCK ? ' (mock monitors)' : ''}`);
    // Monitors listed in device-config.json connect on start-up.
    for (const entry of config.monitors ?? []) {
      try {
        await connectMonitor(entry);
        console.log(`Connected ${entry.name} on ${entry.portPath}`);
      } catch (err) {
        console.error(`Could not connect ${entry.name} on ${entry.portPath}: ${err.message}`);
      }
    }
  });
}

// Only start when run directly (`node server.js`), not when imported by tests.
if (require.main === module) start();

module.exports = { parseLine, createApp };
