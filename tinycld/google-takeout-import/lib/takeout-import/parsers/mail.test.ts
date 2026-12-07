import { describe, expect, it } from 'vitest'
import type { MailThreadPlan, ParsedMailMessage } from '../types'
import { parseMailMessage, readMailHeaders, UNKNOWN_SENDER_EMAIL } from './mail'
import { MailPlanBuilder } from './mail-plan'
import { MboxSplitter } from './mbox-splitter'

// Build an mbox from complete raw messages (each already including its headers
// and body). A synthetic "From " envelope line is prepended per message.
function mbox(messages: string[]): Uint8Array {
    const text = messages.map(m => `From 1234567890@xxx\n${m}`).join('\n')
    return new TextEncoder().encode(text)
}

function rawMessages(messages: string[]): Uint8Array[] {
    const splitter = new MboxSplitter()
    return [...splitter.push(mbox(messages)), ...splitter.end()]
}

interface Thread {
    plan: MailThreadPlan
    messages: ParsedMailMessage[]
}

// Both passes of the real import: headers into a plan, then full parses.
function threads(messages: string[]): Thread[] {
    const raws = rawMessages(messages)
    const builder = new MailPlanBuilder()
    raws.forEach((raw, index) => {
        const headers = readMailHeaders(raw)
        if (headers) builder.add(index, headers)
    })
    const plan = builder.build()
    const byKey = new Map<string, Thread>()
    raws.forEach((raw, index) => {
        const planned = plan.lookup(index)
        const message = parseMailMessage(raw)
        if (!planned || !message) return
        const thread = byKey.get(planned.thread.key) ?? { plan: planned.thread, messages: [] }
        thread.messages.push(message)
        byKey.set(planned.thread.key, thread)
    })
    return [...byKey.values()]
}

function onlyThread(messages: string[]): Thread {
    const t = threads(messages)
    expect(t).toHaveLength(1)
    return t[0]
}

const HEADERS = [
    'X-GM-THRID: 1',
    'X-Gmail-Labels: Inbox',
    'Message-ID: <m1@example.com>',
    'From: sender@example.com',
    'To: rcpt@example.com',
    'Date: Wed, 01 Jan 2025 10:00:00 +0000',
]

function message(extraHeaders: string[], body: string): string {
    return [...HEADERS, ...extraHeaders, '', body].join('\n')
}

