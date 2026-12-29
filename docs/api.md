# The HTTP API

AIM's web app serves a JSON API under `/api`. The pages in the browser are its first client, and
nothing in it is private: a script that signs in the same way can read the same state, start the same
imports and change the same settings. This page is the reference for people who write that script, and
for developers who change a route.

- [`openapi.yaml`](openapi.yaml) is the machine-readable description (OpenAPI 3.1): every operation, its
  parameters, request and response bodies and error answers. Load it into Swagger UI, Redoc, Postman or
  a client generator.
- [`openapi-worker.yaml`](openapi-worker.yaml) describes the worker's loopback API, the one the web
  app calls. It is not published and is not a supported interface; it is documented for developers.
- This page has the operations as a table, the sign-in walk-through and the rules the description
  cannot show well.

The API serves AIM's own web UI, and it changes with it. It carries no version prefix and no
compatibility promise between releases; a route or a field may change in any release. `openapi.yaml` is
kept true by a test (`apps/web/src/openapi.test.ts`), so the file in the release you run is the
contract for that release. The documents' `info.version` is the sprint's `major.minor` (`1.17`), the
number the root `package.json` carries; the patch of a release is a git tag and is not in the file.

## Signing in

Every operation but five needs a session (the five are listed below the two items). There are two things to send:

