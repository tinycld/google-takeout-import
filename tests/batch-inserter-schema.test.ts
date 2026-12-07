// The batch inserter writes into collections belonging to FOUR other packages
// (contacts, calendar, drive, mail) plus core's labels — all through a mocked
// `pb`, so nothing checks its field names against a real collection. That is
// how 8 `user_org` writes survived the de-org with a green 22/22 suite: a
// package that mirrors another's schema needs a test that asserts the FIELD
// NAMES, or its suite certifies the bug (HANDOFF §3.7).
//
// This file is that guard for every mirrored collection the inserter touches.
// The expected names below were hand-verified against the owning packages'
// shipped migrations. When an owning package renames a field, update BOTH its
// consumers here and this contract — this test failing is the reminder that
// takeout mirrors it.

import type PocketBase from 'pocketbase'
import { describe, expect, it } from 'vitest'
import { createBatchInserter } from '~/tinycld/google-takeout-import/lib/takeout-import/batch-inserter'
import type {
    MailThreadPlan,
    ParsedCalendar,
    ParsedCalendarEvent,
    ParsedContact,
    ParsedDriveFile,
    ParsedDriveFolder,
    ParsedMailMessage,
    ParsedMailMessageRecord,
} from '~/tinycld/google-takeout-import/lib/takeout-import/types'

interface Recorded {
    filters: Map<string, Set<string>>
    createKeys: Map<string, string[][]>
    updateKeys: Map<string, string[][]>
    createPayloads: Map<string, Record<string, unknown>[]>
}

// `rows` is what getList answers per collection; empty unless a test needs an
// earlier import's rows to be found.
function recordingPb(rows: Record<string, Record<string, string>[]> = {}): {
    pb: PocketBase
    recorded: Recorded
} {
    const recorded: Recorded = {
        filters: new Map(),
        createKeys: new Map(),
        updateKeys: new Map(),
        createPayloads: new Map(),
    }
    let nextId = 0

    const noteFilter = (collection: string, filter: string) => {
        const set = recorded.filters.get(collection) ?? new Set()
        set.add(filter)
        recorded.filters.set(collection, set)
    }

    const collection = (name: string) => ({
        // Always "not found" so every dedup lookup proceeds to create. Shaped
        // like the SDK's ClientResponseError: only a status-404 rejection may
        // mean "not found" — anything else must abort the row (R3).
        getFirstListItem: (filter: string) => {
            noteFilter(name, filter)
            return Promise.reject(Object.assign(new Error('not found'), { status: 404 }))
        },
        // The first row given for the collection, read by id.
        getOne: (id: string) => Promise.resolve({ ...(rows[name]?.[0] ?? {}), id }),
        getList: (_page: number, _per: number, opts: { filter: string }) => {
            noteFilter(name, opts.filter)
            return Promise.resolve({ items: rows[name] ?? [] })
        },
        create: (payload: Record<string, unknown> | FormData) => {
            const keys =
                payload instanceof FormData ? [...new Set(payload.keys())] : Object.keys(payload)
            const all = recorded.createKeys.get(name) ?? []
            all.push(keys.sort())
            recorded.createKeys.set(name, all)
            if (!(payload instanceof FormData)) {
                const payloads = recorded.createPayloads.get(name) ?? []
                payloads.push(payload)
                recorded.createPayloads.set(name, payloads)
            }
            nextId += 1
            // PocketBase answers a file upload with the stored file names.
            const attachments =
                payload instanceof FormData
                    ? payload.getAll('attachments').map(f => `stored_${(f as File).name}`)
                    : undefined
            return Promise.resolve({ id: `rec_${nextId}`, attachments })
        },
        update: (_id: string, payload: Record<string, unknown> | FormData) => {
            const keys =
                payload instanceof FormData ? [...new Set(payload.keys())] : Object.keys(payload)
            const all = recorded.updateKeys.get(name) ?? []
            all.push(keys.sort())
            recorded.updateKeys.set(name, all)
            // An upload is answered with the stored names of the added files.
            const attachments =
                payload instanceof FormData
                    ? payload.getAll('attachments+').map(f => `stored_${(f as File).name}`)
                    : undefined
            return Promise.resolve({ id: _id, attachments })
        },
    })

    const pb = {
        collection,
        // Keep the placeholder syntax so recorded filters are stable strings.
        filter: (expr: string) => expr,
    } as unknown as PocketBase

    return { pb, recorded }
}

function contact(overrides: Partial<ParsedContact>): ParsedContact {
    return {
        recordType: 'contact',
        first_name: '',
        last_name: '',
        email: '',
        phone: '',
        company: '',
        job_title: '',
        notes: '',
        vcard_uid: '',
        ...overrides,
    }
}