describe('parseMbox charset-aware decoding', () => {
    it('decodes a UTF-8 base64 encoded-word subject', () => {
        // "Café ☕" as UTF-8 base64
        const b64 = Buffer.from('Café ☕', 'utf-8').toString('base64')
        const t = onlyThread([
            message(
                [`Subject: =?UTF-8?B?${b64}?=`, 'Content-Type: text/plain; charset=utf-8'],
                'body'
            ),
        ])
        expect(t.messages[0].subject).toBe('Café ☕')
    })

    it('decodes a UTF-8 quoted-printable encoded-word subject', () => {
        // "naïve" — ï is C3 AF in UTF-8
        const t = onlyThread([
            message(
                ['Subject: =?UTF-8?Q?na=C3=AFve?=', 'Content-Type: text/plain; charset=utf-8'],
                'body'
            ),
        ])
        expect(t.messages[0].subject).toBe('naïve')
    })

    it('honors ISO-8859-1 charset in a quoted-printable subject (=E9 → é)', () => {
        const t = onlyThread([
            message(
                ['Subject: =?ISO-8859-1?Q?caf=E9?=', 'Content-Type: text/plain; charset=utf-8'],
                'body'
            ),
        ])
        expect(t.messages[0].subject).toBe('café')
    })

    it('decodes an encoded-word display name into sender_name', () => {
        const b64 = Buffer.from('Renée Dupont', 'utf-8').toString('base64')
        const t = onlyThread([
            message(
                [
                    `From: =?UTF-8?B?${b64}?= <renee@example.com>`,
                    'Content-Type: text/plain; charset=utf-8',
                ],
                'body'
            ),
        ])
        expect(t.messages[0].sender_name).toBe('Renée Dupont')
        expect(t.messages[0].sender_email).toBe('renee@example.com')
    })

    it('cleanly decodes a single-part text/plain quoted-printable body (=E2=80=99)', () => {
        // =E2=80=99 is the UTF-8 encoding of the right single quote (’).
        const t = onlyThread([
            message(
                [
                    'Subject: QP body',
                    'Content-Type: text/plain; charset=utf-8',
                    'Content-Transfer-Encoding: quoted-printable',
                ],
                'It=E2=80=99s working'
            ),
        ])
        expect(t.messages[0].body_html).toBe('<pre>It’s working</pre>')
        // No leaked quoted-printable artifacts in the HTML.
        expect(t.messages[0].body_html).not.toContain('=E2')
    })

    it('decodes a base64 UTF-8 body', () => {
        const b64 = Buffer.from('Grüße aus Köln', 'utf-8').toString('base64')
        const t = onlyThread([
            message(
                [
                    'Subject: b64 body',
                    'Content-Type: text/plain; charset=utf-8',
                    'Content-Transfer-Encoding: base64',
                ],
                b64
            ),
        ])
        expect(t.messages[0].body_html).toBe('<pre>Grüße aus Köln</pre>')
    })

    it('honors a per-part ISO-8859-1 charset in a multipart body', () => {
        const boundary = 'BOUND'
        const raw = [
            ...HEADERS,
            'Subject: multipart iso',
            `Content-Type: multipart/alternative; boundary="${boundary}"`,
            '',
            `--${boundary}`,
            'Content-Type: text/plain; charset=ISO-8859-1',
            'Content-Transfer-Encoding: quoted-printable',
            '',
            'Pr=E9nom',
            `--${boundary}--`,
        ].join('\n')
        const t = onlyThread([raw])
        // The é is recovered from the ISO-8859-1 part charset (=E9), not mojibake.
        expect(t.messages[0].body_html).toContain('Prénom')
        expect(t.messages[0].body_html.startsWith('<pre>')).toBe(true)
        expect(t.messages[0].body_html).not.toContain('=E9')
    })

    it('falls back to UTF-8 for an unknown charset label without throwing', () => {
        const t = onlyThread([
            message(
                [
                    'Subject: =?x-unknown-charset?Q?hello?=',
                    'Content-Type: text/plain; charset=x-unknown-charset',
                    'Content-Transfer-Encoding: quoted-printable',
                ],
                'plain body'
            ),
        ])
        // The encoded-word text is plain ASCII, so it survives the utf-8 fallback.
        expect(t.messages[0].subject).toBe('hello')
        expect(t.messages[0].body_html).toBe('<pre>plain body</pre>')
    })

    it('groups messages sharing a Gmail thread id into one thread', () => {
        const msgA = [
            'X-GM-THRID: 99',
            'X-Gmail-Labels: Inbox',
            'Message-ID: <a@example.com>',
            'From: a@example.com',
            'Date: Wed, 01 Jan 2025 10:00:00 +0000',
            'Subject: A',
            'Content-Type: text/plain; charset=utf-8',
            '',
            'first',
        ].join('\n')
        const msgB = [
            'X-GM-THRID: 99',
            'X-Gmail-Labels: Inbox',
            'Message-ID: <b@example.com>',
            'From: b@example.com',
            'Date: Wed, 01 Jan 2025 11:00:00 +0000',
            'Subject: B',
            'Content-Type: text/plain; charset=utf-8',
            '',
            'second',
        ].join('\n')
        const t = threads([msgA, msgB])
        expect(t).toHaveLength(1)
        expect(t[0].messages).toHaveLength(2)
    })
})

describe('mbox splitting', () => {
    it('ignores a body line that only contains "From " mid-line', () => {
        const t = threads([message([], 'Mail From someone')])
        expect(t).toHaveLength(1)
    })
})

describe('empty-body messages', () => {
    it('keeps a message that has headers and no body', () => {
        const headersOnly = [...HEADERS, 'Subject: test help'].join('\r\n')
        const t = threads([headersOnly, message(['X-GM-THRID: 2'], 'next')])
        expect(t).toHaveLength(2)
        const msg = t.flatMap(th => th.messages).find(m => m.subject === 'test help')
        expect(msg?.sender_email).toBe('sender@example.com')
    })
})

