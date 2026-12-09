// The parts of a message that could not be imported are reported once, with
// the message that imported. A re-run that skips the message must not report
// them again, and an inline image must stay linked to its place in the body.

import type PocketBase from 'pocketbase'
import { describe, expect, it } from 'vitest'
import { createBatchInserter } from '~/tinycld/google-takeout-import/lib/takeout-import/batch-inserter'
import type {
    ImportProgress,
    ParsedAttachment,
    ParsedMailMessageRecord,
} from '~/tinycld/google-takeout-import/lib/takeout-import/types'

function mailRecord(attachments: ParsedAttachment[] = []): ParsedMailMessageRecord {
    return {
        recordType: 'mail_message',
        isEarliest: true,
        thread: {
            key: 'g1',
            subject: 'Report',
            messageCount: 1,
            latestDate: '2024-01-29T17:34:35.000Z',
            participants: [],
            folder: 'inbox',
            isRead: true,
            isStarred: false,
            labels: [],
            messageIds: ['<m1@x>'],
        },
        message: {
            message_id: '<m1@x>',
            in_reply_to: '',
            sender_name: 'Ada',
            sender_email: 'ada@example.com',
            recipients_to: [],
            recipients_cc: [],
            date: '2024-01-29T17:34:35.000Z',
            subject: 'Report',
            snippet: 'statement',
            body_html: '<p>statement <img src="cid:logo@x"></p>',
            has_attachments: attachments.length > 0,
            attachments,
            problems: ['Attachment "broken.pdf" could not be decoded'],
        },
    }
}

interface FakeOptions {
    /** The row an earlier run made; every message lookup finds it, as on a re-run. */
    existing?: Record<string, unknown>
    /** The server refuses every update. */
    failUpdates?: boolean
    /** The snippet of the thread an earlier run made. */
    threadSnippet?: string
    /** Reading the thread fails. */
    failThreadRead?: boolean
}

function fakePb({
    existing,
    failUpdates = false,
    threadSnippet = 'statement',
    failThreadRead = false,
}: FakeOptions) {
    const updates: Array<{ name: string; id: string; data: unknown }> = []
    const pb = {
        collection: (name: string) => ({
            getOne: (id: string) =>
                failThreadRead
                    ? Promise.reject(Object.assign(new Error('forbidden'), { status: 403 }))
                    : Promise.resolve({ id, snippet: threadSnippet }),
            getList: () =>
                Promise.resolve({
                    items: existing && name === 'mail_messages' ? [existing] : [],
                }),
            getFirstListItem: () =>
                Promise.reject(Object.assign(new Error('not found'), { status: 404 })),
            create: (payload: Record<string, unknown> | FormData) => {
                const stored =
                    payload instanceof FormData
                        ? payload.getAll('attachments').map(f => `stored_${(f as File).name}`)
                        : []
                return Promise.resolve({ id: `${name}_new`, attachments: stored })
            },
            update: (id: string, data: unknown) => {
                if (failUpdates) {
                    return Promise.reject(Object.assign(new Error('refused'), { status: 400 }))
                }
                if (!(data instanceof FormData)) {
                    updates.push({ name, id, data })
                    return Promise.resolve({ id })
                }
                // A file upload: PocketBase appends "attachments+" files after
                // the row's own and answers with every stored name.
                const added = data.getAll('attachments+').map(f => `added_${(f as File).name}`)
                updates.push({
                    name,
                    id,
                    data: {
                        'attachments+': added,
                        has_attachments: data.get('has_attachments'),
                    },
                })
                const before = (existing?.attachments as string[] | undefined) ?? []
                return Promise.resolve({ id, attachments: [...before, ...added] })
            },
        }),
        filter: (expr: string) => expr,
    } as unknown as PocketBase
    return { pb, updates }
}

const EARLIER_ROW = { id: 'msg_old', thread: 't_old' }

async function importRecords(records: ParsedMailMessageRecord[], options: FakeOptions = {}) {
    const fake = fakePb(options)
    const progress: Partial<ImportProgress>[] = []
    const inserter = createBatchInserter({
        pb: fake.pb,
        context: { userId: 'u1', mailboxId: 'mb1' },
        onProgress: (_service, update) => progress.push(update),
    })
    await inserter.insertRecords(records)
    return { progress, updates: fake.updates }
}

