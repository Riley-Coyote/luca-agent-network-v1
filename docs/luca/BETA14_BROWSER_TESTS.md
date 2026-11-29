# Beta.14 browser tests: the true count (WP-57, 2026-11-27)

The desktop browser suite (`desktop/playwright.config.ts`, project `smoke`), run headless on
the release line at `90cba11d8`, every failure run again alone, each sorted by evidence.

## Counts

| | Listed | Passed | Failed | Skipped or not run |
|---|---|---|---|---|
| Base `90cba11d8` | 2046 | 1362 | 644 (634 steady, 9 loose, 1 fixed before its rerun) | 40 |
| End, without the lists below | 1547 | 1452 | 59: 47 named here, 10 loose, 2 now on the lists | 36 |
| Final sweep, joined line `842100973` | 1504 | 1454 | 21: 17 pass alone, 2 now on the lists, 2 loose | 29 |
| Sweep after the fixes, `6895870e4` | 1524 | 1497 | 5: 3 pass alone, 2 loose with a cause | 22 |

The 634 steady ones split in two. **446 are old**: they fail the same way at beta.13. **188
are since beta.13**, and 9 of those turned out old too, so the old list holds 455. The beta.13
copy was run with the same server as this line. No test was skipped, given retries or more time.

**The final sweep (Nov 27, 7:27 to 8:01 am)** ran every test outside the lists once, on the
joined line (app code `6e2779c33`), while the Mac was busy with another job (load about 15 on 14
cores). Each file with a failure was then run again alone: 89 passed. What was left:
- Two more for the lists. `luca/f11` "native debug failpoint…" needs the real app built.
  `luca/shell-runtime` "connected 800" fails as its 1440 twin does (the connected-app card is
  gone, 8e4693bfe); the seven tests after it in the same one-after-another group never run.
- Two that still failed alone. Both were settled later the same morning (11:41 to 11:46 am):
  - `luca/quickchat-lens` "a reader stays put…" was **a fault in the app**, not in the test.
    It failed 3 of 3 again at a load of 9. Fixed that night in 7331fe57a: see "Fixed in the
    app since the final sweep" below.
  - `image-attachment-gallery` "hidden spoiler images…" is an old timing edge: it opens a
    picture in the same instant a spoiler is revealed, and the open picture never learns it
    has a neighbour. The reveal and gallery code is unchanged since beta.13. It passed in the
    sweep at 7:28 and 2 of 3 at a load of 9. It belongs on the loose list.

With those named, the rerun below kept 1495 of 2051 tests, and each either passed in the
sweep or passed alone, apart from those two. The two fixes of that night added 14 tests (7 in
`luca/quickchat-lens`, 7 in the new `luca/ink-plain-text`). The three fixes of the next
night added 15 more (11 in the new `luca/messaging-smoothness`, 4 in `luca/quickchat-lens`),
so at `6895870e4` the suite lists 2080 and the rerun keeps 1524. A sixth fix on the
afternoon of the 28th (the "new" dot, 90998d73a) added 8 in the new `luca/read-dot`: 2088
listed, 1532 kept. Those 8 and 12 files near them ran on the fix; the full sweep was not
repeated. A seventh the same afternoon (the mini chat reads, f08d0b573) added 5 more to
`luca/read-dot`: 2093 listed, 1537 kept, counted with `--list`. Its 13 and 20 files near them
ran on the fix; the full sweep was not repeated. An eighth (Home's Luca panel reads,
315bb62da) added 3 more there: 2096 listed, 1540 kept. Its 16 and 22 files near them ran on
the fix; the full sweep was not repeated.

**The sweep after the fixes (Nov 28, 4:09 to 4:40 am)** ran all 1524 once on `6895870e4`
(load up to 23): 1497 passed, 22 skipped, 5 failed. Each failing file was run again alone,
three times:
- Pass alone, 3 of 3: `luca/conversation-prose` "top blur stays at the surface edge in dark";
  `shell-top-edge` "the stuck day across older days at 1440"; `video-attachment` "right-click
  menus…". Loose, under load.