describe('sender addresses', () => {
    function sender(from: string) {
        const headers = HEADERS.map(h => (h.startsWith('From:') ? `From: ${from}` : h))
        return onlyThread([[...headers, '', 'body'].join('\n')]).messages[0]
    }

    it('keeps a bare address whole', () => {
        expect(sender('uskmodel@gmail.com')).toMatchObject({
            sender_name: '',
            sender_email: 'uskmodel@gmail.com',
        })
    })

    it('keeps a name-only From and uses the placeholder address', () => {
        expect(sender('Nathan Stitt')).toMatchObject({
            sender_name: 'Nathan Stitt',
            sender_email: UNKNOWN_SENDER_EMAIL,
        })
    })

    it('falls back to the Sender header when From has no address', () => {
        const headers = HEADERS.filter(h => !h.startsWith('From:'))
        const msg = onlyThread([
            [...headers, 'Sender: Bot <bot@example.com>', 'Return-Path: <>', '', 'body'].join('\n'),
        ]).messages[0]
        expect(msg).toMatchObject({ sender_name: 'Bot', sender_email: 'bot@example.com' })
    })

    it('uses the placeholder when no header has an address', () => {
        const headers = HEADERS.filter(h => !h.startsWith('From:'))
        const msg = onlyThread([[...headers, 'Return-Path: <>', '', 'body'].join('\n')]).messages[0]
        expect(msg).toMatchObject({ sender_name: '', sender_email: UNKNOWN_SENDER_EMAIL })
    })

    it('splits a quoted name from a bracketed address', () => {
        expect(sender('"Stitt, Nathan" <nathan@stitt.org>')).toMatchObject({
            sender_name: 'Stitt, Nathan',
            sender_email: 'nathan@stitt.org',
        })
    })

    it('splits an unquoted name from a bracketed address', () => {
        expect(sender('Nathan Stitt <nathan@stitt.org>')).toMatchObject({
            sender_name: 'Nathan Stitt',
            sender_email: 'nathan@stitt.org',
        })
    })
})

function parse(contentType: string, parts: string[]): ParsedMailMessage {
    const raw = [...HEADERS, 'Subject: parts', `Content-Type: ${contentType}`, '', ...parts].join(
        '\n'
    )
    const parsed = parseMailMessage(rawMessages([raw])[0])
    if (!parsed) throw new Error('message did not parse')
    return parsed
}

const PNG_BASE64 = btoa('\x89PNG fake image')