const importRecord = (record: ParsedMailMessageRecord, options: FakeOptions = {}) =>
    importRecords([record], options)

const errorsIn = (progress: Partial<ImportProgress>[]) =>
    progress.flatMap(p => p.errorMessages ?? [])

describe('problems of a mail message', () => {
    it('are reported when the message imports', async () => {
        const { progress } = await importRecord(mailRecord())
        expect(errorsIn(progress)).toEqual([
            '"Report": Attachment "broken.pdf" could not be decoded',
        ])
    })

    it('are not reported again when a re-run skips the message', async () => {
        const { progress } = await importRecord(mailRecord(), { existing: EARLIER_ROW })
        expect(progress).toContainEqual({ skipped: 1 })
        expect(errorsIn(progress)).toEqual([])
    })
})

describe('inline images', () => {
    const image: ParsedAttachment = {
        filename: 'logo.png',
        mime_type: 'image/png',
        bytes: new Uint8Array([1, 2, 3]).buffer,
        content_id: 'logo@x',
    }
    const plain: ParsedAttachment = {
        filename: 'doc.pdf',
        mime_type: 'application/pdf',
        bytes: new Uint8Array([4]).buffer,
    }
    const LINKED = { cid_map: { 'logo@x': 'stored_logo.png' } }
    const messageUpdates = (updates: Array<{ name: string }>) =>
        updates.filter(u => u.name === 'mail_messages')

    it('links each Content-ID to its stored file in cid_map', async () => {
        const { updates } = await importRecord(mailRecord([plain, image]))
        expect(updates).toContainEqual({
            name: 'mail_messages',
            id: 'mail_messages_new',
            data: LINKED,
        })
    })

    it('makes no cid_map update for a message without inline images', async () => {
        const { updates } = await importRecord(mailRecord())
        expect(messageUpdates(updates)).toEqual([])
    })

    it('counts the message as imported when only the link fails, and says so', async () => {
        const { progress } = await importRecord(mailRecord([plain, image]), {
            failUpdates: true,
        })
        expect(progress).toContainEqual({ imported: 1 })
        expect(errorsIn(progress)).toContainEqual(
            expect.stringMatching(
                /^"Report": Inline images could not be linked.*run the import again/
            )
        )
    })

    // PocketBase stores a file as its snake_case base name, "_", ten random
    // characters and the extension.
    const STORED = ['doc_k3j4h5g6f7.pdf', 'logo_a1b2c3d4e5.png']
    const STORED_LINK = { cid_map: { 'logo@x': 'logo_a1b2c3d4e5.png' } }

    it('links the images of a message an earlier run left unlinked', async () => {
        const { progress, updates } = await importRecord(mailRecord([plain, image]), {
            existing: { ...EARLIER_ROW, attachments: STORED, cid_map: null },
        })
        expect(progress).toContainEqual({ skipped: 1 })
        expect(messageUpdates(updates)).toEqual([
            { name: 'mail_messages', id: 'msg_old', data: STORED_LINK },
        ])
    })

    it('leaves alone a message an earlier run already linked', async () => {
        const { updates } = await importRecord(mailRecord([plain, image]), {
            existing: { ...EARLIER_ROW, attachments: STORED, cid_map: STORED_LINK.cid_map },
        })
        expect(messageUpdates(updates)).toEqual([])
    })

    // v0.3.9 and earlier dropped inline images, so the stored row holds only
    // the other attachments and their positions do not line up.
    it('adds and links the inline images a row from an older version lacks', async () => {
        const { progress, updates } = await importRecord(mailRecord([image, plain]), {
            existing: { ...EARLIER_ROW, attachments: ['doc_k3j4h5g6f7.pdf'], cid_map: null },
        })
        expect(progress).toContainEqual({ skipped: 1 })
        expect(errorsIn(progress)).toEqual([])
        expect(messageUpdates(updates)).toEqual([
            {
                name: 'mail_messages',
                id: 'msg_old',
                data: { 'attachments+': ['added_logo.png'], has_attachments: 'true' },
            },
            {
                name: 'mail_messages',
                id: 'msg_old',
                data: { cid_map: { 'logo@x': 'added_logo.png' } },
            },
        ])
    })

    // A repaired row has a cid_map (empty when nothing could be linked); that
    // marks the repair as done, so a later run does not report again.
    it('reports an inline image that does not fit in a full row only once', async () => {
        const full = Array.from({ length: 20 }, (_, i) => `file${i}_k3j4h5g6f7.pdf`)
        const first = await importRecord(mailRecord([image]), {
            existing: { ...EARLIER_ROW, attachments: full, cid_map: null },
        })
        expect(first.progress).toContainEqual({ skipped: 1 })
        expect(messageUpdates(first.updates)).toEqual([
            { name: 'mail_messages', id: 'msg_old', data: { cid_map: {} } },
        ])
        expect(errorsIn(first.progress)).toEqual([
            '"Report": Inline image "logo.png" could not be added: the message already has 20 attachments',
        ])

        const again = await importRecord(mailRecord([image]), {
            existing: { ...EARLIER_ROW, attachments: full, cid_map: {} },
        })
        expect(messageUpdates(again.updates)).toEqual([])
        expect(errorsIn(again.progress)).toEqual([])
    })

    it('reports inline images it could not add, and keeps the message skipped', async () => {
        const { progress } = await importRecord(mailRecord([image, plain]), {
            existing: { ...EARLIER_ROW, attachments: ['doc_k3j4h5g6f7.pdf'], cid_map: null },
            failUpdates: true,
        })
        expect(progress).toContainEqual({ skipped: 1 })
        // The server refuses every write, so the cid_map that marks the
        // repair fails too, and the next run tries both again.
        expect(errorsIn(progress)).toEqual([
            expect.stringMatching(
                /^"Report": Inline images could not be added \(.*refused.*\); run the import again/
            ),
            expect.stringMatching(/^"Report": Inline images could not be linked/),
        ])
    })

    it('matches a stored name that PocketBase rewrote', async () => {
        const named: ParsedAttachment = { ...image, filename: 'Company Logo (1).PNG' }
        const { updates } = await importRecord(mailRecord([plain, named]), {
            existing: {
                ...EARLIER_ROW,
                attachments: ['company_logo_1_zz9yy8xx7w.PNG'],
                cid_map: null,
            },
        })
        expect(messageUpdates(updates)).toEqual([
            {
                name: 'mail_messages',
                id: 'msg_old',
                data: { cid_map: { 'logo@x': 'company_logo_1_zz9yy8xx7w.PNG' } },
            },
        ])
    })

    it('pairs files of the same name in order only when the counts agree', async () => {
        const first: ParsedAttachment = { ...image, filename: 'image.png', content_id: 'a@x' }
        const second: ParsedAttachment = { ...image, filename: 'image.png', content_id: 'b@x' }
        const both = await importRecord(mailRecord([first, second]), {
            existing: {
                ...EARLIER_ROW,
                attachments: ['image_aaaaaaaaaa.png', 'image_bbbbbbbbbb.png'],
                cid_map: null,
            },
        })
        expect(messageUpdates(both.updates)).toEqual([
            {
                name: 'mail_messages',
                id: 'msg_old',
                data: { cid_map: { 'a@x': 'image_aaaaaaaaaa.png', 'b@x': 'image_bbbbbbbbbb.png' } },
            },
        ])

        const one = await importRecord(mailRecord([first, second]), {
            existing: { ...EARLIER_ROW, attachments: ['image_aaaaaaaaaa.png'], cid_map: null },
        })
        expect(messageUpdates(one.updates)).toEqual([
            { name: 'mail_messages', id: 'msg_old', data: { cid_map: {} } },
        ])
        // Stored rows carry no sizes, so the two cannot be told apart: one
        // report for the message names both.
        expect(errorsIn(one.progress)).toEqual([
            '"Report": Inline images "image.png", "image.png" could not be linked: the message holds other files of the same name',
        ])

        const again = await importRecord(mailRecord([first, second]), {
            existing: { ...EARLIER_ROW, attachments: ['image_aaaaaaaaaa.png'], cid_map: {} },
        })
        expect(messageUpdates(again.updates)).toEqual([])
        expect(errorsIn(again.progress)).toEqual([])
    })

    it('matches long names as PocketBase cuts them', async () => {
        // Over 100 characters of base name: PocketBase keeps the first 100
        // of its snake_case form. An extension of over 20 characters keeps
        // its last 20.
        const longBase = `${'Quarterly Report '.repeat(8)}Final`
        const longExt = '.averyveryverylongextension'
        const named: ParsedAttachment = { ...image, filename: `${longBase}${longExt}` }
        const snake = 'quarterly_report_'.repeat(8).concat('final').slice(0, 100)
        const storedName = `${snake}_q1w2e3r4t5.eryverylongextension`
        const { updates } = await importRecord(mailRecord([named]), {
            existing: { ...EARLIER_ROW, attachments: [storedName], cid_map: null },
        })
        expect(messageUpdates(updates)).toEqual([
            { name: 'mail_messages', id: 'msg_old', data: { cid_map: { 'logo@x': storedName } } },
        ])
    })

    it('matches a name over 300 bytes by its last 300 bytes', async () => {
        // The cut drops "Intro", so the stored base begins mid-name.
        const filename = `Intro ${'x'.repeat(300)}.png`
        const storedName = `${'x'.repeat(100)}_z9x8c7v6b5.png`
        const named: ParsedAttachment = { ...image, filename }
        const { updates } = await importRecord(mailRecord([named]), {
            existing: { ...EARLIER_ROW, attachments: [storedName], cid_map: null },
        })
        expect(messageUpdates(updates)).toEqual([
            { name: 'mail_messages', id: 'msg_old', data: { cid_map: { 'logo@x': storedName } } },
        ])
    })
})

