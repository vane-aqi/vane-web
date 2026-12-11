# Vane

An indoor air-quality site and dashboard by GB Labs. Built with Angular 22, GSAP and Lenis.

No monitor is connected yet, so the app runs on sample readings. See [Connecting the real device](#connecting-the-real-device).

## Run it

```bash
npm install
npm start        # http://localhost:4200
npm test         # unit tests (Vitest)
npm test --prefix bridge   # bridge tests
npm run build    # production build in dist/
npm run seed --prefix bridge   # fill the bridge's history database with 30 days of simulated readings
```

The opening animation plays once per browser tab. Open a new tab (or clear session storage) to see it again. It's skipped for anyone with "reduce motion" turned on.

The moon/sun button in the header switches between light and dark themes. The first visit follows the system setting; after that the choice is remembered.

## Brand

The Vane mark is a V whose right arm is a wind-vane arrow, with a pivot dot.

| File | Use |
| --- | --- |
| `brand/logo-mark.svg` | The mark on its own (uses `currentColor`, so it takes the surrounding text color) |
| `public/favicon.svg` | Browser tab icon: the mark on a glass tile |
| `public/apple-touch-icon.png` | iPhone / iPad home screen icon (180 px) |
| `brand/github-avatar.png` | GitHub organization picture (1024 px), made from `brand/github-avatar.svg` |

## Pages

| URL | What it is |
| --- | --- |
| `/` | Landing page: hero with a live readout, what each sensor measures, scroll-revealed advice |
| `/dashboard?room=…` | Room switcher, then every reading for that room plus what to do, most urgent first |
| `/history?room=…&metric=…&range=…` | How the air has been: a plain-words headline, a line chart per room over 24h / 7d / 30d, an "average day" heatmap, and a room comparison. `room` takes up to 4 comma-separated room ids |
| `/readings/:id?room=…` | One reading in depth, sized to fit one screen: gauge, advice, and for gases each gas |
| `/monitors` | Every monitor (one per room) and the flow for adding another |
| `/shop` | Buy a monitor. Currently out of stock, with a "notify me" email form |
| `/about`, `/contact` | About and a contact form with validation |

## Project layout

```
src/
  styles.css                 Design tokens (colors, fonts) and shared classes
  app/
    app.ts                   Shell: intro, header, <router-outlet>, footer
    app.routes.ts            URL → page mapping
    app.config.ts            App-wide providers (router, which SensorSource to use)
    core/                    Data and logic, no UI
      models.ts              Types shared everywhere
      metric-definitions.ts  Copy and scales for each reading (numbers from thresholds.json)
      thresholds.json        Every scale's zone boundaries; shared with the bridge
      history-source.ts      The interface for reading history (mirrors sensor-source.ts)
      bridge-history-source.ts  History from the bridge's SQLite database
      sample-history-source.ts  History generated in the browser, for the live site
      history-generator.ts   The simulated household patterns, shared with bridge/seed.js
      history-math.ts        Bucketing, rolling averages and zone shares (same rules as the SQL)
      history-metrics.ts     Which readings History offers, and how to show their values
      history-copy.ts        The plain-language headline and "better / worse" wording
      evaluate.ts            Pure helpers: which zone, marker position, overall verdict
      sensor-source.ts       The interface the device must implement
      sample-sensor-source.ts  Fake device used for now
      readings-store.ts      Turns raw numbers into what the screens show
      preferences.ts         °F / °C setting
      theme.ts               Light / dark theme and the circular switch animation
    motion/                  Everything animated
      gsap.ts                Registers GSAP plugins; import gsap from here
      smooth-scroll.ts       Lenis, wired into GSAP's ticker and ScrollTrigger
      intro.ts               The opening sequence
      intro-state.ts         Whether the intro plays, and when it's done
      reveal.ts              The shared entrance animation every page uses (appReveal)
      count-up.ts            Numbers that count up (adapted from React Bits CountUp)
      scroll-words.ts        Words that brighten on scroll (adapted from React Bits ScrollReveal)
    layout/                  Header and footer
    shared/                  Reusable UI: icon, range bar, arc gauge, animated vane, media-query signal,
                             and History's charts: history-chart, pattern-heatmap, room-comparison (plain SVG)
      hero-scene/            The landing hero's three.js scene (glass panels, device, bubbles).
                             three.js loads lazily, only on wide screens with WebGL; otherwise
                             the line-drawn vane shows instead
    pages/                   One folder or file per route
```

React Bits only ships React components, so the effects used here are rewritten as Angular components and directives on top of GSAP, which is what React Bits uses underneath.

## Motion, in one place

Every page uses the same entrance vocabulary so the site feels like one thing:

- `appReveal`: content rises and fades in
- `appReveal="lines"`: headings slide up line by line out of a mask (static text only)
- `class="ruled" appReveal="rule"`: a section's top rule draws in from the left
- `appReveal="fade"`: fade only

All of them play once when the element scrolls into view, and none of them run for visitors who prefer reduced motion (`html.motion` is only set in `index.html` when motion is OK).

## Angular in five ideas

If you're new to Angular, these are the pieces this project uses, with where to find them.

1. **Components** are a class plus a template. `@Component({ selector, template, styles })` in any file under `pages/` or `shared/`. Styles in a component only affect that component.
2. **Signals** hold state. `signal()` is a value you can set, `computed()` derives from other signals, and templates update automatically when they change. See `readings-store.ts`.
3. **Inputs** pass data into a component: `segments = input.required<Segment[]>()` in `range-scale.ts`, used as `<app-range-scale [segments]="r.segments" />`.
4. **Dependency injection**: services marked `@Injectable` are created once and shared. Components get them with `inject(ReadingsStore)`.
5. **Template syntax**: `{{ value }}` prints, `[prop]="expr"` binds, `(click)="fn()"` listens, and `@if` / `@for` / `@switch` control what renders.

Two more you'll see in the motion code: `afterNextRender()` runs code once the page is actually on screen (needed before measuring or animating DOM), and `DestroyRef.onDestroy()` cleans up when a page is left. Every GSAP animation is created inside a `gsap.context()` so a single `revert()` removes it.

## Connecting the real device

Step-by-step guide for engineers (firmware format, ports, configuration, thresholds, troubleshooting): [docs/connecting-a-monitor.md](docs/connecting-a-monitor.md).

The monitor plugs in by USB and prints one JSON object per line over serial (9600 baud):

```json
{"temperature": 25.5, "humidity": 60, "pm25": 35, "pm10": 50}
```

Temperature is in °C (change `device.temperatureUnit` in `bridge/device-config.json` if the firmware sends °F). If newer firmware adds `co2`, `pressure`, `co`, `isoprene` or `ethane`, those readings show up automatically. The app only shows what a monitor actually reports.

Browsers can't read serial ports, so a small Node server in `bridge/` reads them and streams readings to the web app.

```
monitor ──USB/serial──▶ bridge (Node, :3000) ──server-sent events──▶ web app
```

**Run it**

```bash
npm install --prefix bridge   # once
npm run bridge                # terminal 1: reads real serial ports
npm start                     # terminal 2: the app; /api is proxied to the bridge
```

Then open **Monitors**, pick the monitor's port, name the room and connect. Add one monitor per room the same way. To connect monitors on start-up instead, list them in `bridge/device-config.json`:

```json
"monitors": [{ "name": "Bedroom", "portPath": "/dev/tty.usbserial-1410" }]
```

**No hardware yet?** `npm run bridge:mock` starts the bridge with two fake monitors on fake ports, so the whole connect flow can be tried. When the bridge isn't running at all, the app shows the sample rooms instead.

**One process for production:** run `npm run build`, then `npm run bridge`. The bridge also serves the built app at http://localhost:3000.

**Bridge API** (also documented at the top of `bridge/server.js`):

| | |
| --- | --- |
| `GET /api/ports` | serial ports on this computer |
| `GET /api/monitors` | every monitor and its latest reading |
| `GET /api/monitors/stream` | the same list, pushed on every change |
| `POST /api/monitors` | connect `{ "portPath": "...", "name": "Bedroom" }` |
| `DELETE /api/monitors/:id` | disconnect |
| `GET /api/rooms` | every room with history, with its earlier names |
| `PATCH /api/rooms/:id` | rename a room, keeping its history: `{ "name": "Main bedroom" }` |
| `GET /api/history?metric=co2&rooms=bedroom,kitchen&range=7d&tz=-300` | time buckets per room (5 min / 1 h / 4 h for 24h / 7d / 30d), each with avg, min, max and a rolling average |
| `GET /api/history/daily-pattern?metric=co2&room=bedroom&days=30&tz=-300` | average by weekday × hour of day |
| `GET /api/history/summary?metric=co2&room=bedroom&range=7d&tz=-300` | average, share of time in each zone, worst and peak hour, and the previous period |

`tz` is the browser's offset from UTC in minutes (east positive), so hours and buckets follow the user's clock. Every parameter is checked against an allowlist and anything else gets a 400.

In the app, `core/bridge-sensor-source.ts` talks to the bridge and `core/sample-sensor-source.ts` makes up data; `app.config.ts` picks which one to use. Thresholds and copy for every reading (including PM2.5 and PM10, based on the US EPA's 2024 air quality scale) live in `core/metric-definitions.ts`.

## History

History is kept by the bridge in SQLite (Node's built-in `node:sqlite`, so no extra dependency; the bridge needs Node 22.18 or newer). The database file is `bridge/data/vane.db`, created on first start and ignored by git. Set `VANE_DB` to put it somewhere else.

- **One history per room, not per name or device.** Renaming a room (Monitors → Rename) keeps its history and remembers the old name; a replacement monitor connected under the same room name continues it; a monitor moved to another room starts that room's history instead of mixing the two.
- **Writes:** one row per metric each time a reading arrives, at most once a minute per monitor per metric, in one transaction.
- **Retention:** anything older than 90 days is deleted on start-up and once a day.
- **Zones** come from `src/app/core/thresholds.json`, the same file the app's scales use, so the "% of time healthy" the bridge computes always matches what the dashboard shows.

```
rooms       (id, name, created_at)
room_names  (room_id, name, renamed_at)        earlier names
readings    (id, monitor_id, room_id, metric, value, recorded_at)   long format: a new sensor needs no migration
            index (room_id, metric, recorded_at)
meta        (key, value)                       'seeded_at' marks simulated history
```

**No hardware yet, so all history is simulated.** `npm run seed --prefix bridge` stores 30 days of readings every 5 minutes for the four sample rooms, with believable patterns: bedroom CO₂ building overnight with the door shut, kitchen particles and carbon monoxide spiking at breakfast and dinner, a weekday office, a weekly vacuum, showers and cooking in the humidity, and shared weather. It's reproducible, and running it again replaces the sample rooms' history. On the live site there is no bridge, so `sample-history-source.ts` generates the same history in the browser from the same generator. Either way the History page labels it as simulated, the way the dashboard labels sample data.

Known limit: the user's UTC offset is applied to the whole window, so around a daylight-saving change the "average day" can be an hour off for the days on the other side of it.

## Placeholders to fill in

- Room names and sample values in `core/sample-sensor-source.ts` (and the matching simulated history in `core/history-generator.ts`)
- The contact form doesn't send anywhere yet (see the `TODO` in `contact.ts`)
- `[SHIPPING DETAILS]` on the Shop page (`pages/shop.ts`), and its restock email form doesn't send anywhere yet

## Credits

- **Jessie Yang:** product, UX and front-end design and development, the bridge, the History feature
- **Ryan:** electrical engineering and biomedical engineering specs
  - EE: the monitor's sensors and its serial data format (baud rate, one JSON reading per line, the sensor fields, offline timing). See `docs/connecting-a-monitor.md` and `bridge/device-config.json`.
  - BME: the health zones, thresholds and advice for each reading. See `core/thresholds.json` and `core/metric-definitions.ts`.