- `popout-shell` "renders Luca's opening choices, never the raw fence": 1 of 3 alone. Read
  from the failing page: the owner's choice sorted above Luca's greeting, so the choices never
  retired. The two were made in the same second; the relay's time is whole seconds and a tie
  is broken by id. An old ordering edge in the app (on the loose list since before the
  fixes, and by reading they do not touch the order); the raw fence never showed.
- `luca/f15` "safe compatibility creation…": 8 of 9 alone, and 5 of 6 on `a4b5a8608` built
  fresh the same minute. The test reads its test bridge straight after the page loads,
  without the wait its neighbours use. A race in the test; nothing a person can meet.

## The cleanup after the release (Nov 27, branch `claude/browser-tests-cleanup`)

Tests only; no app code changed. The suite now lists 1868 tests (2051, less 183 removed).

- **Removed 183 old tests** (182 test definitions; one made two) of screens the app no longer has: the thread panel, the old sidebar's
  sections (mute, star, sort), the Inbox (off by default), Doctor, workflows, project review, the
  channel intro cards, the old onboarding preview, the hidden shared-compute provider. 19 files
  went whole and left the `smoke` list. Each was checked first: none was the only test of
  something a person can still do.
- **Kept 272 old tests** (below): they are the only tests of things the app still does, reached a
  new way, or it could not be told.
- **Rewrote 50 of the 55 left with a cause**, each checked three times in a row and its whole file
  run (commits on the branch, one per cluster). What each now checks, by cluster:
  - The Claude Code and Codex page is its workspace (8e4693bfe): 17 tests measure the workspace
    where they measured the card. Dropped, with the card: Brain's "Open Brain" link from an
    unreadable session list, and the flat session rows' recorded measures.
  - Exchange rows come from the agent inbox (6aee43288): 13 tests give the mock inbox its say-so
    (`tests/helpers/inbox-rail.ts`). The rail now shows one row per pair of agents ("With Luca"),
    opening the pair's page; one test checks a row stays away when the inbox does not list it. A
    task handed to the app's own session leaves the rail (158129a01).
  - The chats column is gone (6dbb49a64): the grid folds and unfolds an agent's sessions in the
    rail; the sphere is turned on in Settings (67a93cba3); the pixel style is gone (5ce8ac4f8).
  - Measured values changed on purpose (ce7ffa30f, eaee02830, 2a5be8a75): the message box is
    glass at 70% with its 20px blur; the main card's edges must read unlit; the day label has no
    shadow.
  - Settings lists the picture button's shadow (67a93cba3); an exchange's history is read in the
    task window it opens (740409ae7, 6aee43288); the room's ask says "Deny / Allow once" with its
    answers on the right, Needs you keeps "Once" (02226ec1c).
- **The two that raced the page are sound now:**
  - `image-attachment-gallery` "hidden spoiler images…": a revealed picture fades in over 0.2 s,
    and the gallery leaves out a picture it cannot see yet. Opened in the same instant as the
    reveal, the gallery missed it (3 of 3); 50 ms later it was there (3 of 3). The test now waits
    for the picture to show, and its pictures load for real through the app's media proxy
    (port 54321; they never went to localhost:3000). 20 of 20 under load.
  - `luca/quickchat-lens` "a reader stays put…": it grew the reply before the Newest jump had
    landed, which was a real fault in the app, fixed in 7331fe57a (below). That fix owns this
    file and its tests; this branch leaves it as the release line has it.

## The old ones (455 at the count; 183 removed, 272 kept)

| What changed in the app | Tests | Commit |
|---|---|---|
| "/" opens Home, not the inbox | 33 | f858fa596 |
| The profile panel's test id is on the page twice | 19 | 1e72ef328 |
| The sidebar's sections were replaced by the rail | 16 | 3682db66a |
| The agents library is no longer mounted | 9 | fb3c581fd, b3778c8d1 |
| The members bar left the conversation header | 1 | db684d2e8 |
| Each waits for a control that is gone (identity, project, workflow and channel controls…) | 377 | at beta.13 too |

## Since beta.13 (188): where each one ended

