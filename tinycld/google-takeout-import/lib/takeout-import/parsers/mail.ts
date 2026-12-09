import type { ParsedAttachment, ParsedMailMessage } from '../types'

// ── Byte → string decode layer ──────────────────────────────────────────────
//
// Mail bodies and RFC 2047 encoded-words carry an explicit charset. The old
// code decoded everything as Latin-1 (`atob`/`String.fromCharCode`) and threw
// the charset away, mangling any non-ASCII text. These helpers decode the raw
// transport bytes with the declared charset instead.

/** Decode raw bytes with the given charset label, falling back to UTF-8. */
export function decodeBytesToString(bytes: Uint8Array, charset?: string): string {
    const label = (charset || 'utf-8').trim().toLowerCase()
    try {
        return new TextDecoder(label).decode(bytes)
    } catch {
        // TextDecoder throws RangeError on unknown labels — fall back to UTF-8.
        return new TextDecoder('utf-8').decode(bytes)
    }
}

/** Decode a base64 string to raw bytes (transport-decode only, no charset). */
export function decodeBase64ToBytes(base64: string): Uint8Array {
    const cleaned = base64.replace(/\s/g, '')
    const binary = atob(cleaned)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i)
    }
    return bytes
}

/**
 * Attachment path: transport-decode to raw bytes, never charset-decoded.
 * Attachments are usually base64, but quoted-printable and unencoded 7bit/8bit
 * parts are legal and must not be treated as corrupt base64.
 */
function decodeAttachmentBytes(body: string, encoding: string): ArrayBuffer {
    const lower = encoding.toLowerCase().trim()
    if (lower === 'base64') return decodeBase64ToBytes(body.trim()).buffer as ArrayBuffer
    if (lower === 'quoted-printable')
        return decodeQuotedPrintableToBytes(body).buffer as ArrayBuffer
    return new TextEncoder().encode(body).buffer as ArrayBuffer
}

/** Decode quoted-printable transport to raw bytes (soft breaks stripped). */
export function decodeQuotedPrintableToBytes(text: string): Uint8Array {
    const stripped = text.replace(/=\r?\n/g, '')
    const bytes: number[] = []
    for (let i = 0; i < stripped.length; i++) {
        const ch = stripped[i]
        if (ch === '=' && i + 2 < stripped.length) {
            const hex = stripped.slice(i + 1, i + 3)
            if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
                bytes.push(Number.parseInt(hex, 16))
                i += 2
                continue
            }
        }
        bytes.push(ch.charCodeAt(0) & 0xff)
    }
    return new Uint8Array(bytes)
}

/** Pull the charset out of a Content-Type header value. */
export function extractCharset(contentType: string): string | undefined {
    const match = contentType.match(/charset="?([^";\s]+)"?/i)
    return match?.[1]
}

/** Path test used by the extractor to route mbox entries to the mail parser. */
export function isMboxPath(path: string): boolean {
    return path.includes('Mail/') && path.endsWith('.mbox')
}

const NEWLINE = 10
const messageDecoder = new TextDecoder('utf-8')

export interface MailAddress {
    name: string
    email: string
}

/** What the plan pass needs from a message: its headers, never its body. */
export interface MailHeaderInfo {
    gmailThreadId: string
    messageId: string
    date: string
    subject: string
    labels: string[]
    participants: MailAddress[]
}

// End of the header block in raw bytes: the first blank line ("\n\n" or
// "\n\r\n"), or the whole message when it has no body.
function headerByteEnd(raw: Uint8Array) {
    for (let nl = raw.indexOf(NEWLINE); nl !== -1; nl = raw.indexOf(NEWLINE, nl + 1)) {
        if (raw[nl + 1] === NEWLINE) return nl
        if (raw[nl + 1] === 13 && raw[nl + 2] === NEWLINE) return nl
    }
    return raw.length
}

interface RawParts {
    headers: Record<string, string>
    body: string
}

