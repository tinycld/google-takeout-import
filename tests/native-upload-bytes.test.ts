// On iOS and Android the import uploads Drive files, mail attachments and
// inline images. React Native's Blob refuses bytes, so the inserter must not
// put them in a Blob: the native build writes them to a cache file and uploads
// that file, then deletes it. These tests run the native variant under a Blob
// that fails the way React Native's does.

import { File as ExpoFile } from 'expo-file-system'
import type PocketBase from 'pocketbase'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBatchInserter } from '~/tinycld/google-takeout-import/lib/takeout-import/batch-inserter'
import type {
    ImportProgress,
    MailThreadPlan,
    ParsedDriveFile,
    ParsedMailMessageRecord,
    ParsedRecord,
} from '~/tinycld/google-takeout-import/lib/takeout-import/types'
import { useReactNativeBlob } from './helpers/react-native-blob'

vi.mock(
    '~/tinycld/google-takeout-import/lib/takeout-import/upload-staging',
    () => import('~/tinycld/google-takeout-import/lib/takeout-import/upload-staging.native')
)

const bytes = (...values: number[]) => new Uint8Array(values).buffer

const driveFile: ParsedDriveFile = {
    recordType: 'drive_file',
    path: 'report.pdf',
    name: 'report.pdf',
    parentPath: '',
    mime_type: 'application/pdf',
    size: 3,
    bytes: bytes(1, 2, 3),
}

const thread: MailThreadPlan = {
    key: 'g1',
    subject: 'photos',
    messageCount: 1,
    latestDate: '2024-01-29T17:34:35.000Z',
    participants: [],
    folder: 'inbox',
    isRead: true,
    isStarred: false,
    labels: [],
    messageIds: ['<m1@x>'],
}

const mailRecord: ParsedMailMessageRecord = {
    recordType: 'mail_message',
    thread,
    isEarliest: true,
    message: {
        message_id: '<m1@x>',
        in_reply_to: '',
        sender_name: 'Ada',
        sender_email: 'ada@example.com',
        recipients_to: [],
        recipients_cc: [],
        date: '2024-01-29T17:34:35.000Z',
        subject: 'photos',
        snippet: 'see attached',
        body_html: '<p>see attached</p>',
        has_attachments: true,
        attachments: [
            { filename: 'a.jpg', mime_type: 'image/jpeg', bytes: bytes(4, 5) },
            { filename: 'a.jpg', mime_type: 'image/jpeg', bytes: bytes(6) },
        ],
        problems: [],
    },
}

interface SentPart {
    field: string
    name: string
    type: string
    bytes: number[]
    onDisk: boolean
    uri: string
}

function fakePb() {
    const sent: SentPart[] = []
    const record = async (formData: FormData) => {
        for (const [field, value] of formData.entries()) {
            if (!(value instanceof ExpoFile)) continue
            sent.push({
                field,
                name: value.name,
                type: value.type,
                bytes: [...new Uint8Array(await value.arrayBuffer())],
                onDisk: new ExpoFile(value.uri).exists,
                uri: value.uri,
            })
        }
    }
    const pb = {
        collection: (name: string) => ({
            getList: () => Promise.resolve({ items: [] }),
            getFirstListItem: () =>
                Promise.reject(Object.assign(new Error('not found'), { status: 404 })),
            create: async (payload: Record<string, unknown> | FormData) => {
                if (payload instanceof FormData) await record(payload)
                return { id: `${name}_new`, attachments: [] }
            },
            update: (id: string) => Promise.resolve({ id }),
        }),
        filter: (expr: string) => expr,
    } as unknown as PocketBase
    return { pb, sent }
}

async function importRecords(records: ParsedRecord[]) {
    const { pb, sent } = fakePb()
    const progress: Partial<ImportProgress>[] = []
    const inserter = createBatchInserter({
        pb,
        context: { userId: 'u1', mailboxId: 'mb1' },
        onProgress: (_service, update) => progress.push(update),
    })
    await inserter.insertRecords(records)
    return { sent, progress }
}

beforeEach(() => {
    useReactNativeBlob()
})

afterEach(() => {
    vi.unstubAllGlobals()
})

describe('native upload of imported bytes', () => {
    it('uploads a Drive file from a cache file and deletes it after', async () => {
        const { sent, progress } = await importRecords([driveFile])
        expect(progress).not.toContainEqual(expect.objectContaining({ errors: 1 }))
        expect(sent).toEqual([
            expect.objectContaining({
                field: 'file',
                name: 'report.pdf',
                type: 'application/pdf',
                bytes: [1, 2, 3],
                onDisk: true,
            }),
        ])
        expect(new ExpoFile(sent[0].uri).exists).toBe(false)
    })

    it('uploads mail attachments of one name from cache files and deletes them after', async () => {
        const { sent, progress } = await importRecords([mailRecord])
        expect(progress).not.toContainEqual(expect.objectContaining({ errors: 1 }))
        expect(sent).toEqual([
            expect.objectContaining({
                field: 'attachments',
                name: 'a.jpg',
                type: 'image/jpeg',
                bytes: [4, 5],
                onDisk: true,
            }),
            expect.objectContaining({
                field: 'attachments',
                name: 'a.jpg',
                type: 'image/jpeg',
                bytes: [6],
                onDisk: true,
            }),
        ])
        for (const part of sent) expect(new ExpoFile(part.uri).exists).toBe(false)
    })
})
