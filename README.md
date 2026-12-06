# google-takeout-import

One-shot import of a Google Takeout export (`.zip`) into the packages installed on this deployment: Gmail into `mail`, Google Calendar into `calendar`, Google Contacts into `contacts`, and Google Drive into `drive`. Everything runs client-side — the archives are unzipped and parsed in the browser (or the native app) and written through PocketBase's REST API; nothing is uploaded to a server for processing.

A feature package for the [tinycld](https://tinycld.org/) ecosystem. Lives as a standalone git repo alongside the [`tinycld`](https://tinycld.org/) app shell and other sibling feature packages (`contacts`, `calendar`, `drive`, `mail`, `calc`, `text`). `@tinycld/core` is the shared runtime/UI library, nested inside the `tinycld` shell repo at `tinycld/core/` and imported as `@tinycld/core`.

## What it does

Adds one screen, **Settings → Account → Import from Google** (`/a/settings/account/google-takeout-import/google-takeout`). The user selects one or more Takeout `.zip` files, the package scans them and reports what it found per service, the user turns off anything they don't want, and **Start import** streams the records into the owning packages' collections with live per-service progress. The file-select view also links to Google: *No export yet? Request one at takeout.google.com*.

User-facing behavior:

- **Multi-file selection** — Google splits a large export into numbered parts; all parts of one export are selected at once (`multiple: true`). On web the picker is a hidden `<input type="file" accept=".zip">`; on iOS/Android it is `expo-document-picker` with `type: ['application/zip']`, and each picked document is wrapped in a lazy `TakeoutFile` that reads its bytes from the URI through `expo-file-system` only when the pipeline asks.
- **Detection before commit** — while the scan runs the screen shows *Reading your files…*. The zip directories are read and only the `.vcf`, `.ics` and `.mbox` entries are decompressed to count contacts, events, and messages (the mbox is counted as it streams, so a large mailbox takes time); Drive files are counted from entry names alone. The detection screen shows a header with an entry count and size and a **Change files** button (the count is every entry in the archives, directories and `-metadata.json` files included, and the size is their summed uncompressed size, not the picked `.zip` files), then one row per service with a toggle and a count (`1,234 contacts`), and an *N services selected* line beside **Start import**. A row that cannot import says why: *Not in these files*, *Not installed on this server*, *Set up a mailbox first*, or *Checking your mailbox…*.
- **Package-presence gating** — a service is offered only if the owning package is installed, read from the runtime registry (`usePackages()`), never from a hard import. On a deployment without `drive`, the Drive row is disabled and says *Not installed on this server*.
- **Mailbox prerequisite** — mail lands in the user's default mailbox (`useDefaultMailbox`, the first `mail_mailbox_members` row where `user` is the current user). If Mail is detected but no mailbox resolves, the row is disabled with *Set up a mailbox first* and the screen says *"This export has mail, but you have no mailbox. Create or join one in Mail settings, then come back. Your files stay selected."* Start is also held while the mailbox lookup is still in flight so a mail import can never launch with a null mailbox; `runFallbackImport` re-checks this (Guard B) and throws rather than silently importing zero threads.
- **Progress, cancel, and errors** — one row per active service (`Reading archive…` → `NN%` → check mark, with imported / skipped counts and a progress bar), and the hint *Keep this tab open until the import finishes.* (*Keep the app open…* on native). Per-record failures are recorded and the run continues; an *N items failed* disclosure lists the first 20 messages and summarises the rest. A message with problems (an attachment that cannot be decoded, a multipart body with no boundary imported as raw text) adds one error per problem whatever its outcome: it counts as imported, or as skipped when a re-run finds it already there, and the errors are added in both cases. **Cancel import** stops the writes at the next record and leaves already-written records in place. The reader does not check the cancel flag, so it still reads and parses every remaining entry (both mbox passes included); the button shows *Canceling…* until that finishes, then the screen returns to the detection view so the same selection can be started again. Whole-run failures (unreadable zip, over the size limit, mail with no mailbox) show **Import failed** with **Try again**.
- **Leaving the screen** — the import keeps running when the user navigates away. `beginImport` stores this screen's href (`progressHref`) in the core store; core's `ImportIndicator` then shows a spinner in the rail that links back here, and core's `ImportNotifier` emits an `import.complete` or `import.failed` system notification when the run ends.
- **Completion** — *Import complete — N items imported · N already here · N errors* with **Import more files**, which resets the store to the file-select state. A finished run also writes one `import-finished` notice into core `notifications` (`recordImportFinished` in `lib/takeout-import/record-import-finished.ts`, payload from `import-notice.ts`) linking back to this screen; a failed notice write is logged and never turns the completed import into an error.
- **Idempotent re-runs** — every record type is deduplicated against what already exists (see below). A re-import of the same archive, or of a later export of the same account, adds only new items. An existing record is **skipped, never updated** — except a mail thread reused from an earlier run, whose `snippet` is set when its earliest message imports.

Runs on web and native identically: the import used to run in a Web Worker on web, but the worker module was never bundled (this package ships raw `.ts` with no Metro config), so construction 404'd and fell through to the main thread every time. The worker path is gone; `run-import.web.ts` and `run-import.native.ts` are kept only for Metro's platform-suffix resolution and hold the same logic.

## How it plugs in

This is a **settings-only package**. The manifest declares one `accountSettings` panel and nothing else — `tests/manifest.test.ts` asserts that `accountSettings` is present and that `settings`, `routes`, `nav`, `server`, and `setupSteps` are absent:

```ts
const manifest = {
    name: 'Google Takeout Import',
    slug: 'google-takeout-import',
    version: '…',  // see package.json — the single source of truth
    description: 'Import data from Google Takeout .zip files.',
    accountSettings: [
        { slug: 'google-takeout', component: 'settings/takeout', label: 'Import from Google' },
    ],
    help: { directory: 'help' },
    repository: { url: 'https://github.com/tinycld/google-takeout-import' },
    peerVersions: { '@tinycld/core': '…' },  // the current core range — see manifest.ts
}
```

The `accountSettings` entry is a per-user panel in the **Account** group of Settings, open to every role (an org `settings` panel is admin-only). The generator turns it into the sidebar item; `component` resolves through the `exports` map in `package.json`:

```json
"exports": {
    "./package.json": "./package.json",
    "./manifest": "./manifest.ts",
    "./types": "./tinycld/google-takeout-import/types.ts",
    "./hooks/*": "./tinycld/google-takeout-import/hooks/*.ts",
    "./components/*": "./tinycld/google-takeout-import/components/*.tsx",
    "./settings/*": "./tinycld/google-takeout-import/settings/*.tsx",
    "./lib/*": "./tinycld/google-takeout-import/lib/*.ts"
}
```

`settings/takeout.tsx` is a one-line default export that renders `GoogleTakeoutImportSection`.

Import state (phase, detection, per-service progress, cancel flag, `progressHref`) lives in a zustand store in **core**, `@tinycld/core/lib/stores/takeout-import-store`, not in this package. Core carries structural duplicates of `ImportService` / `ImportProgress` / `TakeoutDetection` so it compiles without this package linked; `lib/takeout-import/types.ts` here is the package-side copy, kept in sync by convention.

`fflate` (streaming inflate) and `ical.js` (vCard + iCalendar) are this package's only third-party runtime deps, declared as `peerDependencies` like every framework dep.

## Import pipeline

```
GoogleTakeoutImportSection                     (components/)
   │  selectFiles / onStartImport / onCancel / onReset
   ▼
useTakeoutSection                              (hooks/useTakeoutSection.ts)
   │  selectFiles / startImport / requestCancel / store.reset
   ▼
useTakeoutImport                               (lib/takeout-import/index.ts)
   │  web: hidden <input multiple accept=.zip>   native: expo-document-picker
   ▼
run-import.{web,native}.ts                     identical; main thread
   ├─ detect()    → detectOnly()               (import-worker-fallback.ts)
   └─ runImport() → runFallbackImport()
                      │  1. readZipEntries: central directories only → drive folder tree, size guard
                      │  2. per entry: readEntry (small files, Drive files) or streamEntry (mbox)
                      │     mbox: MboxSplitter → plan pass (headers) → insert pass (one message at a time)
                      ▼
                    parsers/{contacts,calendar,drive,mail,mail-plan,mbox-splitter}.ts
                      │  batched per service sink: 50 records or 8 MB of payload, whichever comes first
                      ▼
                    createBatchInserter()      (batch-inserter.ts) → raw PocketBase REST
```

Nothing loads a whole archive. `TakeoutFile` is a range reader (`takeout-file.ts`: `Blob.slice` on web, an `expo-file-system` `FileHandle` on native), and `zip-reader.ts` reads the central directory (with ZIP64 support) and inflates one entry at a time in 1 MB reads through fflate's synchronous streaming `Inflate` — its async API spawns a blob-URL Worker for large entries, which Hermes does not have. The mbox is never held whole: `MboxSplitter` emits each message as its bytes arrive. Because a Gmail thread's messages are scattered through the mbox, mail takes two passes: a header-only plan pass builds one `MailThreadPlan` per thread (subject, latest date, participants, labels, reply chain), then the insert pass parses one message at a time and the inserter creates each thread on its first message. Peak memory is a few MB of chunks, the plan's per-message metadata, and the largest single Drive file. A real 445 MB part holding a 767 MB mbox imports at under 200 MB of heap.

An entry that cannot be read (corrupt data, unsupported compression) is reported as one unreadable item for its service (`EntryReadError`). Inside the mail parser some MIME parts are dropped without a report (see the Mail row below).

### Parsers and entry routing

| Service | Entry match | Parser | Notes |
|---|---|---|---|
| Contacts | `*Contacts/**/*.vcf` | `parsers/contacts.ts` (ical.js vCard) | One `.vcf` may hold many cards; `N` preferred over `FN`; first `EMAIL` / `TEL` only; with no first name, `first_name` falls back to the last name, then `FN`, company, email or phone (`last_name` is cleared when it is the same value); a card with none of these is reported as *Contact … is empty*, and a card that does not parse as unreadable |
| Calendar | `*Calendar/**/*.ics` | `parsers/calendar.ts` (ical.js) | One `ParsedCalendar` per file (none when the file has no importable event: then no calendar is created and only its failures are reported), named from `X-WR-CALNAME` or the filename; an event with no `DTSTART` is reported as unreadable; one with no title imports as "(No title)"; a changed occurrence of a repeating event (a `RECURRENCE-ID` whose series is in the same file) is not imported and is reported as a failure, while an occurrence whose series is not in the file imports as is |
| Drive | `Takeout/Drive/**` | `parsers/drive.ts` | Skips `*-metadata.json`; MIME inferred from extension; folder tree derived from paths (parents first) so files can resolve their parent |
| Mail | `*Mail/**/*.mbox` | `parsers/mail.ts` | Charset-aware header/body decoding, multipart + attachments; dropped without a report: inline images, other non-text parts that are not attachments, and any part with no blank line after its headers (an attachment too); only the first `text/plain` part is kept, and a later `text/html` part (or HTML from a nested multipart) replaces an earlier one; a plain-text body wrapped in `<pre>`, `X-Gmail-Labels` → folder / read / starred / custom labels, threads planned from headers by Gmail thread id (`parsers/mail-plan.ts`), messages split as they stream (`parsers/mbox-splitter.ts`) |

### Where rows land (mirrored schema)

The inserter writes into collections owned by four other packages plus core. It talks to a raw `PocketBase` handle (the file-level `biome-ignore-all` for `pbtsdb-no-raw-pb-access` is deliberate — this is a bulk importer with batching, retry, cancel, and existence checks, the same class as the seed scripts), so nothing typechecks its field names against the owning schema. That is what the mirrored-schema tests are for (below).

| Service | Collection | Fields written | Ownership |
|---|---|---|---|
| Contacts | `contacts` | `id`, `first_name`, `last_name`, `email`, `phone`, `company`, `job_title`, `notes`, `vcard_uid`, `favorite: false` | `owner = userId` |
| Calendar | `calendar_calendars` | `id`, `name`, `color: '#3b82f6'` (calendar's default hex; Takeout's `.ics` carries no calendar colour) | membership is created by calendar's server hook; the inserter polls `calendar_events` until the new calendar is visible through the rule context before inserting into it |
| | `calendar_events` | `id`, `calendar`, `title`, `description`, `location`, `start`, `end`, `all_day`, `recurrence`, `ical_uid`, `guests`, `reminder`, `busy_status`, `visibility` | `created_by = userId` |
| Drive | `drive_items` | folders first (`is_folder: true`, `size: 0`), then files as multipart with the `file` blob; `parent` resolved from the folder map | `created_by = userId` |
| | `drive_shares` | not written by the inserter — drive's server hook creates the `role: 'owner'` share for each item in the same transaction, keyed on `created_by` | `user = userId` |
| Mail | `mail_threads` | `mailbox`, `subject`, `snippet`, `message_count`, `latest_date`, `participants` | scoped by the default `mailbox` |
| | `mail_messages` | multipart: headers, `recipients_to` / `recipients_cc` as JSON, `body_html` as an uploaded `body.html` file, each attachment under `attachments`, `in_reply_to` chained to the previous message when the header is absent | |
| | `mail_thread_state` | `thread`, `folder`, `is_read`, `is_starred` | `user = userId` |
| | core `labels` + `label_assignments` | one label per custom Gmail label (colour `#3949ab`), assigned to the `mail_thread_state` row | `user = userId` |

Outside the inserter, `useTakeoutImport` writes one row into core `notifications` when a run completes (`type: 'import-finished'`, `package: 'google-takeout-import'`, `url` pointing at the import screen). This goes through pbtsdb (`notificationsCollection.insert` inside `performMutations`), not the raw handle.

Contacts, calendars, events, drive items and labels get a client-side `newRecordId()`; the mail rows (`mail_threads`, `mail_messages`, `mail_thread_state`) and `label_assignments` take a server-assigned id. `contacts.vcard_uid` and `calendar_events.ical_uid` fall back to `crypto.randomUUID()` when the source had none, so the row is deduplicable on a later run.

### Dedup rules

Dedup lookups treat **only a 404 as "not found — create it"**. Any other failure (network drop, expired auth, 500) propagates and aborts that row; swallowing it once answered "does this exist?" with "no" on a transient error and minted duplicates. On a hit the record is **skipped** (counted as such), never updated (the reused-thread `snippet` above is the one exception).

| Record | Matched by (first applicable rule wins) |
|---|---|
| Contact | `vcard_uid`; else `email` + `owner`; else `first_name` + `last_name` + `owner`, or, when `last_name` is empty, `first_name` + `phone` + `owner` |
| Calendar | `name` — an existing calendar of the same name is reused and its events go into it |
| Event | `calendar` + `ical_uid`; an event with no UID: `calendar` + `title` + `start` |
| Drive folder | `name` + `parent` + `is_folder = true` — reused so children resolve into it |
| Drive file | `name` + `parent` |
| Mail thread | the `message_id` of any of its messages, among `mail_messages` in the target mailbox (25 at a time); else an empty thread left by a failed run, with the same `mailbox` + `subject` + `latest_date` |
| Mail message (in a reused thread) | `thread` + `message_id`; a message with no Message-ID: `thread` + sender + subject + date |
| Label | `name` + `user` |

The calendar-name, contact `vcard_uid` and root-level drive lookups are not scoped to the user in the filter: they run under the caller's credentials, so each collection's list rule already narrows them to what the user can see. The `ical_uid` lookup is scoped to the target calendar, and the `message_id` lookups to the target mailbox or thread.

### Limits and guards

- **8 GB uncompressed per run** — `MAX_TOTAL_UNCOMPRESSED_BYTES` in `import-worker-fallback.ts`, summed across every selected zip from the zip directories before anything is decompressed. Over the limit the run fails up front with *"This export is too large to import (N GB uncompressed). Split your Google Takeout archive into smaller downloads and import them one at a time."* Overridable via the `maxTotalUncompressedBytes` test seam.
- **Batches of 50** records or 8 MB of payload (`BATCH_BYTES`), whichever comes first, per service sink, with a `setTimeout(0)` yield after each flush so the UI stays responsive on the main thread.
- **Per-entry read** — `readEntry` (`.vcf`, `.ics` and Drive entries; the mbox streams) holds one entry whole. An entry it cannot allocate is reported as `<name>: too large to import (N GB)`, and one that yields more bytes than its directory says as `<name>: holds more data than its directory says`.
- **One retry** after 1 s on a failed `create` or `update`. A request the server rejected with a 4xx (other than 429) is not retried, since the same payload gets the same answer.
- **Field truncation** to the owning schemas' limits: contact names 100, company / title 200, `vcard_uid` 255; event title / location / recurrence / `ical_uid` 500, description 5000; mail subject 998, snippet 300.
- **Error list** in the UI is capped at 20 messages plus an *and N more* line; the counts are always complete.

## Tests

```
tests/
    manifest.test.ts                       account-settings-only contract (no settings / routes / nav /
                                           server / setupSteps)
    import-notice.test.ts                  import-finished notice payload: user, package / type constants, title,
                                           body labels, and the account-settings panel href
    import-view.test.ts                    step derivation, choice rows (availability + detail text), progress
                                           and completion summaries
    service-labels.test.ts                 SERVICE_LABELS covers every ImportService and feeds the notice body
    record-import-finished.test.ts         recordImportFinished resolves on success and on failure (one warn)
    batch-inserter-schema.test.ts          mirrored-schema contract (below): filters, create and update
                                           keys, and a re-import run
    batch-inserter-dedup-errors.test.ts    only a 404 means "not found"; anything else aborts the row
    item-failure-reporting.test.ts         a failed item is named with the server's field reasons and a
                                           rejected 4xx is not retried; asHtmlDocument doctype rules; an
                                           event with no UID is matched on title + start
    mail-reimport.test.ts                  a second run fills the empty thread a failed run left, but not a
                                           thread with the same subject and another date
    mail-plan-labels.test.ts               thread labels drop IMAP client flags, system labels and
                                           categories; user labels and IMAP-client folders stay
    mail-snippet.test.ts                   snippet leaves out head / style / script, decodes each entity once
    import-worker-fallback.test.ts         pipeline: drive payloads read once, folders before files, size
                                           guard, Guard B, no read larger than one chunk
    zip-reader.test.ts                     central directory on the real fixture zips (nested docx/pptx
                                           archives), any read size, ZIP64, corrupt / unsupported entries
    mbox-splitter.test.ts                  separators found at every chunk boundary, preamble reported
    unreadable-items.test.ts               every unparseable item is reported, never dropped
    useDefaultMailbox.test.tsx             loading state + asserts the `user` filter field by name
    helpers/takeout-file.ts                in-memory TakeoutFile that records every range read (unit tests)
    takeout-import.spec.ts                 Playwright: full import of the fixtures, then verifies each
                                           service's data through the owning package's UI
    assets/takeout/*.zip                   three real Takeout parts: Contacts+Calendar, Drive, Mail
tinycld/google-takeout-import/lib/takeout-import/parsers/
    mail.test.ts                           charset / encoded-word / multipart decoding, thread grouping
```

**The mirrored-schema tests** (`batch-inserter-schema.test.ts`) run a full import through a recording `pb` mock and assert, per collection, the exact set of filter expressions and the exact create- and update-payload keys (`EXPECTED_UPDATE_KEYS`: the `mail_threads` `snippet` update). A re-import case (`runReimport`) checks the lookups a second run makes and that it creates only the missing label and message. This package has no compile-time link to the schemas it writes into, so a field rename in `contacts`, `calendar`, `drive`, `mail`, or core's labels is invisible to `tsc` here — this suite is the guard. When an owning package renames a field, update the inserter *and* the expected names in this test together. `useDefaultMailbox.test.tsx` does the same for the one read the hook makes (`mail_mailbox_members.user`).

## Client package layout

```
manifest.ts                     accountSettings entry, help directory, peerVersions
help/                           in-app help topics (markdown + frontmatter)
tinycld/google-takeout-import/
    types.ts                    ImportService (local declaration, not a re-export)
    settings/takeout.tsx        account-settings panel → GoogleTakeoutImportSection
    components/
        GoogleTakeoutImportSection.tsx   shell: intro line, help icon, stepper, and the active panel
        ImportSteps.tsx         3-step stepper: Choose files / Pick services / Import (finished marks all done)
        TakeoutPanels.tsx       ChooseFiles / Scanning / Choice / Progress / Complete / Failed panels
        ServiceRow.tsx          one service row: toggle, count or reason, progress, error disclosure
    hooks/
        useTakeoutSection.ts    joins the store, detection, mailbox, and installed packages for the panels
        useDefaultMailbox.ts    first mail_mailbox_members row for the user (live query on the collection resolved by name; mail may be absent)
        useInstalledSlugs.ts    memoized Set of installed package slugs from usePackages() (presence gating)
    lib/import-view.ts          pure view helpers: current step, choice rows + availability text, summaries
    lib/service-labels.ts       SERVICE_LABELS: one display label per ImportService (UI + notice body)
    lib/takeout-import/
        index.ts                useTakeoutImport: pickers, detect, start, cancel, import-finished notice
        import-notice.ts        importFinishedNotice payload + IMPORT_PANEL_HREF / type / package constants
        record-import-finished.ts   recordImportFinished: runs the notice write, logs instead of throwing
        types.ts                TakeoutFile, ImportContext, Parsed* record shapes
        run-import.ts           base module (never runs; Metro picks a platform file)
        run-import.web.ts       main-thread runner (web)
        run-import.native.ts    main-thread runner (iOS / Android), identical
        import-worker-fallback.ts   detectOnly + runFallbackImport, size guard, service sinks
        takeout-file.ts         range-reading TakeoutFile for a web File / native document
        zip-reader.ts           readZipEntries / streamEntry / readEntry (central directory, ZIP64)
        batch-inserter.ts       createBatchInserter: dedup + writes into the mirrored collections
        describe-failure.ts     describeFailure: the error summary plus the server's per-field reasons
        html-document.ts        asHtmlDocument: adds a doctype so body_html sniffs as text/html
        parsers/                contacts.ts  calendar.ts  drive.ts  mail.ts  mail-plan.ts  mbox-splitter.ts
                                mail.test.ts (colocated unit test)
```

## Development

This package is a member of the TinyCld pnpm workspace. Assemble the workspace with `@tinycld/bootstrap`, then install at the **workspace root** (never inside a member — a member's own `node_modules/` holds only the link to its `@tinycld/package-scripts` dev dependency and `.bin/tinycld-pkg`):

```sh
npx @tinycld/bootstrap@latest --assemble-only --with google-takeout-import --with contacts --with calendar --with drive --with mail
pnpm install                    # links members + runs the generator (postinstall)
cd tinycld && pnpm run dev      # Expo + PocketBase
```

The import screen works with any subset of `contacts` / `calendar` / `drive` / `mail` present; services whose package is missing are greyed out.

## Standalone checks

Run checks from **inside this package** — they scope to this package only:

```sh
cd ~/code/tinycld/google-takeout-import
pnpm run typecheck   # tsc against this package's tsconfig (extends the shared base)
pnpm run test        # vitest, this package's tests/ + colocated *.test.ts
pnpm run check       # biome + typecheck + unit + playwright test --list
pnpm run test:e2e    # Playwright against the app shell's live stack (180 s per-test budget)
```

These scripts delegate to `tinycld-pkg` (the `@tinycld/package-scripts` workspace member): it locates the app shell, then runs the scoped command with the shell's toolchain. `tsconfig.json` extends the base by relative path rather than the bare `@tinycld/core/…` specifier because Playwright resolves `extends` with a resolver that only checks this package's own `node_modules/`.

## CI

`.github/workflows/ci.yml` checks this repo out into a member slot, assembles only the `tinycld` member (app shell + core) around it with `@tinycld/bootstrap --assemble-only --with tinycld`, installs at the root, and runs `pnpm exec tinycld-pkg check`. If a branch of the same name exists on the `tinycld` repo it is assembled instead of `main`, so a coordinated core + package change tests against its own core.

## Package anatomy

- `manifest.ts` — `accountSettings` entry, `help` directory, `peerVersions`
- `package.json` — name, exports map, `fflate` / `ical.js` peer deps
- `tsconfig.json` — typecheck config (extends core's `tinycld/core/tsconfig.package-base.json`)
- `help/` — in-app help topics (markdown + frontmatter)
- `docs/plans/` — design plans
- `.github/workflows/ci.yml` — CI (see above)
- `tests/` — vitest unit tests, the mirrored-schema contract, real Takeout fixtures, Playwright e2e
- `vitest.config.ts` / `playwright.config.ts` — thin per-package configs inheriting the app shell's canonical config
- `tinycld/google-takeout-import/` — TypeScript source