const calendar: ParsedCalendar = { recordType: 'calendar', name: 'Work', events: [] }

const calendarEvent: ParsedCalendarEvent = {
    recordType: 'calendar_event',
    calendarName: 'Work',
    title: 'Standup',
    description: '',
    location: '',
    start: '2026-01-01T09:00:00Z',
    end: '2026-01-01T09:15:00Z',
    all_day: false,
    recurrence: '',
    ical_uid: 'uid-1',
    guests: [],
    reminder: 10,
    busy_status: 'busy',
    visibility: 'default',
}

const driveFolder: ParsedDriveFolder = { recordType: 'drive_folder', path: 'Docs', name: 'Docs' }

const driveFile: ParsedDriveFile = {
    recordType: 'drive_file',
    path: 'Docs/a.txt',
    name: 'a.txt',
    parentPath: 'Docs',
    mime_type: 'text/plain',
    size: 5,
    bytes: new ArrayBuffer(5),
}

const thread: MailThreadPlan = {
    key: 'g1',
    subject: 'Hello',
    messageCount: 2,
    latestDate: '2026-01-02T00:00:00Z',
    participants: [{ name: 'Ada', email: 'ada@example.com' }],
    folder: 'inbox',
    isRead: false,
    isStarred: false,
    labels: ['Receipts'],
    messageIds: ['<m1@x>', '<m2@x>'],
}

const mailMessage: ParsedMailMessage = {
    message_id: '<m1@x>',
    in_reply_to: '<m0@x>',
    sender_name: 'Ada',
    sender_email: 'ada@example.com',
    recipients_to: [{ name: 'Bob', email: 'bob@example.com' }],
    recipients_cc: [],
    date: '2026-01-01T00:00:00Z',
    subject: 'Hello',
    snippet: 'Hi there',
    body_html: '<p>Hi</p>',
    has_attachments: true,
    attachments: [
        { filename: 'a.pdf', mime_type: 'application/pdf', bytes: new ArrayBuffer(3) },
        // An inline image, linked through mail_messages.cid_map.
        {
            filename: 'logo.png',
            mime_type: 'image/png',
            bytes: new ArrayBuffer(3),
            content_id: 'logo@x',
        },
    ],
    problems: [],
}

// The thread is started by its later message, so the earliest one arriving
// second fills in the thread snippet with an update.
const mailMessages: ParsedMailMessageRecord[] = [
    {
        recordType: 'mail_message',
        thread,
        message: { ...mailMessage, message_id: '<m2@x>', date: '2026-01-02T00:00:00Z' },
        isEarliest: false,
    },
    { recordType: 'mail_message', thread, message: mailMessage, isEarliest: true },
]

async function runFullImport() {
    const { pb, recorded } = recordingPb()
    const inserter = createBatchInserter({
        pb,
        context: { userId: 'u1', mailboxId: 'mb1' },
        onProgress: () => {},
    })
    await inserter.insertRecords([
        // Four contacts, one per dedup branch (uid / email / name pair /
        // one-part name with phone).
        contact({ vcard_uid: 'v1', first_name: 'Ada' }),
        contact({ email: 'ada@example.com' }),
        contact({ first_name: 'Ada', last_name: 'Lovelace' }),
        contact({ first_name: 'Acme', phone: '555-0100' }),
        calendar,
        calendarEvent,
        // No UID, so it is matched on title and start.
        { ...calendarEvent, ical_uid: '' },
        driveFolder,
        driveFile,
        ...mailMessages,
    ])
    return recorded
}

// The full mirror contract: every dedup/poll filter and every create payload,
// per foreign collection. Exact sets, so an added, dropped, or renamed field
// goes red instead of silently matching zero rows live.
const EXPECTED_FILTERS: Record<string, string[]> = {
    contacts: [
        'email = {:email} && owner = {:owner}',
        'first_name = {:first} && last_name = "" && phone = {:phone} && owner = {:owner}',
        'first_name = {:first} && last_name = {:last} && owner = {:owner}',
        'vcard_uid = {:uid}',
    ],
    calendar_calendars: ['name = {:name}'],
    calendar_events: [
        'calendar = {:cal}',
        'calendar = {:cal} && ical_uid = {:uid}',
        'calendar = {:cal} && title = {:title} && start = {:start}',
    ],
    drive_items: [
        'name = {:name} && parent = {:parent}',
        'name = {:name} && parent = {:parent} && is_folder = true',
    ],
    labels: ['name = {:name} && user = {:user}'],
    mail_messages: ['thread.mailbox = {:mailbox} && (message_id = {:m0} || message_id = {:m1})'],
    mail_threads: ['mailbox = {:mailbox} && subject = {:subject}'],
}