| State | Tests | What |
|---|---|---|
| Fixed | 87 | below |
| Needs a second build | 38 | table below; no change made |
| Known in the app | 1 | heading below |
| Waiting on Riley's call | 5 | heading below |
| Removed | 1 | `luca/a2a-drawer-projection.spec.ts`: the drawer no longer opens itself for an exchange (740409ae7) |
| Old after all | 9 | `config-bridge-screenshots` ×5, `channel-sort` 03, `identity-archive-hide` members, `thread-unread` 04 and 13 |
| Left with a cause | 47 | below |

**Fixed (87), commits on `claude/wp57-old-tests`:**
- The rail shows only agents the owner chose (468075227): a helper chooses the specs' agents
  (`tests/helpers/railAgents.ts`); the rail heading is Agents. f162fae2d.
- Design changes since beta.13 (9b51cc6e2): Instrument Sans again (c0fb16ae4); ten places with
  Home (8e4693bfe) and Mnemos (77f4258c3); Settings opens on Appearance and the composer
  sphere is opt-in (67a93cba3); an agent's sessions unfold in the rail (6dbb49a64); new frames
  are Glass (fd8b9b8a6); starters Luca, Honey, Bumble (f692daedb), all three awake (740409ae7).
- What the app does on purpose (b3c9a456f): Living Ink paints settled lines slowly and boundedly
  (50c6cfaa6), never when hidden or still; the owner's own visit notes stay out of the timeline
  (740409ae7); the effort menu closes before typing; the shelf folds only under 34rem.
- Reduce Motion is set through the context, so specs in an empty chat are not starved by the
  film on a software GPU (44e26e22e). Two earlier fixes: 23809b108, 510b48e7d.

**Left with a cause (47; the final sweep added one, and seven that never run).** Since rewritten,
all but five (see the cleanup above and "Left, with a question"). As counted:
- 12 · The Claude and Codex app page is now the harness workspace (8e4693bfe), so the
  connected-app card is gone: `shell-activity`, `shell-brain`, `shell-huddle`, `shell-rail`,
  `shell-runtime`, `shell-place-rails` ×3, `shell-rail-wp34`, `shell-settings-agents`,
  `shell-walkthrough` ×2.
- 12 · Exchange and task rows in the rail need the native inbox's say-so (6aee43288), which the
  mock never gives: `shell-activity` ×4, `shell-one-state` ×5, `shell-rail-wp34` ×2,
  `shell-app-task`.
- 6 · An agent's chats column is gone (6dbb49a64): `nav-state-grid` ×5; `chat-agent-mark`
  "sphere stays on the composer" (also needs the sphere opt-in).
- 7 · Study measurements that changed on purpose in early November (traced on the joined line):
  the message box is glass at 70% of its approved fill, where the tests expect it solid
  (ce7ffa30f, eaee02830): `composer-refinement` ×4. The main card's lit top rim was removed
  (2a5be8a75): `shell-frame` "Black, dark", `shell-glass` "page under glass". The day label is
  plain glass with no cast shadow (ce7ffa30f): `shell-light` "Paper by day".
- 3 · `shell-agent-place`: Settings now also lists Appearance's colour button (67a93cba3) ×2; the
  Inbox button (6aee43288) wraps the status line.
- 2 · `exchange-strip` "counted owner return": the receipt opens the task window, so its
  history panel is out of reach (740409ae7, 6aee43288).
- 3 · `shell-first-screen-asks` d2: the room's ask became the temporary surface (02226ec1c), on
  purpose with fuller words ("Allow once") and its answers on the right; Needs you keeps "Once".
- 2 · `shell-first-screen-asks` "full-card film follows agent switches": the film is the
  subject and needs a real GPU; on this software GPU it starves the page.

**Not checked on a real GPU:** the question card over the empty-chat film (`managed-input-card`,
run with Reduce Motion) and the moving film itself. The coordinator will look in the real app.

## Needs a second build (39)

Each compares this build with an older one on another port: build that commit (`pnpm build:e2e`
in a worktree there), serve it with `python3 desktop/scripts/serve-dist.py <port> <dist>`, set the variable.

Each variable is `WP<n>_BASE_URL` unless named; ? means the base commit was not recorded.