1. **The session cookie.** `POST /api/auth/login` answers `Set-Cookie: aim_session=...` (HttpOnly,
   SameSite=Lax, and `Secure` over HTTPS). A session lasts 12 hours, or 30 days when the login sends
   `"remember": true`, and slides forward when a person uses it: a request slides it at most once every
   5 minutes. A client that polls or reconnects on its own should send `X-AIM-Automatic: 1` on those
   requests (the web app does); the request is still fully authenticated, but it does not slide the
   session, and `GET /api/events` never does. See [Login and sessions](operations.md#login-and-sessions)
   for what extends a session. The cookie value is never in a body.
2. **The CSRF token, on every mutation.** The login answers `{ "csrf": "...", "username": "..." }`.
   Send that value as the `X-AIM-CSRF` header on every `POST`, `PUT`, `PATCH` and `DELETE`. A `GET`
   never needs it. A missing or wrong token is 403 `CSRF token mismatch`.

The five that do not need one: four need none at all, `GET /api/health`, `GET /api/desktop/proof` (the desktop app's own check; 404 elsewhere),
`POST /api/auth/setup` (only while no account exists; [the desktop app changes who may call it](#the-desktop-apps-window)) and `POST /api/auth/login`; the fifth,
`POST /api/auth/logout`, takes a session if there is one: with a valid session it needs the CSRF header like any mutation (403 otherwise); without one it still answers 204.

A request body is JSON and must say so: `Content-Type: application/json`, at most 1 MiB. Any other
type is 415, so a page on another site cannot post a form to AIM. (The upload manifests allow
4 MiB; an upload chunk is `application/octet-stream`.)

Five failed logins within 15 minutes from one address block that address with 429 and a
`Retry-After` header. The failures of all addresses are also counted together: the fiftieth within 15
minutes blocks every address, the browser's included, until the window passes, so a script must not
retry a failing login in a loop. A successful login clears that address's count.

### With login off

With `AIM_AUTH=off`, or an empty `AIM_USERNAME`, there is no sign-in: every request is the anonymous
session. There is no cookie to send, the CSRF token is the constant `off`, and AIM instead checks where a
request came from. A mutation must carry an `Origin` header that is AIM's own address (403 `Origin not
allowed`), and when `AIM_PUBLIC_URL` is set the `Host` must be that address too (403 `Host not
allowed`). A script run on the server sends `-H 'Origin: http://localhost:8090' -H 'X-AIM-CSRF: off'`.
Keep the login on for anything reachable from beyond your own machine.

### The desktop app's window

Only a server that the desktop app started has this (it sets `AIM_DESKTOP_SECRET`, a random value made at each start; a server started any other way, the image included, has no such variable and
behaves as everything above says). The app's window sends that value in the request header `x-aim-desktop` on every request it makes to its own address, and nothing else sends it. The server compares the header with the
variable in constant time. A request that carries the right value is signed in with no user and no cookie: the pages need no `/login`, and the CSRF token is not the `off` of a login-off run but a random
value the server makes once per start and puts in the page (the window sends it as `X-AIM-CSRF`, and a mutation without it is 403). While the variable is set:

- `POST /api/auth/setup` from the window answers `201 {"username": ...}` with **no** `Set-Cookie`, creates no session and still needs the CSRF header. It creates the first browser user, which is how a browser gets a password in the app (Settings, Account). With an account already there it is 409.
- `POST /api/auth/setup` from anything else, a browser or another program on the computer, is `403 {"error":"Set a password in the AIM app: Settings, Account"}`, **before** the 409 test, so it does not say whether an account exists. The open setup page is closed for the same reason.
- `POST /api/auth/logout` from the window, with the CSRF header, sets no cookie and is a `204`: without `all=1` it does nothing, and with `all=1` it ends every browser session, whoever's (the window has no session row of its own, so every row is a browser's; `1.19.17`). `POST /api/auth/password` from the window, with the CSRF header, sets the **browser sign-in user's** password (the first user's) from `{ "new": ... }` alone: it sends and needs no `current` password (one it sends is dropped), it sets no cookie and ends no session, a new password under 8 characters is `400`, and `400 {"error":"No browser sign-in is set up yet"}` while no user exists (`1.19.17`; `1.19.1` to `1.19.16` answered `400` for every call from the window). A browser still needs `current`. Under `AIM_AUTH=off` the route answers `400` for the window too.
- `GET /api/desktop/proof?nonce=<32 to 128 hexadecimal characters>` answers `200 {"proof": "<hex>"}` with `cache-control: no-store`: the HMAC-SHA256, in hex, of `aim-desktop-proof-v1:` followed by the nonce, under the secret. The app asks it before it sends the secret anywhere, so a program that took AIM's port cannot receive it. `400` for a nonce of another shape; `404 {"error":"Not found"}` when the variable is unset. The secret itself is never in an answer.

- A request that carries the header `x-aim-door` is **never the window**, whatever else it carries, and `GET /api/desktop/proof` answers 404 for it. The header is set by the door, the forwarder that serves other devices when the app's switch for them is on ([deploy.md](deploy.md#other-devices)); it removes any copy a client sent and adds `x-forwarded-for` itself. Anyone can send the header directly to the web: all it does is take the window's rights away from that request. The setup route follows, because it asks whether the request is the window (it treats a request through the door as a browser: 403 while the secret is set).

A browser signs in as before, with the user the window created. `AIM_AUTH=off` wins over the secret: the window is then the anonymous session of the paragraph above.

## An example with curl

The examples need `curl` and `jq`. The password comes from the environment so it is not left in the
shell history or on any command line. The address is the host port of the README's compose example.

```sh
BASE=http://localhost:8090

# Sign in. jq reads the variables from its own environment and builds the JSON, so a quote or backslash
# in the password is escaped and neither jq nor curl has it on a command line (curl reads stdin). The
# cookie is kept in a jar; the CSRF token is printed.
CSRF=$(jq -n '{username: $ENV.AIM_USERNAME, password: $ENV.AIM_PASSWORD}' |
  curl -sS -c jar.txt -H 'Content-Type: application/json' -d @- "$BASE/api/auth/login" | jq -r .csrf)

# Read: the cookie is enough.
curl -sS -b jar.txt "$BASE/api/state" | jq '.devices[] | {id, state}'
curl -sS -b jar.txt "$BASE/api/jobs?status=failed&per_page=5" | jq '.items[] | {id, status, message}'

# Change something: the cookie and the CSRF header. Import the card whose id the state listed.
curl -sS -b jar.txt -H "X-AIM-CSRF: $CSRF" -X POST "$BASE/api/devices/fake-card1/import"

# Cancel a job.
curl -sS -b jar.txt -H "X-AIM-CSRF: $CSRF" -X POST "$BASE/api/jobs/42/cancel"

# Sign out.
curl -sS -b jar.txt -H "X-AIM-CSRF: $CSRF" -X POST "$BASE/api/auth/logout"
```

Follow the live state instead of polling it: `curl -N -b jar.txt "$BASE/api/events"` keeps a
`text/event-stream` open and prints one `data:` line per change (a `state` frame first, then `device`,
`job`, `log` and `notification` frames, and a `{"type":"ping"}` frame every 15 seconds that carries no state). The
stream ends when the session is revoked or expires. A client that gets nothing for about 45 seconds (three pings) should take
the stream as lost and reconnect, as the web app does: a frozen worker or a dropped network can leave the connection open and silent.

### Reading and saving the settings

`GET /api/settings` answers `{ settings, plugins, plugin_errors, revision }`. Every secret in
`settings` is masked (`••••` and its last four characters). To change something, edit the document and
`PUT` it back as the body, with the `revision` you read added at the top level:

```sh
curl -sS -b jar.txt "$BASE/api/settings" | jq '.settings + {revision: .revision} | .general.poll_interval_s = 5' |
  curl -sS -b jar.txt -H "X-AIM-CSRF: $CSRF" -H 'Content-Type: application/json' -X PUT -d @- "$BASE/api/settings"
```

- A masked secret that is sent back unchanged keeps its stored value; send a new value to replace it.
- With a `revision`, a document that moved on since is refused: 409 `{ "error": "stale", settings,
  revision }` carries the current one, and nothing is saved. Without it the save is unconditional.
- 400 `{ "error": "validation", "errors": [{ "path", "message" }] }` lists every rejected field, with
  the path inside the document (`exporters.0.config.root`).
- 200 `{ "ok": true, "reloaded": true, "revision": N }` once it is saved. `reloaded: false` means the
  worker did not pick it up now (it was restarting); it reads the saved document at its next start. The answer also carries
  `warnings`, a list of sentences, only when some enabled transform, exporter or source instance needs a program that is not installed
  (`Proxy is on but needs ffmpeg and ffprobe, which are not installed.`); the save has still happened.
- 503 means the worker was down before the write and nothing was saved.

### Copying a set-up with a settings file

Three calls save the settings and each card's own settings to a file, read such a file into a list of what would come in, and bring in the items you pick. [Copying a set-up to another AIM](operations.md#copying-a-set-up-to-another-aim) says what the file holds and what the list's marks mean. All three need a session and the CSRF header, and the read and the apply take a body of up to 8 MiB.

- `POST /api/settings/file` with `{ "secrets": false }` or `{ "secrets": true, "password": "<8 or more characters>" }` answers `{ name, file, left_out, left_out_fields }`: the file as an object (save it as `name`, `aim-settings-<date>.json`), the names of the instances left out of a file without keys because this AIM cannot describe their type, and the links and names the file left out of an instance because they can work as a password (a webhook link, an ntfy topic), as `<name> (<type>): <field>`. A file without keys leaves those out as well as the passwords and keys. Nothing is written on the server.
- `POST /api/settings/file/read` with `{ file, password? }` answers the list: `{ head, revision, items, general, cards, errors }`. Each item has a `key` (`<list>:<id>`), a `mark` (`new`, `replaces`, `same`, `not_on_system` or `cannot_come_in`), `notes`, its `values` without secrets, `tickable` and `ticked`, and for a new item from a file without keys a `keys` box for each left-out field (a secret, a link or a topic) that is one text value (`required` where the type cannot be saved without it; `masked` where it is a password or key, so the box hides what is typed). An item whose folder is not on this machine, or is a network folder (never looked up), carries the note `comes in switched off:` and its reason; an item or card that moves or deletes its files after an import carries a note saying so and starts unticked. `revision` is the stored settings revision the list was built on. `errors` holds what the checks found on no item; the apply refuses while it is not empty. Nothing is written. A locked file with no password is 400 `{ "error": "password" }`; a wrong password or a damaged file is 400 `{ "error": "locked", "message" }`; a file that is not a settings file, or was made by a newer AIM, is 400 `{ "error": "file", "message" }`.
- `POST /api/settings/file/apply` with `{ file, password?, revision, ticked: { items, general, cards }, keys }` answers `{ ok, revision, reloaded, came_in, switched_off, left_out, cards }` (and a `message` when the cards were not written). `ticked.items` are item keys, `ticked.cards` are card ids, `keys` is `{ "<item key>": { "<field path>": "<typed key>" } }`.

The order of a load, and what each step answers:

1. Read: `POST /api/settings/file/read` with the file (and the password for a locked one).
2. Choose from the list what to bring in. Items with `tickable: false` cannot come in.
3. Apply with the `revision` the list carries. The server holds nothing between the two calls, so the file is sent again, and a locked file is unlocked again.
4. A `revision` other than the stored one is 409 `{ "error": "stale", "list" }` with a new list, and nothing is saved.
5. The whole of what is ticked is checked first, the document by the import service's validation and the cards by its trial: a refusal is 400 `{ "error": "validation", "items", "cards", "errors" }` with each error on its item, and nothing is saved.
6. The document is written (one compare-and-swap on the revision, then the import service reloads it), and then the cards in one call that is all or nothing. A load that ticks nothing for the document writes none, and answers the stored `revision` with `reloaded: true`.
7. An import service that is down before the document is written is 503 and nothing is saved. One lost after it is 200 with `cards.written: false` and a `message`: the settings came in and the cards did not, and loading the same file again is harmless.

```sh
curl -sS -b jar.txt -H "X-AIM-CSRF: $CSRF" -H 'Content-Type: application/json' -X POST -d '{"secrets":false}' "$BASE/api/settings/file" | jq .file > set-up.json
jq -n --slurpfile file set-up.json '{file: $file[0]}' |
  curl -sS -b jar.txt -H "X-AIM-CSRF: $CSRF" -H 'Content-Type: application/json' -X POST -d @- "$BASE/api/settings/file/read" | jq '.items[] | {key, mark}'
```

### Importing from a browser by hand: the upload calls

`POST /api/uploads/check` takes a manifest (the card's id and name, and each picked file's number, relative
path, size, modification time and XXH128 hash) and answers which files to send, which the card already
has and which AIM ignores. `POST /api/uploads` starts the job from the same manifest and answers
`{ job_id, send }`. Each file then goes in chunks of at most 16 MiB with
`PUT /api/uploads/{job}/files/{n}`, raw bytes, `Content-Range: bytes <start>-<end>/<total>` and a
matching `Content-Length`; the answer's `offset` is where the next chunk starts, and 416 names the
offset to resume from. `GET /api/uploads/{job}` reports every file's offset to a client that lost its
place. `POST /api/uploads/{job}/finish` goes on with what has arrived. The README's Upload source
and `docs/operations.md` cover what the job then does.

## Errors

Every failure is JSON with an `error` text. The ones a client should expect:

| Status | When |
| --- | --- |
| 400 | The body or query fails its schema (`error: "validation"` and `errors`), or the worker refused the command (`errors`, or `error`). |
| 401 | No valid session. |
| 403 | A wrong or missing CSRF token; with login off, a wrong `Origin` or `Host`; a folder outside the allowed roots. |
| 404 | No such job, file, card, upload or thumbnail; a test hook while hooks are off. |
| 409 | The request conflicts with the state: a card that is importing, ignored or still being detected; a job that cannot be retried (`Retried as #N`); a job that is not running; a setup that already happened. |
| 413, 415 | A body over its cap; a body that is not `application/json` (or a chunk that is not `application/octet-stream`). |
| 429 | Too many failed logins; `Retry-After` says how long. |
| 503 | `Import service restarting`: the worker is down or did not answer in time. Retry after a moment. |
| 502 | `Import service rejected the worker token`: the web process and the worker disagree on the token in `worker.token`; restart both. |
| 500 | `Internal error`: a bug; the cause is in the container log. |

## The operations

Paths in braces are path parameters. "Needs" is what the operation asks of the request: a session
cookie, and for a mutation the CSRF header too. The parameters, bodies and answers of each are in
[`openapi.yaml`](openapi.yaml).

### Auth

Sign in, sign out, first-run setup and the password.

| Operation | Needs | What it does |
| --- | --- | --- |
| `POST /api/auth/setup` | none | Create the first account |
| `POST /api/auth/login` | none | Sign in |
| `POST /api/auth/logout` | none; with a session, CSRF too | Sign out |
| `POST /api/auth/password` | session + CSRF | Change the password |

### State

Health, the live state and the event stream.

| Operation | Needs | What it does |
| --- | --- | --- |
| `GET /api/health` | none | Liveness and schema version: 200 `ok`, 503 `migrating` (the schema is behind), and, since `1.19.22`, 503 `starting` (a first start: the database's folder is not there yet) |
| `GET /api/desktop/proof` | none | The desktop app's proof that this server holds its secret (an HMAC of a nonce; 404 outside the app) |
| `GET /api/state` | session | The live state, with the tools report (`health.tools`: each program found or not; `bundled`, `fetchable` and `unavailable` say where it came from or why it is not needed, and on Linux a missing tool carries `install`, the text a person follows to get it (`sudo apt install gphoto2`); `shipped: true` is on a missing tool that came with an installed app (the words then say to install AIM again), and `health.tools_checked` is `false` until the worker has made its first report, when an empty list means "not looked at yet", and `health.tools_error` (optional, a string of at most 200 characters on one plain line) says why while every report so far has failed and is absent otherwise (`1.19.17`); **since `1.19.18`** a tool that the Windows installer left out at the person's choice has `left_out: true` (with `found: false`; never `shipped`, `fetchable` or `unavailable`, never counted as missing) and `left_out_item`, the word of the installer's components page that adds it back (`ffmpeg` for ffmpeg and ffprobe, `Hugin` for Hugin's programs, else the tool's own name), and a `neededBy` entry of such a tool has `conditional: true` when the need holds for some instances of the type only (restic's need of rclone: an `rclone:` repository); a tool the person put in the tools folder or on `PATH` themselves is found and has neither (`builtIn`, which `v1.18.2` to `v1.18.6` set on libheif's tools, is gone: no program is needed for HEIC); on Windows the list also holds `aim-helper`, the helper built with AIM and found by its own path, which is never fetched) |
| `GET /api/events` | session | Server-sent events |

### Devices

Commands for a detected card, camera or folder.

| Operation | Needs | What it does |
| --- | --- | --- |
| `POST /api/devices/{id}/import` | session + CSRF | Import a device now |
| `POST /api/devices/{id}/unmount` | session + CSRF | Unmount a card; a Windows card reader's card is ejected |

### Jobs

Import jobs, their files, log and thumbnails.

| Operation | Needs | What it does |
| --- | --- | --- |
| `GET /api/jobs` | session | List jobs |
| `GET /api/jobs/{id}` | session | One job |
| `POST /api/jobs/{id}/cancel` | session + CSRF | Cancel a job |
| `POST /api/jobs/{id}/retry` | session + CSRF | Retry a job's unfinished files |
| `GET /api/jobs/{id}/files` | session | A job's files: a page, the folder tree (each folder with its `count` and its `skipped` count), or CSV |
| `GET /api/jobs/{id}/files/{rowid}` | session | One file of a job |
| `GET /api/jobs/{id}/log` | session | A job's log |
| `GET /api/jobs/{id}/strip` | session | The thumbnail strip (each tile says whether its file is `skipped`) |
| `GET /api/thumbs/{rowid}` | session | A file's thumbnail: its own, the importing job's for a file skipped as already imported, or else one made of a file with the same content (the same checksum) |
| `POST /api/thumbs/clear` | session + CSRF | Delete every thumbnail |

### Volumes

The cards AIM knows, their nicknames, rules and history.

| Operation | Needs | What it does |
| --- | --- | --- |
| `GET /api/volumes` | session | The cards AIM knows |
| `DELETE /api/volumes/{id}` | session + CSRF | Delete a card's record and history |
| `PATCH /api/volumes/{id}` | session + CSRF | Change a card's nickname, ignore flag, clock offset or rules |
| `DELETE /api/volumes/{id}/history` | session + CSRF | Forget a card's import history |

### Settings

The settings document, the plugin catalogue and the test calls for destinations.

| Operation | Needs | What it does |
| --- | --- | --- |
| `GET /api/settings` | session | The settings document |
| `PUT /api/settings` | session + CSRF | Save the settings document |
| `POST /api/settings/file` | session + CSRF | Build a settings file, locked with a password or without keys |
| `POST /api/settings/file/read` | session + CSRF | Read a settings file into the list of what would come in |
| `POST /api/settings/file/apply` | session + CSRF | Bring in the ticked items of a settings file |
| `GET /api/plugins` | session | The plugin catalogue |
| `POST /api/exporters/test` | session + CSRF | Test an exporter's settings |
| `POST /api/notifiers/test` | session + CSRF | Send a test notification |

### Notifications

The kept notifications behind the bell.

| Operation | Needs | What it does |
| --- | --- | --- |
| `GET /api/notifications` | session | The kept notifications |
| `POST /api/notifications/read` | session + CSRF | Mark notifications read |

### Uploads

Browser uploads (the Upload source).

| Operation | Needs | What it does |
| --- | --- | --- |
| `POST /api/uploads/check` | session + CSRF | Classify the files a browser picked |
| `POST /api/uploads` | session + CSRF | Start an upload |
| `GET /api/uploads/{job}` | session | How much of each file has arrived |
| `POST /api/uploads/{job}/finish` | session + CSRF | Go on with what has arrived |
| `PUT /api/uploads/{job}/files/{n}` | session + CSRF | Send one chunk of a file |

### Tools

Helpers for the settings forms.

| Operation | Needs | What it does |
| --- | --- | --- |
| `GET /api/fs/dirs` | session | Browse the server's folders |
| `GET /api/rclone/remotes` | session | The rclone remotes; a 503 `{ error }` with rclone's own words when rclone could not start or list |
| `POST /api/layout/preview` | session + CSRF | Preview a destination layout |

### Test hooks

Routes for the end-to-end suite; they answer 404 unless the web process has `AIM_TEST_HOOKS=1`. Never
turn that on outside a test stack: `reset` deletes everything. With hooks off the answer is 404 before
any other check. `plug` answers 409 when `AIM_TEST_CARDS` or `AIM_FAKE_DEVICES` is not set, or when the card is
already plugged in; `unplug` answers 409 when `AIM_FAKE_DEVICES` is not set. `reset` and `seed` work without
`AIM_FAKE_DEVICES` (a reset empties the fake devices folder only when it is set). `seed` writes finished jobs,
volumes and notifications at fixed times counted back from the `at` in its body and answers 200 with the ids it wrote;
the worker validates the body and answers 400 with the field paths.

| Operation | Needs | What it does |
| --- | --- | --- |
| `POST /api/test/plug` | session + CSRF | Plug a fixture card (tests only) |
| `POST /api/test/unplug` | session + CSRF | Unplug a fixture card (tests only) |
| `POST /api/test/reset` | session + CSRF | Reset to a first start (tests only) |
| `POST /api/test/seed` | session + CSRF | Write finished history (tests only) |

## For developers

- A new route file under `apps/web/src/app/api`, or a new method on an existing one, fails
  `apps/web/src/openapi.test.ts` until it is in `openapi.yaml` and in the table above; so does a
  route that is removed. The test also checks that the document is valid OpenAPI 3.1.
- The request bodies and query parameters that have a zod schema (the ones in `@aim/core`) are
  generated from it into `components.schemas`, so the schema is the one source of truth. After
  you change such a schema, run
  `OPENAPI_UPDATE=1 corepack pnpm exec vitest run --project web apps/web/src/openapi.test.ts` and
  commit the rewritten `docs/openapi.yaml`. The schemas for login, setup and the password, and the
  shapes of the answers (which are TypeScript types, not zod), are written by hand; the test checks
  that the row-shaped ones name every database column and that the enumerations equal the code's.
  One zod body is also written by hand: `TestSeedBody` (`POST /api/test/seed`), because its schema lives in
  the worker (`apps/worker/src/test-seed.ts`) and the web does not import the worker. A test in `apps/worker/src/openapi.test.ts` compares the two (all but the limits a schema cannot say), so change them together.
- The worker's routes are checked the same way by `apps/worker/src/openapi.test.ts` against
  `openapi-worker.yaml`; the shapes it shares with the web API are referenced from `openapi.yaml`.
- Keep examples free of anything that looks like a credential. Describe the token and the cookie; do
  not print them.