const EXPECTED_CREATE_KEYS: Record<string, string[][]> = {
    contacts: Array(4).fill(
        [
            'company',
            'email',
            'favorite',
            'first_name',
            'id',
            'job_title',
            'last_name',
            'notes',
            'owner',
            'phone',
            'vcard_uid',
        ].sort()
    ),
    calendar_calendars: [['color', 'id', 'name'].sort()],
    calendar_events: Array(2).fill(
        [
            'all_day',
            'busy_status',
            'calendar',
            'created_by',
            'description',
            'end',
            'guests',
            'ical_uid',
            'id',
            'location',
            'recurrence',
            'reminder',
            'start',
            'title',
            'visibility',
        ].sort()
    ),
    drive_items: [
        // folder, then file (adds the blob)
        [
            'created_by',
            'description',
            'id',
            'is_folder',
            'mime_type',
            'name',
            'parent',
            'size',
        ].sort(),
        [
            'created_by',
            'description',
            'file',
            'id',
            'is_folder',
            'mime_type',
            'name',
            'parent',
            'size',
        ].sort(),
    ],
    labels: [['color', 'id', 'name', 'user'].sort()],
    mail_threads: [
        ['latest_date', 'mailbox', 'message_count', 'participants', 'snippet', 'subject'].sort(),
    ],
    mail_messages: Array(2).fill(
        [
            'attachments',
            'body_html',
            'date',
            'has_attachments',
            'in_reply_to',
            'message_id',
            'recipients_cc',
            'recipients_to',
            'sender_email',
            'sender_name',
            'snippet',
            'subject',
            'thread',
        ].sort()
    ),
    mail_thread_state: [['folder', 'is_read', 'is_starred', 'thread', 'user'].sort()],
    label_assignments: [['collection', 'label', 'record_id', 'user'].sort()],
}

const EXPECTED_UPDATE_KEYS: Record<string, string[][]> = {
    mail_messages: [['cid_map'], ['cid_map']],
    mail_threads: [['snippet']],
}

// A second run finds the thread an earlier run made, so it checks the thread
// state, label assignments and each message instead of creating them. The
// later message has no Message-ID, so it is matched on sender and subject.
async function runReimport() {
    const { pb, recorded } = recordingPb({
        mail_messages: [{ thread: 't_old', date: '2020-01-01 00:00:00.000Z' }],
        mail_thread_state: [{ id: 's_old' }],
        label_assignments: [{ id: 'la_old' }],
        mail_threads: [{ id: 't_old', snippet: 'Hi there' }],
    })
    const inserter = createBatchInserter({
        pb,
        context: { userId: 'u1', mailboxId: 'mb1' },
        onProgress: () => {},
    })
    await inserter.insertRecords([
        { ...mailMessages[0], message: { ...mailMessages[0].message, message_id: '' } },
        mailMessages[1],
    ])
    return recorded
}

const EXPECTED_REIMPORT_FILTERS: Record<string, string[]> = {
    label_assignments: ['label = {:label} && record_id = {:record}'],
    labels: ['name = {:name} && user = {:user}'],
    mail_messages: [
        'thread = {:thread} && message_id = {:mid}',
        'thread = {:thread} && sender_email = {:sender} && subject = {:subject}',
        'thread.mailbox = {:mailbox} && (message_id = {:m0} || message_id = {:m1})',
    ],
    mail_thread_state: ['thread = {:thread} && user = {:user}'],
}