| Port | Spec (variable, base commit) |
|---|---|
| 4300 | `luca/shell-runtime` flag off (`SHELL_BASE_URL`); `shell-glass` ×3 (WP07A, c43649156); `shell-glass-themes` ×4 (WP08D, ?); `shell-place-rails` (WP10, 2e3c04dd1); `shell-mind-space` (WP13, ?); `shell-activity` (WP14, ?); `shell-one-state` (WP18, af41a1604); `shell-motion-keys` ×10 (WP20 and `WP20_FILM_BASE_URL`, ea78fb0a3); `shell-pages` (WP33, ?); `shell-rail-wp34` (WP34) and `shell-project-rooms` (`PROJECT_ROOMS_BASE_URL`), 2cb995202; `shell-app-task` (WP35, d2d1d9d5c); `shell-brain` (WP38, f72b1cbee); `shell-agents-pages` (WP40, ea3576004) |
| 4320 | `shell-first-screen-asks` (WP16, 32b61d4e7) |
| 4330 | `shell-room-asks` (WP23, 605ccf500); `shell-settings-agents` (WP24, ac8084c61) |
| 4334 | `shell-room-flows` (WP27, cfb442813); `shell-top-edge` (WP29, 91f962074) |
| 4419 | `luca/living-ink-field` ×6: this build, plus the shell lab (`scripts/build-shell-lab.mjs`) at `/_shell-lab` |

Also outside a browser run: `luca/f11` "real Tauri recovers…" and "native debug failpoint…"
launch the built native app.

## Loose (pass alone)

Base: `image-attachment-gallery` copy image; `blackout-messaging-controls`; `f15` safe creation;
`quickchat-lens` reader (not loose after all: the mini chat fault, fixed in 7331fe57a);
`runtime-task-card` ×4 (follow-up, failed, interrupted, quiet notice);
`shell-top-edge` stuck day. End, under load: `agent-rail` Quick Chat; `chat-agent-mark` visible
sphere; `exchange-strip` jump to latest; `operator-forge` retained group; `runtime-task-card`
Run waits for a folder; `shell-settings` review's fixes; `task-motion` light; `popout-shell`
opening choices; `video-attachment` right-click menus; `continuous-motion` video glow (below).
Final sweep: `image-attachment-gallery` hidden spoiler images.
Sweep after the fixes (Nov 28): `luca/conversation-prose` top blur in dark; `popout-shell`
opening choices and `luca/f15` safe creation again, now with their causes (Counts, above).
In repeats under load, not in the sweep: `luca/messaging-smoothness` "a long conversation
opens at its end…" (one correction a frame after it draws; the view stays at the end) and
"scrolling up through history…" (rows 453 to 459 move about 248 ms after the wheel). Both
fail some runs on `a4b5a8608` too, so they are old; cause not traced. `blackout-messaging-
controls` once more (one test, once in 24 runs of its six): its first check reads the
message box before the channel has finished loading.
Side by side on Nov 28 afternoon (`add3b8a47` against f08d0b573, 4 workers, load 10 to 29,
failed of runs on the old code, then the new): `unread-pill` "03-pill-dismissed-after-scroll"
5 of 140, 13 of 140 (the pill is not there after scrolling up); `luca/shell-chats-rail` "fix
1: the rail scrolls to what opens from outside it" 3 of 140, 5 of 140 (line 1083, two values
where one is expected); `shell-place-rails` "back and forward step through each place's
picks" 3 of 48, 5 of 48; `luca/conversation-prose-mini` "dark: mini chat…" 3 of 12, 1 of 12
(30 s timeouts); "a long conversation opens at its end…" 11 of 36, 9 of 36. Each fails on
both, the same way; run alone on the new code, each passed (the builder's run).
`BETA14_RELEASE.md` ("The second look") has the read of the pill test's lean.
Later that afternoon (`c4138f2c4` against 315bb62da), alone, one worker, load 6 to 9, four
runs each: "a long conversation opens at its end…" and "scrolling up through history…" each
failed 1 of 4 on the old code and 1 of 4 on the new. And under load 11 to 33 (the builder's
runs): `agent-rail` "Luca Quick Chat reuses main conversation…" 8 of 8 on both (the second
click on the launcher waits for it to stop moving); `exchange-strip` "owner return stays in
its focused thread…" 2 of 8 on both.

## Known in the app (2)

**The glow behind a looping video, under Reduce Motion.**
- What a person sees: with Reduce Motion on, the soft light around a looping video changes a
  little each time the video starts over, instead of resting.
- Cause: the glow repaints on a seek or "ready to play" even under Reduce Motion, and a
  looping video sends both at every wrap.
- Commit: 150bebb86 (`videoGlowScheduler.ts`). Small; ships as is.
- By hand: Reduce Motion on in macOS, open a conversation with a short looping video, and
  watch its glow at the moment it loops. Test: `luca/continuous-motion`, left as it is.

**An agent's status line breaks with its dot left hanging.**
- What a person sees: on Luca's own page at 1440 wide, the status reads "Resting ·" with the dot
  at the end of the line, and "Keeping up with Codex and Claude Code" drops to a second line.
- Cause: the Inbox button (6aee43288, `AgentInboxMenu` in the page head) crowds the name column;
  the dot is only dropped at 640px or narrower, and this column is wider. The stylesheet itself
  says the line should wrap "with no dot left hanging".
- Test: `shell-agent-place` "their page: one header, one status, three sections built alike".

## Fixed in the app since the final sweep

**The mini chat stopped following a reply that grew fast (found November 27, fixed that
night in 7331fe57a; Riley: "fix both").**
- What a person saw: the mini chat is at the newest message and a reply is streaming in.
  Part way through, it stops scrolling along, the "Newest message" arrow comes back, and the
  rest of the reply arrives out of sight. Worse the busier the Mac was.
- Cause: when the mini chat scrolled itself to the end, the browser reported that scroll one
  frame later. If the reply had grown again by then, the report read as "the reader moved
  away" (`useQuickChatTranscript.ts` set `following` from the distance to the end on every
  scroll event, its own included). New in beta.14 (e52aaba46, October 31).