// Each message is decoded on its own, as UTF-8. That is lossless for
// quoted-printable / base64 payloads (7-bit ASCII transport, so the declared
// charset is recovered downstream by `decodeTextPart`). A raw 8-bit body with
// a non-UTF-8 charset and no transfer encoding stays lossy; those are rare in
// Gmail exports.
function splitRawMessage(raw: string): RawParts | null {
    // Skip the "From " line
    const firstNewline = raw.indexOf('\n')
    if (firstNewline === -1) return null

    const messageContent = raw.slice(firstNewline + 1)

    // Split headers from body at the first blank line. A message with an empty
    // body has none once the mbox chunk is trimmed — it is all headers.
    const headerEnd = messageContent.search(/\n\r?\n/)
    const headerBlock = headerEnd === -1 ? messageContent : messageContent.slice(0, headerEnd)
    const body = headerEnd === -1 ? '' : messageContent.slice(headerEnd).replace(/^\n\r?\n/, '')
    return { headers: parseHeaders(headerBlock), body }
}

function isoDate(dateHeader: string) {
    try {
        return new Date(dateHeader).toISOString()
    } catch {
        return new Date().toISOString()
    }
}

/** Header-only parse of one raw mbox message; null when it has no headers. */
export function readMailHeaders(raw: Uint8Array): MailHeaderInfo | null {
    const parts = splitRawMessage(messageDecoder.decode(raw.subarray(0, headerByteEnd(raw))).trim())
    if (!parts) return null
    const { headers } = parts
    return {
        gmailThreadId: headers['x-gm-thrid'] || '',
        messageId: headers['message-id'] || '',
        date: isoDate(headers.date || ''),
        subject: decodeHeaderValue(headers.subject || ''),
        labels: parseGmailLabels(headers['x-gmail-labels'] || ''),
        participants: [
            senderAddress(headers),
            ...parseAddressList(headers.to || ''),
            ...parseAddressList(headers.cc || ''),
        ],
    }
}

/** Full parse of one raw mbox message; null when it has no headers. */
export function parseMailMessage(raw: Uint8Array): ParsedMailMessage | null {
    const parts = splitRawMessage(messageDecoder.decode(raw).trim())
    if (!parts) return null
    const { headers, body } = parts

    const from = senderAddress(headers)
    const {
        html,
        attachments: parsedAttachments,
        problems: partProblems,
    } = parsePart(headers, body)
    const { attachments, problems: limitProblems } = fitAttachmentLimits(parsedAttachments)
    const problems = [...partProblems, ...limitProblems]

    return {
        message_id: headers['message-id'] || '',
        in_reply_to: headers['in-reply-to'] || '',
        sender_name: from.name,
        sender_email: from.email,
        recipients_to: parseAddressList(headers.to || ''),
        recipients_cc: parseAddressList(headers.cc || ''),
        date: isoDate(headers.date || ''),
        subject: decodeHeaderValue(headers.subject || ''),
        snippet: stripHtml(html).slice(0, 300),
        body_html: html,
        has_attachments: attachments.length > 0,
        attachments,
        problems,
    }
}

// mail_messages requires a sender address, but Gmail keeps messages that have
// none: app notifications sent with no From header, and Apple Mail notes whose
// From is only a name. Fall back through the other sender headers, then to a
// reserved .invalid address so the message still imports.
export const UNKNOWN_SENDER_EMAIL = 'unknown-sender@invalid'

function senderAddress(headers: Record<string, string>): MailAddress {
    const from = parseEmailAddress(headers.from || '')
    if (from.email) return from
    for (const key of ['sender', 'reply-to', 'return-path']) {
        const fallback = parseEmailAddress(headers[key] || '')
        if (fallback.email) return { name: from.name || fallback.name, email: fallback.email }
    }
    return { name: from.name, email: UNKNOWN_SENDER_EMAIL }
}

function parseHeaders(block: string): Record<string, string> {
    const headers: Record<string, string> = {}
    // Unfold continuation lines
    const unfolded = block.replace(/\r?\n[ \t]+/g, ' ')
    const lines = unfolded.split(/\r?\n/)

    for (const line of lines) {
        const colonIdx = line.indexOf(':')
        if (colonIdx === -1) continue
        const key = line.slice(0, colonIdx).trim().toLowerCase()
        const value = line.slice(colonIdx + 1).trim()
        headers[key] = value
    }

    return headers
}

