# Accessibility

AIM aims at WCAG 2.1 level AA. Every push checks each page of the web UI with axe-core and walks
it with the keyboard, in light and dark and at desktop and phone sizes. The component tests measure
the contrast of every colour pair the UI uses. A visual pass, a review of screenshots of every page
in every look against a fixed checklist, covers what the automated checks cannot see. This page says
what is checked and how to run it, what the visual pass found and what was done about it, what is
left as a known exception and why, and the measured contrast ratios.

Dark mode follows the OS unless the theme toggle under the top bar says otherwise: System, Light or
Dark, remembered per browser. With System, the default and what the suite runs with, the page
follows `prefers-color-scheme`, which is how the checks below get their light and dark.

## What the suite checks

### On every push

The accessibility specs are ordinary end-to-end specs in `apps/web/cypress/e2e/a11y/`, one per page
group. They run against the built image in the same lane as the other end-to-end specs, so
`corepack pnpm preflight:image` and Jenkins' E2E stage run them too.

| Spec | Page and states |
| --- | --- |
| `auth.cy.ts` | `/setup` empty and with "Passwords do not match"; `/login` empty, after a wrong password, and locked out ("Too many attempts") |
| `dashboard.cy.ts` | no card and no exporter (the paused banner); a card importing; its Cancel prompt open; a card safe to remove with a recent job, and its Import menu open; a drop folder imported (Import ▾ and Ignore, no Unmount) |
| `upload.cy.ts` | the Dashboard's upload panel opened by keyboard, nothing picked; the `basic` card's files checked, and the exporters menu opened by keyboard; an upload held, the row receiving and the panel queued, with the panel's Cancel and the status line under the top bar |
| `jobs.cy.ts` | `/jobs` empty; with a partial job and the retry that succeeded |
| `job-detail.cy.ts` | a finished job (header, tiles, thumbnails, Settings used, files, log) and its destination folder; the Files tab with Skipped pressed and a row's details open; the tree view; a running job's log with "Live only" lines; a partial job and its Retry failed |
| `notifications.cy.ts` | `/notifications` empty; with an unread entry, and with it read (greyed) |
| `cards.cy.ts` | no card yet; a card with its history and its rules form open |
| `settings.cy.ts` | every section (Import behaviour, Sources, Pipeline, Notifications, Account) with an exporter and a webhook, the layout editor's preview and the root browser open; a field error; a notifier's Test result |
| `not-found.cy.ts` | an address no page answers; a job id that is no job |
| `commands.cy.ts` | the commands themselves: each fails a page given a known fault, so none can pass by doing nothing |

In each state:

- **axe-core 4.14** (through `cypress-axe` 1.7) runs the rules tagged `wcag2a`, `wcag2aa`, `wcag21a`
  and `wcag21aa`, in four looks: 1280×800 and 375×812, each with `prefers-color-scheme` emulated
  light and dark. axe's best-practice rules stay out. Any violation fails the test with one message
  that names each rule, its impact, its help page and every element it found, with the measured
  ratio and both colours for a contrast failure.
- **The keyboard walk** (`tabThrough`), at 375×812 in dark and at 1280×800 in light, presses Tab
  from the top of the page. Every stop must be on screen (a control only partly scrolled into view is judged by its visible part; wholly off screen, covered or hidden fails, R932), have an accessible name and show a focus
  indicator it does not have unfocused; every enabled control on the page must be reached; the
  the specs check that the first stop is "Skip to content" and the other stops by name, and press Enter and Space on
  the controls that open something (the Cancel prompt, the Import menu, `<details>`, Retry failed,
  the Files filters) and check where the focus goes.
- **The page's title and its one h1**, in each page group.
- On Settings, axe's `target-size` rule (WCAG 2.2's 2.5.8) at both sizes, which covers the layout
  editor's token chips and the root browser's folders.

There are no global exclusions. A rule can be left out at one call only, with
`cy.checkA11y(undefined, { disabledRules: ['rule-id'] })` and its reason in a comment beside it.
No spec does this today.

### In the component tests