- The fix: following turns on whenever the view is at the end, and off only when the view
  moves toward older messages. No timers, no skipped events.
- Proof before, in the browser build at `842100973` (a throwaway spec): "Newest" and growth
  in the same moment, 216 px short with the arrow back; growth in two frames running, 56 px
  short; a line every 16 ms fell behind at line 4, every 50 ms at line 17. (Load 16.)
- Proof after, at `a4b5a8608`: the same throwaway spec reads 0 px and no arrow in every case
  (load 35). Seven new tests in `luca/quickchat-lens`, three of which fail on `cb7c0fd0b`:
  the same-moment case, two frames running, a line every 16 ms with the arrow never
  appearing, the reader getting away mid-reply by real wheel and by keys and staying put,
  part-way down not resuming, reopening at a saved place, and content removed under a
  following reader. The old test "a reader stays put while content grows, then newest
  resumes following" is unchanged and passes: the whole file 20 times over, 220 of 220, at
  a load of 7 to 12.
- Not run: WebKit, the app's own engine (the matching Playwright build, 2287, is not on this
  Mac). Left: content that shrinks and grows again inside one frame can still read as the
  reader moving up; found by reading, never seen, and there before the fix.

**Coloured phrases showed as raw code in plain-text places (found November 27, fixed that
night in a4b5a8608).** The new `luca/ink-plain-text` has 7 tests; 6 fail on `cb7c0fd0b`
(Activity, search, the quoted line, notifications, copy, reminders). `BETA14_RELEASE.md`,
"Found in the hands-on pass", has the places and what is left.

**Half-written formatting showed while a reply was written (found November 27, fixed in
14f626e25 with 8911274d5).** `luca/messaging-smoothness`: "a reply holding every kind of
formatting…", "an open code block is a code block from its first line…" and "in the mini
chat a reply never shows its markup…" fail on `a4b5a8608` (388 raw frames, outside a block,
202 raw frames) and pass now. `BETA14_RELEASE.md`, "Messaging, measured and fixed", has the
rule, its limits and what it costs.

**A sent message's row blinked out for a frame or three (found November 27, fixed in
124af8202).** "a sent message, once drawn, never disappears and keeps one row": 19 of 20
sends changed key before, 0 of 20 after.