function parseGmailLabels(labelsStr: string): string[] {
    if (!labelsStr) return []
    return labelsStr
        .split(',')
        .map(l => l.trim())
        .filter(Boolean)
}

function parseEmailAddress(raw: string): { name: string; email: string } {
    const decoded = decodeHeaderValue(raw).trim()
    // "Name" <email@example.com> — the name is only what precedes the brackets.
    // A bare email@example.com has no name; a bare value with no "@" is only a
    // name, never an address.
    const bracketed = decoded.match(/^(.*?)<([^<>]+)>$/)
    if (bracketed) {
        const name = bracketed[1].trim().replace(/^"(.*)"$/, '$1')
        return { name, email: bracketed[2].trim() }
    }
    if (!decoded.includes('@')) return { name: decoded.replace(/^"(.*)"$/, '$1'), email: '' }
    return { name: '', email: decoded }
}

function parseAddressList(raw: string): { name: string; email: string }[] {
    if (!raw.trim()) return []
    const decoded = decodeHeaderValue(raw)
    // Split on commas that are not inside angle brackets
    const parts = decoded.split(/,(?![^<]*>)/)
    return parts.map(p => parseEmailAddress(p.trim())).filter(a => a.email)
}

function decodeHeaderValue(value: string): string {
    // Decode RFC 2047 encoded words: =?charset?encoding?text?=
    return value.replace(
        /=\?([^?]+)\?(Q|B)\?([^?]*)\?=/gi,
        (_match, charset: string, encoding: string, text: string) => {
            if (encoding.toUpperCase() === 'B') {
                try {
                    return decodeBytesToString(decodeBase64ToBytes(text), charset)
                } catch {
                    return text
                }
            }
            // Quoted-printable: underscore represents a space in encoded-words.
            const bytes = decodeQuotedPrintableToBytes(text.replace(/_/g, ' '))
            return decodeBytesToString(bytes, charset)
        }
    )
}

// How a part's content is shown: as HTML, as plain text wrapped in <pre>, or
// not at all (a part that became an attachment).
type BodyKind = 'html' | 'plain' | 'none'

interface BodyResult {
    html: string
    kind: BodyKind
    attachments: ParsedAttachment[]
    /** Parts that could not be imported; the message itself still imports. */
    problems: string[]
}

// A part with no Content-Type is text/plain (RFC 2045). Only these types are
// shown as the body; every other part is kept as an attachment, so an inline
// image, a calendar invite or a forwarded message is never dropped. The one
// exception is another rendering of the body in an alternative
// (isOtherRendering).
function isBodyType(mimeType: string): boolean {
    return mimeType === '' || mimeType === 'text/plain' || mimeType === 'text/html'
}

/** Parse one MIME entity: the message itself or one part of a multipart. */
function parsePart(headers: Record<string, string>, body: string): BodyResult {
    const contentType = headers['content-type'] || ''
    const mimeType = contentType.split(';')[0].trim().toLowerCase()
    const encoding = headers['content-transfer-encoding'] || ''
    const disposition = (headers['content-disposition'] || '').trim().toLowerCase()

    if (mimeType.startsWith('multipart/')) return parseMultipart(body, contentType)

    if (disposition.startsWith('attachment') || !isBodyType(mimeType)) {
        return attachmentPart(headers, body, mimeType, encoding)
    }

    const decoded = decodeTextPart(body, encoding, extractCharset(contentType))
    if (mimeType === 'text/html') {
        return { html: decoded, kind: 'html', attachments: [], problems: [] }
    }
    // Wrap the decoded text so it is never discarded (the old code threw it
    // away and fell back to the raw body, which leaked quoted-printable).
    return {
        html: `<pre>${escapeHtml(decoded)}</pre>`,
        kind: 'plain',
        attachments: [],
        problems: [],
    }
}