- `apps/web/src/components/ui/contrast.cy.tsx` measures every colour pair in the table at the end of
  this page, in light and in dark, from the colours the browser computes: text must reach 4.5:1,
  and the parts that mark a control, its state or its focus 3:1. A sample is the component itself
  (badges, buttons, links, fields, chips, the table header, the thumbnail tile, the file tree, the
  pagination, the top bar). Where the browser cannot show the pair at rest (a hovered button, the
  focus ring, the progress bar's fill on its track) the sample paints the classes its component
  writes, and a test beside it checks that `Button.tsx`, `ThumbStrip.tsx`, `TokenPalette.tsx` and
  `ProgressBar.tsx` write exactly those classes, so a changed token fails the spec. The drag
  handle's sample is a copy too; `PipelineList.cy.tsx` measures the handle itself.
- The fixes below each have a test beside the component: the drag handle's contrast
  (`PipelineList.cy.tsx`), the token chips' and the root browser's target sizes
  (`LayoutEditor.cy.tsx`), the failed exporter's mark (`JobTable.cy.tsx`), the Files table at 320 px
  and the rows' "See details…" names (`FilesTab.cy.tsx`), the underlined "Try again"
  (`SchemaForm.cy.tsx`).

## Running it

The accessibility specs need a stack, like every end-to-end spec. The whole lane:

```sh
corepack pnpm preflight:image
```

One spec, against a stack started by hand as [testing.md](testing.md#running-them) shows:

```sh
corepack pnpm cypress:e2e --spec cypress/e2e/a11y/settings.cy.ts
corepack pnpm cypress:component --spec src/components/ui/contrast.cy.tsx
```

The commands live in `apps/web/cypress/support/a11y.ts`: `cy.checkA11y()`, `cy.emulateColorScheme()`,
`cy.emulateReducedMotion()`, `cy.tabThrough({ atLeast })` and `cy.pressKey('Enter' | 'Space')`.
They emulate media features and keys through Chromium's DevTools protocol, so they run in Electron
and Chrome only. `cy.restoreMotion()` gives the browser its own `prefers-reduced-motion` back; the visual pass calls it after it
reads what moves, and an `afterEach` clears every emulation at the end of a test. An outline whose colour is transparent counts as
no outline in the keyboard walk. The specs use the helpers in `support/looks.ts`: `checkEveryLook()` (axe in the four
looks) and `tabThroughBothSizes({ atLeast })` (the walk at both sizes, yielding the desktop stops).

### The visual pass

`corepack pnpm showcase` runs the visual pass on every full run (not with `--spec`, `--no-visual-pass`, `--keep` or `--reuse`) and keeps its pictures and measurements in
`results/showcase/<run>/visual-pass/`, with a contact sheet in that run's `index.html`
([the local showcase](testing.md#the-local-showcase)); it is by hand and never in a gate. To run it alone:
with `CYPRESS_A11Y_SHOTS=1` the same specs take the visual pass as well. Every `checkEveryLook()`
also runs axe at 320×640 and at 640×400 (1280×800 at 200 % zoom), screenshots the page in all eight
looks, and records what the page measures beside it; every `tabThroughBothSizes()` screenshots each
kind of control focused, in light and dark. Run it in Chrome:

```sh
CYPRESS_A11Y_SHOTS=1 corepack pnpm cypress:e2e --browser chrome --spec "cypress/e2e/a11y/*.cy.ts"
```

In PowerShell, set `$env:CYPRESS_A11Y_SHOTS = '1'` first. The output goes to
`apps/web/cypress/screenshots/` (gitignored, and emptied at the start of every Cypress run, a component
run's too, so copy it elsewhere to keep it):

- `<spec>.cy.ts/<state>-<n>-<viewport>-<scheme>.png`, full page, where `<viewport>` is `desktop`,
  `phone`, `narrow` (320 px) or `zoom` (640×400);
- `<spec>.cy.ts/<state>-focus-<scheme>-<nn>-<tag>.png`, one crop per kind of control, focused;
- `a11y-visual.jsonl`, one line per state and look: what reaches past the window's right edge
  outside a scrolling box, axe's `target-size` results, the contrast axe could not decide (short
  text, overlaps), the title and h1s, what moves with and without `prefers-reduced-motion: reduce`
  and the stylesheet rules that move anything, and how each focused control draws its ring.

Electron's screenshots time out now and then after the colour scheme changes, which is why the pass
runs in Chrome. Chrome shows classic scrollbars, so a page that scrolls down is 305 px wide at the
320 px look: stricter than 320.

## Adding a page or a state

1. Add an `it` to the page group's spec in `apps/web/cypress/e2e/a11y/`, or a new spec there for a
   new page group, starting from `cy.resetAim()` and `cy.setupAndLogin()` in `beforeEach`.
2. Bring the page to its state through the test hooks and the UI, and assert what shows it (a
   heading, a badge, a row) before checking anything.
3. Call `checkEveryLook()`. For a new page, also `cy.title().should('equal', '<Page> · AIM')` and
   `cy.get('h1').should('have.length', 1)`.
4. Call `tabThroughBothSizes({ atLeast: n })` and assert on the stops it yields: the controls the
   page must offer, by name. Press Enter or Space (`cy.pressKey`) on anything that opens or moves
   the focus, and check where the focus lands.
5. A new colour pair (a new token, or one on a new background) gets a sample in
   `contrast.cy.tsx` and a row in the table below.
6. Run the spec, then the visual pass over it, and look at its screenshots.

A new page in the app needs its own `export const metadata = { title: '<Page>' }` (the root layout
adds " · AIM") and one h1, which may be `sr-only` where the page's look has no heading.

A state that passes too quickly to check needs holding first. An upload of a few small files is
received within a frame, so `upload.cy.ts` calls `cy.holdUpload()`, which holds the uploader before
it sends a byte: its row stays `receiving` and the panel `queued` until `cy.releaseUpload()`. The
checks must finish within 60 seconds of the job starting to receive, after which the quiet upload's
row turns amber, "Waiting for the browser". That waiting row, with "Go on without the rest", and the
panel's other states (hashing, receiving, reconnecting, the resume prompt after a reload) are
covered by the component tests, `DeviceCard.cy.tsx` and `UploadPanel.cy.tsx`, without axe.

## The visual pass of 2026-11-04

### Method

The a11y specs ran with the visual pass on, in Chrome, against the built image: 26 checks in
23 states, each in eight looks (1280×800, 375×812, 320×640 and 640×400, light and dark), and every
kind of control focused in both schemes, 344 screenshots in all. They were reviewed as contact
sheets, one per state and size, beside the measurements the pass records. The contrast of every
colour pair the UI uses was measured in the component test above, not only what axe reports: axe
leaves out a pseudo-element's colours, a placeholder, a disabled control, a border, a glyph used as
a graphic and text too short to judge. The checklist:

1. Text contrast, 4.5:1 (1.4.3), hovered states included.
2. Contrast of what marks a control, its state or its focus, 3:1 (1.4.11).
3. A visible focus indicator on every control, in both schemes (2.4.7).
4. Status never shown by colour alone (1.4.1).
5. Targets at least 24 × 24 CSS px, or spaced as if they were (2.5.8), at the phone size.
6. No sideways scroll at 320 px outside a table's own scrolling box, the top bar's nav scrolling in its own row; nothing lost
   at 200 % zoom (1.4.10, 1.4.4).
7. `prefers-reduced-motion` honoured by the progress bar and any transition (2.3.3).
8. Monospace text legible, at every size.
9. Links told from the text around them by more than colour (1.4.1).
10. A title per page that names it, one h1, and labels that tell like controls apart (2.4.2, 1.3.1,
    2.4.6).

### By page group

A number is a finding in the table below; "—" means the item was checked there and nothing was found. The table has no Upload, Notifications or Sources column yet: they are added at the next review of the pictures in a showcase run's `visual-pass/`, which is a person's work.

| Item | Sign-in | Dashboard | Jobs | Job page | Cards | Settings | Not found |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 Text contrast | 6 | 6 | 2, 4, 6 | 2, 3 | 2, 6 | 2, 3, 6 | — |
| 2 Non-text contrast | 1 | — | 1 | 1 | 1 | 1, 5 | — |
| 3 Focus indicators | — | — | — | — | — | — | — |
| 4 Colour alone | — | — | 7 | 7 | — | — | — |
| 5 Target size | — | — | — | — | — | 10, 11 | — |
| 6 Reflow and zoom | — | — | — | — | — | — | — |
| 7 Reduced motion | — | — | — | — | — | — | — |
| 8 Monospace legibility | — | — | — | 12 | — | — | — |
| 9 Links in text | — | — | — | — | — | 13 | — |
| 10 Titles, headings, labels | 8 | 8, 9 | 8 | 8, 14 | 8 | 8 | 8, 9 |

What was checked and found fine:

- **Focus**: links, text fields, selects, checkboxes and `<summary>` keep the
  browser's own two-tone ring (dark in light, light in dark); buttons, thumbnail tiles, token
  chips and the scrolling regions (the job log, the Settings used table, the settings page's read-only values and folder preview) draw a 2 px blue-600 ring, 5.25:1 against the page in light and 3.79:1 in dark. Every kind of
  control matched `:focus-visible` when focused from the keyboard, and showed its ring in both
  schemes. The skip link shows, bordered, in the top left corner.
- **Colour alone**: status badges carry their word ("partial", "failed"); the pressed Files filter
  and the List/Tree switch are bold as well as dark; the current section in the top bar is bold; the
  log's streamed lines say "Live only"; errors are sentences.
- **Reflow**: at 320 px nothing reaches past the window outside a table's scrolling box, and the top
  bar's nav scrolls in its own row (the bell and Log out stay beside it); at 640×400 every page shows whole. The jobs, recent jobs, files and Settings used
  tables scroll sideways in their own boxes.
- **Motion**: the only motion is the progress bar's fill (`transition-property: width`, 300 ms),
  and its `motion-reduce` rule sets `transition-property: none` under
  `prefers-reduced-motion: reduce`; no element on any page has a transition or an animation (the
  stylesheet's plain `transition` utility is on none). The skip link and the thumbnail tiles jump;
  nothing scrolls smoothly.
- **Monospace**: paths, sizes and log lines are 12 or 14 px and read clearly in both schemes.
- **Links**: links are underlined; the top bar's are not, in a nav of their own.
- **Icon buttons**: the bell and Log out are icon-only to the eye but named in text (visually hidden
  text, with a `title`), so "Log out" is found by name and read by a screen reader; its title and
  description also name the user (the username text hides below `sm`); the glyph is
  `aria-hidden`. The bell is a link (navigation), named "Notifications" or "Notifications, 3
  unread"; its red count is `aria-hidden`, so the number is said once. Both are at least 24 × 24 px.
- **Tab icon**: the red dot on the tab's icon is not text and sits outside the page, so no ratio
  applies to it. What it signals is also in the bell as a number, so the dot is never the only
  signal.
- **The Files tab while a page loads** (`v1.18.4`): the table and the pager stay mounted under the "Loading…" line, so the focus stays on **Next** or **Prev** (it fell to the page when they were removed), the line sits in an always-mounted polite live region (`data-files-loading`; a region inserted with its text is not reliably announced), the rows drawn carry `aria-busy` while the answer is out, and the pager does nothing until it comes. A folder's count in the tree reads `B/ 2 of 4` with a text space so it is not read as one word. Run in Cypress here (job/FilesTab 45/45, job/HideSkipped 114/114); no screen reader was run.
- **An ejected card's row** (`v1.18.4`): after the Unmount you pressed is answered with the card's ejection, its buttons go and the row (`tabIndex=-1`) takes the focus if it was lost, and an always-mounted `<output>` (the native status role: a polite live region; Sonar S6819 refuses `role="status"` on another element) reads "<name> was ejected: safe to remove"; an eject you did not ask for moves nothing. It has an axe check in light and dark. A removed focused button leaving the focus on `body` is the browser's behaviour that the code assumes, and whether a programmatic focus ring shows after a mouse press is not established.
- **Toasts**: a toast never takes the focus. The stack's container is mounted from the start and is
  an `<output>` (the native `status` role, a polite live region with `aria-atomic="false"`, so only
  what is added is read): the `info` and `warn` toasts and the "N more" line go in it. `error`
  toasts sit in a separate group above it, each `role="alert"`, announced at once. The Tab order is
  that order: the error group, then the rest, newest first within each group, "N more" last. The
  level is written in the badge, never colour alone. An `info` toast hides after 8 s from its
  arrival, and not while hovered or focused (WCAG 2.2.1); `warn` and `error` stay until closed. The
  stack is fixed at the bottom right and fits a 320 px screen. At most three toasts show, and on a
  short viewport (480 px high or less, the 640 × 400 reflow look and a phone held sideways among
  them) one: the rest are in "N more". A focused control there could not be scrolled clear of a
  stack of three (a nested scroll container ignores the root's scroll padding), so a persistent
  `error` toast competes with nothing else for the space; the room the page keeps under its last
  control (WCAG 2.4.11) is sized to the toasts shown. The same rule has a second half at the top since `1.19.25` (D160): the top bar's nav row is sticky (`sticky top-0`), so a focused control or a link's target must not be left under it. The page keeps `scroll-padding-top` equal to the bar's measured height plus 8 px (`--top-bar-reserve`, measured with a `ResizeObserver`, 3.5 rem before it is measured), and anything inside the bar has a negative `scroll-margin` that must stay with that padding (the bar's own controls are not scrolled into the padding). The theme row above it scrolls away and is not part of the bar. **Checked in Chromium and in the app's Electron only**; Firefox, Safari, Windows' forced colours and 200 % text zoom with the bar were not run. The suite walks no page with a toast
  showing: a toast is raised only by an entry that arrives while the page is open, and the specs
  that finish a job do so before they visit. `Toasts.cy.tsx` covers the
  timing, the roles, the focus, the 320 px fit and the short viewport; `job-detail.cy.ts`'s running-job test may have a
  `job.finished` toast on screen during `checkEveryLook` (axe in every look).

### Findings

| # | Finding | WCAG | Where | Outcome |
| --- | --- | --- | --- | --- |
| 1 | Text fields, selects and text areas drew their border zinc-300 on white (1.48:1) and zinc-700 on zinc-950 (1.91:1): an empty field barely showed | 1.4.11 | `globals.css`, every form | Fixed in 6229fc1: zinc-500 in both schemes, 4.83:1 and 4.12:1 |
| 2 | Placeholders were half the text colour: 3.40:1 in light | 1.4.3 | `globals.css`: the Filename filters, the rules form's "inherits: …", the notifier's title and body, RAW subfolder | Fixed in 6229fc1: zinc-500 (4.83:1), zinc-400 in dark (6.75:1) |
| 3 | A file tree's folder counts were zinc-500 in dark too: 4.12:1. axe calls a one-digit count too short to judge | 1.4.3 | `FileTree.tsx`: the job's tree view, the layout preview | Fixed in 6229fc1: zinc-400 in dark, 7.59:1 |
| 4 | The pages' gap `…` was zinc-500 in dark too: 4.12:1 | 1.4.3 | `Pagination.tsx`, past ten pages of jobs | Fixed in 6229fc1: zinc-400 in dark, 7.59:1 |
| 5 | The pipeline's drag handle `⠿`, a graphic that marks a control, was zinc-400 on white: 2.62:1 | 1.4.11 | `PipelineList.tsx` | Fixed in 6229fc1: zinc-500, 4.83:1 (zinc-400 in dark, 7.59:1) |
| 6 | A hovered primary button turned blue-500 in dark: white on it 3.76:1 | 1.4.3 | `Button.tsx`: Sign in, Create account, Import, Apply, Save | Fixed in 6229fc1: blue-700 in both schemes, 6.83:1 |
| 7 | An exporter chip showed a failure only by turning red, and by its tooltip | 1.4.1 | `ExporterChips.tsx`: the jobs table, the job header | Fixed in 6229fc1: a ✕ after the initials, read "failed" by screen readers |
| 8 | Every page's title was "AIM" | 2.4.2 | every page | Fixed in 6229fc1: "Jobs · AIM", "Job #12 · AIM", "Sign in · AIM" and so on |
| 9 | The dashboard and the job page for an unknown id had no h1 | 1.3.1 | `(app)/page.tsx`, `jobs/[id]/not-found.tsx` | Fixed in 6229fc1: "Dashboard" (for screen readers only) and "Job not found" |
| 10 | The layout editor's token chips were 18 px tall, their rows 4 px apart | 2.5.8 | `TokenPalette.tsx` | Fixed in 6229fc1: 24 px tall |
| 11 | The root browser's folders were 21 px tall, one under the other, and `..` 15 px wide | 2.5.8 | `RootPicker.tsx` | Fixed in 6229fc1: each at least 24 × 24 px |
| 12 | At 320 px the Files table squeezed each path to three characters a line | legibility | `FileRow.tsx` | Fixed in 6229fc1: the path keeps 10rem and the table scrolls in its box. Its box now holds the cells' screen-reader text too, which had widened the page once the table was wider than it (`Table.tsx`) |
| 13 | "Try again", a button that reads as a link in the middle of an error sentence, was told from the red text only by its blue | 1.4.1 | `SchemaForm.tsx`, when a select's choices fail to load | Fixed in 6229fc1: underlined |
| 14 | The Files tab's "See details…" summaries all read alike in a list of the page's controls | 2.4.6 | `FileRow.tsx` | Fixed in 6229fc1: "See details… of DCIM/…" for screen readers |

### What the suite's first run found

The axe and keyboard suite found ten problems when it was written, all fixed in 0b13469: four texts
at 4.12:1 in dark (the Import menu's exporter type, field help and "retry of #N", the log's streamed
lines, "not a mountpoint"); the Settings used table, which scrolls and held no control, now a named
region in the Tab order; no skip link; Next's own 404 page with no way back; the focus dropped to the
page when the Cancel prompt opened and when "Show all" revealed more thumbnails; and every
thumbnail named "photo".

## What the local showcase found (2026-11-12)

[The local showcase](testing.md#the-local-showcase) runs axe once on each state it shoots and reports what it finds in its index. Its first full run
found two problems, in states the suite above does not reach.

| # | Finding | WCAG | Where | Outcome |
| --- | --- | --- | --- | --- |
| 1 | The rules form's list of reasons the server refused the rules had `role="alert"` on the `<ul>`, which replaced its list role, so its `<li>`s sat in no list (axe `listitem`, serious) | 1.3.1 | `RulesForm.tsx`, after a refused save of a card's rules | Fixed (R983): the alert is a `div role="alert"` around a plain `<ul>`; `RulesForm.cy.tsx` runs axe on that state, light and dark. Found by the local showcase's axe report (`cards/rules-error`); the suite above did not reach the state |
| 2 | The job log's box (`max-h-[60vh] overflow-auto`) scrolls a long log and held nothing a keyboard can focus, so a keyboard user could not scroll it (axe `scrollable-region-focusable`, serious) | 2.1.1 | `LogView.tsx`, on the job page of a job with a long log (`job-page/reasons-read-error`) | Fixed: the box is a `region` named "Job log" and a Tab stop, with the 2 px blue ring; `LogView.cy.tsx` runs axe on a log long enough to scroll, light and dark, and walks the Tab order. The search for the same shape found three more boxes that hold only text and can scroll sideways, each now a named region in the Tab order with the same ring and a test in `TextScrollBoxes.cy.tsx`: the read-only JSON of a setting no control edits (`SchemaForm.tsx`), the config of an instance of an unknown type (`UnknownConfig.tsx`) and the layout preview (`TreePreview.tsx`). The settings form's grid items also got `min-w-0`, so a long read-only line scrolls in its box instead of widening the page. The other scrolling boxes hold a link or a button in every state they can show (the tables of jobs, recent jobs, a card's history and a job's files; the top bar's nav), or are not scroll containers; the Settings used table already was a named region. The shared pattern is `ui/scrollRegion.ts`: the name is a text ("Job log", "Folder preview", "Config of <instance>", so two unknown instances differ) or the id of the visible label that already says it (the read-only value); the ring is `ui/focusRing.ts`, the one the buttons, thumbnail tiles and token chips use, and `contrast.cy.tsx` holds every one of them to it |

## Known exceptions

- **Disabled controls** are drawn at half opacity: a disabled button's text is 3.40:1 in light and
  4.95:1 in dark. WCAG exempts inactive controls; they still read.
- **Checkboxes** are the browser's own, unstyled, so their look is the browser's (1.4.11 exempts
  that). Each sits in a label that toggles it as well, and axe's `target-size` passes them.
- **Target size is a WCAG 2.2 criterion.** The suite's bar is 2.1, so axe's `target-size` runs only
  on Settings (where the two findings were) and in the visual pass, not on every page.
- **The commands are Chromium-only**: the suite does not run in Firefox or Safari.
- **No test with a real screen reader** (NVDA, VoiceOver) has been done. Names, roles and states are
  checked as axe computes them.

## Contrast ratios

Measured by `contrast.cy.tsx`, from the colours the browser computes (Tailwind 4's zinc, blue,
green, amber and red, painted as the screen shows them), on the page's white or zinc-950 unless the
pair says otherwise. Text needs 4.5:1 (all of it is 12 or 14 px); what marks a control, its state or
its focus needs 3:1. The hovered buttons, the focus ring and the progress bar are
measured on their components' classes, which a test holds the components to (see
[In the component tests](#in-the-component-tests)); the drag handle's pair is a copy too, and `PipelineList.cy.tsx` measures the
handle itself; every other pair is measured on the component.

| Pair | Used by | Light | Dark | Needs |
| --- | --- | --- | --- | --- |
| Body text | the page | #18181b on #ffffff, 17.72 | #f4f4f5 on #09090b, 18.10 | 4.5 |
| Secondary text (`MUTED`) | labels, notes, the exporter chips | #52525c on #ffffff, 7.72 | #9f9fa9 on #09090b, 7.59 | 4.5 |
| Small hints (`HINT`) | field help, empty lists, "retry of #N"; the same colours: the muted badge, the Import menu's exporter type, streamed log lines, "not a mountpoint", folder counts, the pages' gap | #71717b on #ffffff, 4.83 | #9f9fa9 on #09090b, 7.59 | 4.5 |
| Errors (`ERROR`) | errors, the failed badge and chip | #c10007 on #ffffff, 6.42 | #ff6467 on #09090b, 6.89 | 4.5 |
| Warnings (`WARNING`) | warnings, the partial badge | #bb4d00 on #ffffff, 5.03 | #ffb900 on #09090b, 11.55 | 4.5 |
| Success | the ok badge | #008236 on #ffffff, 4.95 | #05df72 on #09090b, 11.18 | 4.5 |
| Links | links, link buttons, "See details…", the info badge | #1447e6 on #ffffff, 6.83 | #51a2ff on #09090b, 7.54 | 4.5 |
| Button | buttons | #18181b on #ffffff, 17.72 | #f4f4f5 on #18181b, 16.12 | 4.5 |
| Button, hovered | | #18181b on #f4f4f5, 16.12 | #f4f4f5 on #27272a, 13.55 | 4.5 |
| Primary button | | #ffffff on #155dfc, 5.25 | #ffffff on #155dfc, 5.25 | 4.5 |
| Primary button, hovered | | #ffffff on #1447e6, 6.83 | #ffffff on #1447e6, 6.83 | 4.5 |
| Danger button | Remove, Forget history | #c10007 on #ffffff, 6.42 | #ff6467 on #18181b, 6.13 | 4.5 |
| Danger button, hovered | | #c10007 on #fef2f2, 5.87 | #ff6467 on #460809, 5.60 | 4.5 |
| Table header | every table | #18181b on #fafafa, 16.97 | #f4f4f5 on #18181b, 16.12 | 4.5 |
| Thumbnail tile without a thumbnail | the job's thumbnail strip | #52525c on #f4f4f5, 7.02 | #9f9fa9 on #18181b, 6.75 | 4.5 |
| Text in a field | inputs, selects, text areas | #18181b on #ffffff, 17.72 | #f4f4f5 on #18181b, 16.12 | 4.5 |
| Placeholder | | #71717b on #ffffff, 4.83 | #9f9fa9 on #18181b, 6.75 | 4.5 |
| Top bar's current section, on its fill | the top bar; the theme toggle's pressed button | #1447e6 on #f4f4f5, 6.22 | #51a2ff on #27272a, 5.65 | 4.5 |
| Top bar's other sections | the top bar; the theme toggle's other buttons | #3f3f47 on #ffffff, 10.43 | #d4d4d8 on #09090b, 13.46 | 4.5 |
| Unread count pill | the bell's red count | #ffffff on #e7000b, 4.77 | #ffffff on #e7000b, 4.77 | 4.5 |
| Toast text | toasts: the title, the body | #18181b on #ffffff, 17.72 | #f4f4f5 on #18181b, 16.12 | 4.5 |
| Toast link | toasts: "View job", "View cards", "N more" | #1447e6 on #ffffff, 6.83 | #51a2ff on #18181b, 6.72 | 4.5 |
| Toast level badge (error) | toasts: the level word, on the toast | #c10007 on #ffffff, 6.42 | #ff6467 on #18181b, 6.13 | 4.5 |
| Field border, against the page | inputs, selects, text areas | #71717b on #ffffff, 4.83 | #71717b on #09090b, 4.12 | 3 |
| Focus ring, against the page | buttons, thumbnail tiles, token chips | #155dfc on #ffffff, 5.25 | #155dfc on #09090b, 3.79 | 3 |
| Progress bar fill, against its track | the dashboard's import bar | #155dfc on #e4e4e7, 4.13 | #2b7fff on #27272a, 3.96 | 3 |
| Drag handle | the pipeline's rows | #71717b on #ffffff, 4.83 | #9f9fa9 on #09090b, 7.59 | 3 |
| Disabled button (exempt) | | #8b8b8d on #ffffff, 3.40 | #828284 on #101013, 4.95 | — |
