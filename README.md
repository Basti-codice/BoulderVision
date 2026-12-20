# BoulderVision

Browser app that watches a climbing wall with a fixed camera. It finds the holds, and in live mode tracks one climber
and shows which hold each hand and foot is on. An optional **Kilter mode** talks to an Aurora/Kilter LED board
over Web Bluetooth: it learns which LED belongs to which hold, and can light the holds you are touching.

Everything runs locally in the browser. There is no backend.

## Run it

```bash
npm install
npm run dev        # http://localhost:5173  (camera and Bluetooth work on localhost)
```

Use **Chrome or Edge** (Web Bluetooth and Web Serial are not available in Firefox/Safari).
For a hosted copy, build with `npm run build` and serve `dist/` over **HTTPS** (e.g. GitHub Pages).
A phone works as the camera through a webcam app (Iriun Webcam, DroidCam, Camo, Windows 11 Phone Link): it then appears as a normal camera.

No hardware at hand? Open the app, choose **Camera → Demo → Start demo wall**. It runs the complete workflow with a
simulated wall, a virtual LED board and a virtual climber.

## Phone (Android, Chrome)

The app detects a phone and switches to a **phone profile** (Camera step → *Device* to override): back or front camera,
720p, the lite pose model, a fixed 20 pose frames per second (a constant load the phone can sustain without throttling),
one crop rotation per frame while searching, a black *wall mode* screen while tracking (the wall shows everything; *Show
camera* in the header brings the picture back), and the display is kept on. *Fullscreen* also locks the screen
orientation while tracking. The PC profile is the behaviour the app always had. Profile code: `src/core/device.js`.

On a phone the picture fills the screen and the controls sit in a sheet below it (beside it in landscape; *Hide controls*
folds it away). Holds are edited by touch: **tap** acts (select / add / remove, with a tolerance around holds), **one finger
drags** the view, **two fingers zoom**, a **long press then drag** selects an area, and a **magnifier** above the finger shows
what it covers. Hold detection runs in a worker, and the phone takes the detection photo in 1080p (then returns to 720p).
**Check on the wall** (Holds step, Kilter mode) lights detected holds green and LEDs without a detected hold red, band by band.

Games on a phone: a big *Start* / *Stop* button sits at the top of the controls. **Sound** (Games → Sound, can be switched
off, with volume): countdown beeps, hits, coins, tracking lost / back, a game-over or record jingle, the result spoken in
the browser language, and an alarm when the board connection drops. **Phone warnings on the wall**: the right end of the
top LED row lights amber when the battery is at 20 % or less (not charging) and blinks red when the phone throttles from
heat (detected from a lasting drop of the pose rate). The wall check shows where that LED is.

**Install and offline:** open the hosted copy in Chrome on the phone and choose *Install app* (or *Add to home screen*).
It starts fullscreen, and after the first visit it works without network: a service worker (`public/sw.js`) stores the app,
the MediaPipe runtime and the lite pose model (list written by the build into `precache.json`); the full and heavy models
are stored the first time they are used. A new version installs in the background and shows an *Update* button, never
while tracking. The browser is asked to keep the stored profiles (`navigator.storage.persist`).

## Workflow

| Step | What happens |
| --- | --- |
| **Camera** | Webcam, USB camera, a phone via a webcam app, or a video/photo file. Rotate/mirror, lock exposure. |
| **Align** | Drag four handles onto the wall corners; a live straightened preview and grid show the result. Enter the real wall size. |
| **Holds** | One click detects all holds. Three filters (sensitivity, min size, max size). Select / Add / Remove tools, undo/redo, numbering. |
| **Board** (Kilter mode) | Connect over Bluetooth, scan LEDs (see below, ~2 min), light test by clicking a hold, light test by clicking a hold. |
| **Go live** | Pose tracking, contact detection, optional LED output, session recording and export. |

Profiles (one per board) store corners, holds and the LED map in IndexedDB. For a new session with the same board
you only re-mark the corners (or use **Auto-align with LEDs**) and go live.

## Board data (no LED scan needed)