**The mini chat stopped following when the typing box changed height (found November 28,
fixed in 6895870e4).** A hole in 7331fe57a above. Four tests in `luca/quickchat-lens`
(a draft cleared, a draft sent, a draft that opens the typing box, the typing box closing
under a reader further up); three fail 5 of 5 on `8911274d5`. The whole file 30 times over:
450 of 450. How it was caught: "a line every 16 ms…" failed 2 of 11 runs on the joined line
and 0 of 31 before it, and a trace found the typing box collapsing as the stream began.

## Waiting on Riley's call

An agent you agree to in chat, or tick in onboarding, does not appear in the rail.
- Cause: since 468075227 the rail shows only agents the owner chose; creating one does not choose it.
- What a person sees: you say yes and nothing new shows under Agents until you message it.
  If its bring-up fails, there is no row to say so.
- Tests, left exactly as they are: `luca/luca-creates-resident` "a resident the owner agreed
  to…" and "a bring-up that fails…"; `luca/polyphonic-production-onboarding-v3` "one agent
  is ticked…" and "an import that fails…". With them, "an ordinary running resident's row…"
  shares their setup, which waits for Luca in the rail.

## Left, with a question

- `shell-activity` "landing on an exchange: its message in view, named for you". The rail's pair
  row now opens the pair's page, not the room at the exchange's first message, and no other
  screen lands there in general. **Question:** move the test to Needs you's paused exchange (a
  different waiting stack), or retire it?
- `shell-first-screen-asks` "full-card film follows agent switches" (dark, light). They pass
  unchanged on the Mac's GPU (`LUCA_PLAYWRIGHT_GPU=1`, 2 of 2) and starve the page on the software
  renderer. **Question:** run these two on the GPU as part of the gate?
- Not a test, seen while rewriting: on Claude Code's page the head's button says "New task" and
  starts a task in the workspace, while the rail's + says "New conversation with Claude Code".
  **Question:** should they be the same action again? The tests check each as it is.
- `luca/shell-runtime` "flag off: the column draws exactly the base build" ran for the first time
  and reads `SHELL_BASE_URL`; it joined the second-build list.

## Old, kept (272)

Each is the only test of something the app still does, reached a new way (205), or it could not
be told without a run (67, "unsure" in the file). They fail as at beta.13 and stay on the list.
Most fail at a shared first step, so a few fixes revive many:
- `openNewMessagePage` in `tests/helpers/bridge.ts` clicks the old sidebar's DMs button; the new
  message page is still there (about 20 tests: the DM picker, mentions in a DM).
- Members and room settings are under conversation details now ("Manage participants",
  "Room settings…"): `channel-controls`, most `channels` management tests.
- Old words: "Fizz" is Luca, "Buzz" is Luca, "Attach image" is "Attach files", the author shows a
  name, not "npub1mock...".
- The clipboard tests grant permission for port 4173 only; they fail on any other port.
- `getByLabel('Runtime')` now also matches two message spans: `operator-forge`, `resident-proposals`.
- The profile panel's test id is on the page twice in a split pane.
- Create and edit agent: the Agents page's Add agent, and Settings › defaults.
- `luca/conversation-context` "a folder that moves during send…": not a fault. The message is
  not lost; it moves into the chat as "Not sent · Retry" while the box empties.

**Question:** rewrite these to the new ways in (a few shared fixes, then the rest by file), or
retire the ones whose feature is covered enough elsewhere? Unsure ones to settle by a run:
`conversation-activity-shelf` (the working mark), `overscroll-boundary`, `thread-unread` (the
focus drawer may carry it), the old onboarding pages (reached only through "Start new identity").

## Rerun

Every test outside the lists above, by name (`desktop/tests/e2e/beta14-rerun-exclude.txt`): a
second build, the real app, known in the app, waiting on Riley's call, left with a question, and
the old ones kept. A clean run is no failures; one that fails under load and passes alone belongs
on the loose list. Each name in the file matches exactly one test.

```sh
cd desktop && export pnpm_config_verify_deps_before_run=false && pnpm exec playwright test \
  --project=smoke --grep-invert "$(grep -v '^#' tests/e2e/beta14-rerun-exclude.txt | paste -sd'|' -)"
```