function attachmentPart(
    headers: Record<string, string>,
    body: string,
    mimeType: string,
    encoding: string
): BodyResult {
    const filenameMatch =
        (headers['content-disposition'] || '').match(/filename="?([^";\n]+)"?/i) ||
        (headers['content-type'] || '').match(/name="?([^";\n]+)"?/i)
    const filename = decodeHeaderValue(filenameMatch?.[1]?.trim() || '') || 'attachment'
    const contentId = normalizeContentId(headers['content-id'] || '')
    const result: BodyResult = { html: '', kind: 'none', attachments: [], problems: [] }
    try {
        result.attachments.push({
            filename,
            mime_type: mimeType || 'application/octet-stream',
            bytes: decodeAttachmentBytes(body, encoding),
            ...(contentId ? { content_id: contentId } : {}),
        })
    } catch {
        result.problems.push(`Attachment "${filename}" could not be decoded`)
    }
    return result
}

// The form of mail's cid_map keys: no angle brackets, no "cid:", lowercase.
function normalizeContentId(value: string): string {
    return value.trim().toLowerCase().replace(/^cid:/, '').replace(/^<|>$/g, '')
}

// A header line is a field name (printable, no space or colon) and a colon.
const HEADER_LINE = /^[!-9;-~]+:/

/**
 * Split one multipart segment into headers and body. The headers end at the
 * first blank line or at the first line that is not a header, so a part with
 * no blank line (an empty attachment) or with no headers keeps its content.
 */
function splitPart(segment: string): RawParts {
    // The rest of the boundary line, and the line break that belongs to the
    // next boundary, are not part of the content.
    const lines = segment
        .replace(/^[ \t]*\r?\n/, '')
        .replace(/\r?\n$/, '')
        .split('\n')
    let headerLines = 0
    while (headerLines < lines.length) {
        const line = lines[headerLines].replace(/\r$/, '')
        if (line === '') {
            return {
                headers: parseHeaders(lines.slice(0, headerLines).join('\n')),
                body: lines.slice(headerLines + 1).join('\n'),
            }
        }
        const continues = headerLines > 0 && /^[ \t]/.test(line)
        if (!HEADER_LINE.test(line) && !continues) break
        headerLines++
    }
    return {
        headers: parseHeaders(lines.slice(0, headerLines).join('\n')),
        body: lines.slice(headerLines).join('\n'),
    }
}

// The limits of mail_messages.attachments. A message over them fails to
// import as a whole, so the extra attachments are reported and left out.
export const MAX_MAIL_ATTACHMENTS = 20
const MAX_MAIL_ATTACHMENT_BYTES = 25 * 1024 * 1024

function fitAttachmentLimits(parsed: ParsedAttachment[]) {
    const attachments: ParsedAttachment[] = []
    const problems: string[] = []
    for (const attachment of parsed) {
        if (attachment.bytes.byteLength > MAX_MAIL_ATTACHMENT_BYTES) {
            problems.push(`Attachment "${attachment.filename}" is larger than 25 MB`)
        } else if (attachments.length >= MAX_MAIL_ATTACHMENTS) {
            problems.push(
                `Attachment "${attachment.filename}" is over the limit of ${MAX_MAIL_ATTACHMENTS} attachments`
            )
        } else {
            attachments.push(attachment)
        }
    }
    return { attachments, problems }
}