For Kilter, Tension and similar Aurora boards the geometry of every standard size is known. Import a **board pack**
(`boulder-boards.bvboards.json`, built by `tools/build-board-pack.py`) once in the Board step (card "Board data", also in the
profile menu): drop it on the card (PC) or use the file button (phone). It is kept in its own IndexedDB (`bv-catalog`), never
in the repo (board data belongs to its owners; `*.bvboards.json` is in `.gitignore`). Then **Recognise this board** blinks a
coded pattern of 24 LEDs, the camera reads it and the app finds which catalogue board (or saved profile) it is, creates the
profile (holds = one circle per LED hole, sets selectable, holds can be marked missing by tapping), aligns on the exact LED
positions and offers **Go live**. The wall rectangle is the box around all LED holes plus 20 cm left/right/top and 10 cm bottom,
so it can reach beyond the camera picture. "Choose board manually" does the same without recognition.

## How the LED scan works

The light of an LED is a ring around the whole hold, so the scan measures brightness **per detected hold** (`src/cv/ledmap.js`):

1. Sparse row/column patterns (never more than about 30 LEDs on at once; boards sag when many are lit). Each hold's region
   (outline plus a thin ring) is compared across the patterns: the brightest x-pattern and y-pattern give the position.
   A camera shift since the holds were detected is estimated and corrected. LEDs lit outside every hold become dashed markers.
2. Holds that stayed open are checked with targeted frames: the LED strip runs in a zig-zag, so the likely numbers of a
   hold follow from its neighbours; those LEDs are lit (far apart from each other) and the hold that reacts gets the number.
3. Every mapped LED is confirmed on its own (one hold on, the others off). Anything that does not confirm is left out
   instead of being guessed. The result card shows how many LEDs were confirmed.

Run the Holds step first: the scan assigns LEDs to detected holds.

## Kilter extras (Board step)

* **Light test**: click a hold, its LED lights.
* **Routes**: pick a role (start / hand / foot / finish) and click holds; the board shows the route live in Kilter-style
  colours. Several routes per board, saved with the profile, exportable as JSON. Roles are tied to the LED position,
  so routes survive re-detecting holds.
* **Light show**: rainbow, sweeps, sparkle, pulse and a *number walk* that lights holds in numbering order. Plays in the
  wall view even without a board; the board gets the 36 brightest LEDs per frame (Bluetooth is slow).
* **Export**: annotated image (PNG with numbered holds), hold list (CSV), hold map (JSON with LED map), and the complete
  board file (re-importable from the profile menu).

## Bluetooth speed (Board step)

The board protocol is slow by default: 20-byte packets with an 8 ms pause, and every frame also carries black entries for
LEDs that went off, because it is not known whether a board *replaces* its display with each frame or *merges* new LEDs
into it. These **safe settings** work on every board.

* **Test the link (once per board)**: after the LED scan, the camera checks (about a minute, wall free, camera still)
  1. whether the board replaces or merges frames (LEDs A on, then a frame with only B: is A still lit?),
  2. the largest packet (20 / 60 / 120 / 180 / 240 bytes) after which a big frame still shows correctly,
  3. the shortest pause between packets (8 / 4 / 2 / 0 ms) at which a burst of frames still ends correct.
  The result is stored per board name and used on every later connect. *Back to safe settings* forgets it.
  Logic in `src/board/linktest.js` (unit tested against simulated replacing / merging / packet-limited boards).
* Colours are reduced to the board's 3-3-2 bit depth before comparing, so frames that look the same on the wall are not
  sent again. In *replace* mode no black entries are needed, in *merge* mode only changed LEDs are sent.
* **Measure wall speed**: frames per second with game-like frames, and (with a camera) how long until an LED is seen.
* While live, the debug report gets one `endurance` line per minute (fps, pose and LED timing, battery, heat warning,
  Bluetooth errors), for long sessions on the phone.
* Dodge and Chaser add the wall's measured delay beyond 100 ms to their grace times (at most +400 ms), so a slow link
  is fair rather than punishing. The delay comes from the running game, else the link test.

**Wall test checklist (phone at the wall):** connect the board → scan the LEDs → *Test the link* → *Measure wall speed* →
play 30-45 minutes (Dodge, Coins, Chaser) → *Save debug report*.

## Games (own "Games" area)

Three games use the whole body and the hand/foot contacts: **Coins** (grab lit coin holds with your hands, combo, golden coins),
**Dodge** (rows of red blocks fall from the top, announced by a dim warning; every row has a free lane the whole body fits through,
the lane wanders from row to row but never further than a climber can follow; any body part in a block costs a life after a short
grace time and the lane narrows over time) and **Chaser** (a purple light hunts the body across the wall, takes a breather every few
seconds, a green hold freezes it). Easy / medium / hard; records per game and difficulty.