describe('batch inserter mirrored-schema contract', () => {
    it('re-import looks up existing rows with exactly the owning packages’ field names', async () => {
        const recorded = await runReimport()
        expect(
            Object.fromEntries([...recorded.filters].map(([c, f]) => [c, [...f].sort()]))
        ).toEqual(EXPECTED_REIMPORT_FILTERS)
    })

    it('re-import creates only the label and the message that were missing', async () => {
        const recorded = await runReimport()
        expect([...recorded.createKeys.keys()].sort()).toEqual(['labels', 'mail_messages'])
        expect(recorded.createKeys.get('mail_messages')).toEqual([
            EXPECTED_CREATE_KEYS.mail_messages[0],
        ])
        // The new message's inline image link, then the found one (which has
        // no files, as from a version before 0.4) gets its image and link.
        expect(Object.fromEntries(recorded.updateKeys)).toEqual({
            mail_messages: [['cid_map'], ['attachments+', 'has_attachments'], ['cid_map']],
        })
    })

    // An earlier run stored the message and its files but failed to write
    // cid_map; the re-run reads the row's attachments and cid_map and links it.
    it('re-import links the inline images of a message that has no cid_map', async () => {
        const { pb, recorded } = recordingPb({
            mail_messages: [
                {
                    id: 'm_old',
                    thread: 't_old',
                    // As PocketBase names them; "a" is padded for being short.
                    attachments: ['abcdefghij0_k3j4h5g6f7.pdf', 'logo_a1b2c3d4e5.png'],
                } as unknown as Record<string, string>,
            ],
            mail_thread_state: [{ id: 's_old' }],
            label_assignments: [{ id: 'la_old' }],
            mail_threads: [{ id: 't_old', snippet: 'Hi there' }],
        })
        const inserter = createBatchInserter({
            pb,
            context: { userId: 'u1', mailboxId: 'mb1' },
            onProgress: () => {},
        })
        await inserter.insertRecords([mailMessages[1]])
        expect(recorded.createKeys.get('mail_messages')).toBeUndefined()
        expect(Object.fromEntries(recorded.updateKeys)).toEqual({ mail_messages: [['cid_map']] })
    })

    // An earlier run stored the earliest message but failed to set the
    // thread snippet; the re-run reads the thread's snippet and sets it.
    it('re-import sets the snippet of a thread that has none', async () => {
        const { pb, recorded } = recordingPb({
            mail_messages: [{ id: 'm_old', thread: 't_old' }],
            mail_thread_state: [{ id: 's_old' }],
            label_assignments: [{ id: 'la_old' }],
            mail_threads: [{ id: 't_old', snippet: '' }],
        })
        const inserter = createBatchInserter({
            pb,
            context: { userId: 'u1', mailboxId: 'mb1' },
            onProgress: () => {},
        })
        await inserter.insertRecords([mailMessages[1]])
        expect(recorded.createKeys.get('mail_messages')).toBeUndefined()
        expect(Object.fromEntries(recorded.updateKeys)).toEqual({
            mail_threads: [['snippet']],
            mail_messages: [['attachments+', 'has_attachments'], ['cid_map']],
        })
    })

    it('touches exactly the expected collections', async () => {
        const recorded = await runFullImport()
        expect([...recorded.createKeys.keys()].sort()).toEqual(
            Object.keys(EXPECTED_CREATE_KEYS).sort()
        )
        expect([...recorded.filters.keys()].sort()).toEqual(Object.keys(EXPECTED_FILTERS).sort())
    })

    it('uses exactly the owning packages’ field names in every filter', async () => {
        const recorded = await runFullImport()
        for (const [collection, filters] of Object.entries(EXPECTED_FILTERS)) {
            expect([...(recorded.filters.get(collection) ?? [])].sort(), collection).toEqual(
                filters
            )
        }
    })

    it('creates records with exactly the owning packages’ field names', async () => {
        const recorded = await runFullImport()
        for (const [collection, keySets] of Object.entries(EXPECTED_CREATE_KEYS)) {
            expect(recorded.createKeys.get(collection), collection).toEqual(keySets)
        }
    })

    it('updates records with exactly the owning packages’ field names', async () => {
        const recorded = await runFullImport()
        expect(Object.fromEntries(recorded.updateKeys)).toEqual(EXPECTED_UPDATE_KEYS)
    })

    // Calendar stores a raw hex (calendar migration 1830000011). A palette name
    // such as 'blue' is no longer a colour it can render.
    it('creates calendars with calendar’s default hex colour', async () => {
        const recorded = await runFullImport()
        expect(recorded.createPayloads.get('calendar_calendars')).toEqual([
            expect.objectContaining({ name: 'Work', color: '#3b82f6' }),
        ])
    })

    // Contacts stores new vCard UIDs as urn:uuid: values (RFC 6350); a card
    // that brought its own UID keeps it.
    it('gives a contact without a UID a urn:uuid: UID', async () => {
        const recorded = await runFullImport()
        const uids = (recorded.createPayloads.get('contacts') ?? []).map(p => p.vcard_uid)
        expect(uids[0]).toBe('v1')
        for (const uid of uids.slice(1)) {
            expect(uid).toMatch(/^urn:uuid:[0-9a-f-]{36}$/)
        }
    })

    it('carries no residue of the removed org-scoped schema anywhere', async () => {
        const recorded = await runFullImport()
        const everything = [
            ...[...recorded.filters.values()].flatMap(s => [...s]),
            ...[...recorded.createKeys.values()].flat(2),
        ].join(' ')
        expect(everything).not.toContain('user_org')
        expect(everything).not.toMatch(/\borg\b/)
    })
})