function parseMultipart(body: string, contentType: string): BodyResult {
    const boundaryMatch = contentType.match(/boundary="?([^";\s]+)"?/i)
    if (!boundaryMatch) {
        return {
            html: `<pre>${escapeHtml(body)}</pre>`,
            kind: 'plain',
            attachments: [],
            problems: ['The body has no MIME boundary, so it was imported as raw text'],
        }
    }

    const isAlternative = /^multipart\/alternative\b/i.test(contentType.trim())
    const results: BodyResult[] = []
    // The text before the first boundary is a preamble for non-MIME readers,
    // and the text after the closing boundary ("--boundary--") is an epilogue.
    for (const segment of body.split(`--${boundaryMatch[1]}`).slice(1)) {
        if (segment.startsWith('--')) break
        const part = splitPart(segment)
        if (isAlternative && isOtherRendering(part.headers)) continue
        results.push(parsePart(part.headers, part.body))
    }

    const attachments = results.flatMap(r => r.attachments)
    const problems = results.flatMap(r => r.problems)
    if (isAlternative) {
        // Alternatives are one content in several forms, in order of
        // preference: show the last HTML one, else the last plain one.
        const lastFirst = [...results].reverse()
        const chosen =
            lastFirst.find(r => r.kind === 'html') ?? lastFirst.find(r => r.kind === 'plain')
        return { html: chosen?.html ?? '', kind: chosen?.kind ?? 'none', attachments, problems }
    }

    // multipart/mixed, related and the rest: every shown part is content.
    const shown = results.filter(r => r.kind !== 'none')
    return {
        html: shown.map(r => r.html).join('\n'),
        kind: combinedKind(shown),
        attachments,
        problems,
    }
}

// In an alternative, a text part that is not a body type is the same content
// for another reader (text/x-amp-html, text/watch-html), so it is not kept as
// an attachment. A calendar invite is the event itself, not a copy of the
// body, and a part marked as an attachment was sent as a file: both are kept.
function isOtherRendering(headers: Record<string, string>): boolean {
    const mimeType = (headers['content-type'] || '').split(';')[0].trim().toLowerCase()
    const disposition = (headers['content-disposition'] || '').trim().toLowerCase()
    if (!mimeType.startsWith('text/') || isBodyType(mimeType)) return false
    if (mimeType === 'text/calendar') return false
    return !disposition.startsWith('attachment')
}

function combinedKind(shown: BodyResult[]): BodyKind {
    if (shown.some(r => r.kind === 'html')) return 'html'
    return shown.length > 0 ? 'plain' : 'none'
}

/** Transport-decode a text part, then charset-decode the resulting bytes. */
function decodeTextPart(text: string, encoding: string, charset?: string): string {
    const lower = encoding.toLowerCase().trim()

    if (lower === 'base64') {
        try {
            return decodeBytesToString(decodeBase64ToBytes(text), charset)
        } catch {
            return text
        }
    }

    if (lower === 'quoted-printable') {
        return decodeBytesToString(decodeQuotedPrintableToBytes(text), charset)
    }

    // 7bit / 8bit / none: the text was produced by the top-level mbox UTF-8
    // decode. Re-encode through the declared charset only when it differs, so
    // an explicit ISO-8859-1 part isn't forced through UTF-8 twice.
    if (charset && charset.trim().toLowerCase() !== 'utf-8') {
        const bytes = new Uint8Array(text.length)
        for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff
        return decodeBytesToString(bytes, charset)
    }

    return text
}

// The content of these elements is never visible text. Removing only their
// tags left the CSS and the document title at the start of the snippet.
const INVISIBLE_ELEMENTS = /<(head|title|style|script)\b[^>]*>[\s\S]*?<\/\1\s*>/gi
const HTML_COMMENT = /<!--[\s\S]*?-->/g
const HTML_ENTITY = /&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi
const NAMED_ENTITIES: Record<string, string> = {
    nbsp: ' ',
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
}

// One pass, so a decoded entity is never decoded again: replacing &amp; and
// then &lt; turned the text "&amp;lt;" into "<" instead of "&lt;".
function decodeHtmlEntities(text: string): string {
    return text.replace(HTML_ENTITY, (entity, name: string) => {
        if (name[0] !== '#') return NAMED_ENTITIES[name.toLowerCase()] ?? entity
        const isHex = name[1] === 'x' || name[1] === 'X'
        const code = Number.parseInt(name.slice(isHex ? 2 : 1), isHex ? 16 : 10)
        return code <= 0x10ffff ? String.fromCodePoint(code) : entity
    })
}

function stripHtml(html: string): string {
    const text = html
        .replace(HTML_COMMENT, ' ')
        .replace(INVISIBLE_ELEMENTS, ' ')
        .replace(/<[^>]*>/g, ' ')
    return decodeHtmlEntities(text).replace(/\s+/g, ' ').trim()
}

function escapeHtml(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