describe('multipart parts are never dropped silently', () => {
    it('keeps an inline image as an attachment with its Content-ID', () => {
        const msg = parse('multipart/related; boundary="B"', [
            '--B',
            'Content-Type: text/html; charset=utf-8',
            '',
            '<p>see <img src="cid:logo@x"></p>',
            '--B',
            'Content-Type: image/png; name="logo.png"',
            'Content-Disposition: inline; filename="logo.png"',
            'Content-ID: <logo@x>',
            'Content-Transfer-Encoding: base64',
            '',
            PNG_BASE64,
            '--B--',
        ])
        expect(msg.attachments).toHaveLength(1)
        expect(msg.attachments[0]).toMatchObject({
            filename: 'logo.png',
            mime_type: 'image/png',
            content_id: 'logo@x',
        })
        expect(msg.body_html).toContain('cid:logo@x')
        expect(msg.problems).toEqual([])
    })

    it('keeps an image part with no Content-Disposition as an attachment', () => {
        const msg = parse('multipart/mixed; boundary="B"', [
            '--B',
            'Content-Type: text/plain',
            '',
            'hello',
            '--B',
            'Content-Type: image/png; name="pic.png"',
            'Content-Transfer-Encoding: base64',
            '',
            PNG_BASE64,
            '--B--',
        ])
        expect(msg.attachments.map(a => a.filename)).toEqual(['pic.png'])
    })

    it('keeps a non-text part that is not marked as an attachment', () => {
        const msg = parse('multipart/alternative; boundary="B"', [
            '--B',
            'Content-Type: text/plain',
            '',
            'invite',
            '--B',
            'Content-Type: text/calendar; method=REQUEST',
            '',
            'BEGIN:VCALENDAR',
            'END:VCALENDAR',
            '--B--',
        ])
        expect(msg.body_html).toContain('invite')
        expect(msg.attachments).toHaveLength(1)
        expect(msg.attachments[0].mime_type).toBe('text/calendar')
    })

    it('keeps an attachment whose headers have no blank line after them', () => {
        const msg = parse('multipart/mixed; boundary="B"', [
            '--B',
            'Content-Type: text/plain',
            '',
            'body',
            '--B',
            'Content-Type: application/pdf; name="empty.pdf"',
            'Content-Disposition: attachment; filename="empty.pdf"',
            '--B--',
        ])
        expect(msg.attachments.map(a => a.filename)).toEqual(['empty.pdf'])
        expect(msg.attachments[0].bytes.byteLength).toBe(0)
    })

    it('keeps the text of a part that has no headers', () => {
        const msg = parse('multipart/mixed; boundary="B"', [
            'This is a multi-part message in MIME format.',
            '--B',
            'Content-Type: text/plain',
            '',
            'body',
            '--B',
            'text with no headers at all',
            '--B--',
            'epilogue',
        ])
        expect(msg.body_html).toContain('text with no headers at all')
        expect(msg.body_html).not.toContain('MIME format')
        expect(msg.body_html).not.toContain('epilogue')
    })

    it('joins every text part of a multipart/mixed message', () => {
        const msg = parse('multipart/mixed; boundary="B"', [
            '--B',
            'Content-Type: text/plain',
            '',
            'first part',
            '--B',
            'Content-Type: text/plain',
            '',
            'second part',
            '--B--',
        ])
        expect(msg.body_html).toContain('first part')
        expect(msg.body_html).toContain('second part')
    })

    it('keeps an HTML part when a later mixed part is plain text', () => {
        const msg = parse('multipart/mixed; boundary="B"', [
            '--B',
            'Content-Type: text/html',
            '',
            '<p>rich part</p>',
            '--B',
            'Content-Type: text/plain',
            '',
            'footer text',
            '--B--',
        ])
        expect(msg.body_html).toContain('<p>rich part</p>')
        expect(msg.body_html).toContain('footer text')
    })

    it('does not replace an earlier mixed HTML part with a nested one', () => {
        const msg = parse('multipart/mixed; boundary="OUT"', [
            '--OUT',
            'Content-Type: text/html',
            '',
            '<p>outer html</p>',
            '--OUT',
            'Content-Type: multipart/alternative; boundary="IN"',
            '',
            '--IN',
            'Content-Type: text/plain',
            '',
            'inner plain',
            '--IN',
            'Content-Type: text/html',
            '',
            '<p>inner html</p>',
            '--IN--',
            '--OUT--',
        ])
        expect(msg.body_html).toContain('outer html')
        expect(msg.body_html).toContain('inner html')
        expect(msg.body_html).not.toContain('inner plain')
    })

    it('shows the last HTML alternative, including a nested multipart one', () => {
        const msg = parse('multipart/alternative; boundary="OUT"', [
            '--OUT',
            'Content-Type: text/plain',
            '',
            'plain version',
            '--OUT',
            'Content-Type: text/html',
            '',
            '<p>simple html</p>',
            '--OUT',
            'Content-Type: multipart/related; boundary="IN"',
            '',
            '--IN',
            'Content-Type: text/html',
            '',
            '<p>rich html <img src="cid:a@x"></p>',
            '--IN',
            'Content-Type: image/png',
            'Content-ID: <a@x>',
            'Content-Transfer-Encoding: base64',
            '',
            PNG_BASE64,
            '--IN--',
            '--OUT--',
        ])
        expect(msg.body_html).toContain('rich html')
        expect(msg.body_html).not.toContain('simple html')
        expect(msg.body_html).not.toContain('plain version')
        expect(msg.attachments).toHaveLength(1)
    })

    it('uses the plain alternative when there is no HTML one', () => {
        const msg = parse('multipart/alternative; boundary="B"', [
            '--B',
            'Content-Type: text/plain',
            '',
            'only plain',
            '--B--',
        ])
        expect(msg.body_html).toContain('only plain')
    })

    it('reports the attachments over the mail attachment limit', () => {
        const attachments = Array.from({ length: 22 }, (_, i) => [
            '--B',
            `Content-Type: application/octet-stream; name="f${i}.bin"`,
            `Content-Disposition: attachment; filename="f${i}.bin"`,
            '',
            'x',
        ]).flat()
        const msg = parse('multipart/mixed; boundary="B"', [
            '--B',
            'Content-Type: text/plain',
            '',
            'body',
            ...attachments,
            '--B--',
        ])
        expect(msg.attachments).toHaveLength(20)
        expect(msg.problems).toHaveLength(2)
        expect(msg.problems[0]).toContain('f20.bin')
    })
})
