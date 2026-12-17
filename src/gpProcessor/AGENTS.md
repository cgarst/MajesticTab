# AlphaTab internals (GP playback and cursor)

Read when touching playback ticks, cursors or bounds lookups.

- `api.tickPosition` is on the **MIDI timeline, which expands repeats**. `masterBar.start + beat.playbackStart` is the **notation timeline** and is wrong after any repeat. Always convert with `getPlaybackTickForBeat(beat, api)` in `src/gpProcessor/gpPlayer.js` (wraps the MidiTickLookup's `getBeatStart`).
- Setting `api.tickPosition` makes AlphaTab re-place its own cursor (calling our `customCursorHandler.placeBeatCursor`). If the tick is wrong, AlphaTab overwrites any manual cursor placement; fix the tick rather than the cursor.
- `renderer.boundsLookup.staffSystems[].findBarAtPos(x)` returns a master-bar bounds object. Its per-track bars are in `.bars` (each with `.beats`), not `.beats`. `masterBar.findBeatAtPos(x)` returns a model beat.
- `boundsLookup.getBeatAtPos(x, y)` returns null in gaps, margins and headers; fall back to the nearest system, then the vertically closest track bar, then the nearest beat by x.
- `boundsLookup.findBeat(beat)` only resolves beats for tracks currently rendered.
- The `.at-cursors` layer and `.gp-reader-cursor` show from load, as in AlphaTab, with the cursor at the start of the score.
- Public AlphaTab fields are minified (`Qw`, `vy`, `Ny`); avoid depending on them, and if unavoidable, route through a single helper such as `getMidiTickLookup()`.
- **Page mode vs continuous mode cursor placement:** In continuous mode, clicking the score seeks to the clicked beat via `output`'s click listener (`boundsLookup.getBeatAtPos`). In page mode, the score is paginated via DOM clones (`renderGPPageMode`):
  - On phones (`isPhoneReader()`), taps on the score never move the cursor ("no tap moves a bar"); seeking is done via the bar ruler.
  - On desktop/tablet, `beatMouseDown` sets `window.__lastBeatClickTime` so `handleTapNavigation` does not turn the page when selecting a note.
  - Page-turn swipes record `__swipeStartTick` and restore it upon completing a swipe, so dragging across notation never seeks audio.
- **While a recording plays, audio sync owns the cursor** (`src/audioSync/audioSyncController.js`): `customCursorHandler.externallyDriven` makes AlphaTab's `placeBeatCursor` do nothing, and one frame loop draws from the smoothed recording clock (`smoothClock.js`): `placeBeatCursorNow` once on reaching a drawn beat, `moveCursorX` every other frame. Where it is along a line comes from `cursorPath.js` (straightest course in time that keeps each due note inside the cursor, corners rounded), not from beat-to-beat interpolation. Do not add per-beat timers or CSS transitions to this path; they shake the cursor.
- **The synth cursor follows the same line paths** (`src/audioSync/synthPath.js`): AlphaTab's `transitionBeatCursor` only says which beat started, when, and how long it has left; one frame loop in `createCustomCursorHandler` draws the cursor from a smoothed clock in score time.
- **`playerPositionChanged` fires hundreds of times a second** (about 370 on a long score in Edge). Its listeners, transport `position` events included, must not rebuild UI, search the document, read layout (`clientWidth`) or write unchanged text or attributes: `updateSynthUI` there took synth playback down to 9 fps.
- **Our own scroll writes are known by position** (`noteAutoScroll` after each write): a scroll event can arrive long after the write on a busy page, and a time window took it for the reader's, cutting page turns off between staffs.