Everything is shown **on the wall**, the screen only mirrors it: targets, obstacles (every LED inside a block lights, with or without
a hold), the hunter, your **body as a dim blue stick figure** (hands and feet keep cyan / orange, a body LED inside a block turns
yellow), a countdown, a game-over sweep, and optional status strips (top row lives / time, bottom row score). The game clock stops
when the climber is not tracked (a lost pose never costs a life; the wall shows a dim row meanwhile). Only holds that have an LED are
played. A frame lights at most 72 LEDs (one Bluetooth message, safe current); the status strips have their own budget, the figure
comes before announcements. *Wall check* plays every display once without climbing. Without a connected board the games run on screen only.
The rules live in `src/game/games.js`, the body in `src/game/body.js`, the wall rendering in `src/game/wallhud.js` (all pure, unit tested).

## Debug report

*Save debug report* (bottom of the left panel) writes one JSON file with the environment, settings, measured numbers (frame
rate, detection and LED statistics, Bluetooth timing), the hold and LED map and the last 400 events and errors. A camera
image is only included if you tick the box. Nothing is sent anywhere; attach the file when asking for help.

## Live tracking

* Pose: MediaPipe Pose Landmarker (heavy / full / lite, models bundled in `public/models`). *Auto* starts with the most
  accurate model and steps down when the machine cannot keep up. Runs on the GPU when available.
* A hand or foot counts as "on a hold" when its fingertip/toe stays within the contact tolerance of the hold outline
  for about 120 ms and is not just swiping past; it is released after 160 ms away. Short occlusions keep the contact.
* Only one climber is tracked (the one nearest to the previous position / the tallest inside the wall).
* Robustness: while no climber is found the app searches the wall in overlapping tiles and tries the image upright and
  rotated by 90 degrees (horizontal bodies on steep walls confuse the model); once found, a tight crop follows the
  climber and the rotation is only changed when hands/feet are clearly better visible in another orientation.
* Uncertain candidates (low confidence from contrast, compactness, size, shape, border) are hidden by default; *Also show uncertain
  holds* shows them in amber. Precision first: it is better to add two or three holds by hand than to get duplicated or merged outlines.
* Detection works in two stages: the wall is segmented **once per photo** into hold candidates (with colour distance, edge
  contrast, size, shape); the sliders (*Sensitivity*, *Edge contrast*, size limits) only filter these candidates. That makes
  them instant and monotone (more sensitive = superset), and hold ids stay stable while you move them. Bolt holes do not split
  a hold, glued groups are re-split instead of dropped, and tails between touching holds are cut off.
* A new photo, wall size, rotation or moved corners invalidates the analysis (the app tells you); deleted holds are remembered
  only for the current analysis, so *Detect* always starts fresh. *Clear all* and *Reset to auto* are in the Holds step.
* Hold detection ignores people standing in the picture while the wall is captured (skeleton mask). The wall colour is
  estimated from cells where one colour clearly dominates (smooth surface fit), so crowded areas and vignetting do not
  hide holds; touching holds are split and their outlines are cut along the line between them so they never overlap.
* Contact tuning (Live panel): feet/hands up-shift and a perspective correction for cameras close to the wall.

## Output interface

Contact events go to WebSocket, Web Serial (Arduino) and the board. See [docs/OUTPUT-API.md](docs/OUTPUT-API.md).

## Tests

```bash
npm test                         # unit tests (protocol, geometry, hold detection, LED decoding, contact logic)
npm run build && npx vite preview --port 4173 &
npm run e2e                      # drives the demo world in headless Chromium (needs Playwright)
npm run e2e:mobile               # the same demo world as a Pixel 7 (phone profile)
```

Before using it on a real board, go through [docs/HARDWARE-CHECKLIST.md](docs/HARDWARE-CHECKLIST.md).

## Layout

```
src/core      geometry, camera sources, WebGL warp, filters, contact logic
src/cv        hold detection, LED calibration
src/board     Aurora protocol + Bluetooth/mock transports, catalogue model (catalog.js), recognition (identify.js)
src/pose      MediaPipe wrapper, landmarks -> limb points
src/outputs   WebSocket / Serial / board sinks, session recorder
src/sim       demo wall, LED board and climber
src/app       controller (state + workflows)     src/ui  Preact UI and stage canvas
```