describe('thread snippet', () => {
    // The thread is started by its later message, so the earliest one sets
    // the thread snippet with an update after its own row is created. Mail's
    // server keeps the snippet server-owned and accepts this write only to
    // fill an empty one (mail/server/thread_owned_fields.go): the fake pb
    // here cannot show that, mail's Go test does.
    function laterThenEarliest(): ParsedMailMessageRecord[] {
        const earliest = mailRecord()
        const later: ParsedMailMessageRecord = {
            ...earliest,
            isEarliest: false,
            message: { ...earliest.message, message_id: '<m2@x>', problems: [] },
        }
        return [later, { ...earliest, message: { ...earliest.message, problems: [] } }]
    }
    const threadUpdates = (updates: Array<{ name: string }>) =>
        updates.filter(u => u.name === 'mail_threads')

    it('counts the message as imported when only the snippet fails, and says so', async () => {
        const { progress } = await importRecords(laterThenEarliest(), { failUpdates: true })
        expect(progress.filter(p => p.imported === 1)).toHaveLength(2)
        expect(errorsIn(progress)).toEqual([
            expect.stringMatching(
                /^"Report": The thread summary could not be set.*run the import again/
            ),
        ])
    })

    it('sets the snippet an earlier run left empty', async () => {
        const { progress, updates } = await importRecord(mailRecord(), {
            existing: EARLIER_ROW,
            threadSnippet: '',
        })
        expect(progress).toContainEqual({ skipped: 1 })
        expect(threadUpdates(updates)).toEqual([
            { name: 'mail_threads', id: 't_old', data: { snippet: 'statement' } },
        ])
    })

    it('keeps the message skipped when the thread cannot be read, and says so', async () => {
        const { progress } = await importRecord(mailRecord(), {
            existing: EARLIER_ROW,
            failThreadRead: true,
        })
        expect(progress).toContainEqual({ skipped: 1 })
        expect(errorsIn(progress)).toEqual([
            expect.stringMatching(
                /^"Report": The thread summary could not be checked.*run the import again/
            ),
        ])
    })

    it('leaves alone a snippet an earlier run set', async () => {
        const { updates } = await importRecord(mailRecord(), { existing: EARLIER_ROW })
        expect(threadUpdates(updates)).toEqual([])
    })
})
