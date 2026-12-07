// How PocketBase names a stored upload: a port of normalizeName in
// tinycld/third_party/pocketbase/tools/filesystem/file.go. The stored name is
// `<clean name>_<10 random characters><clean extension>`; only the random
// part cannot be predicted, so a stored name can be matched to the name the
// file was sent with.

const MAX_NAME_BYTES = 300
const MAX_EXTENSION_LENGTH = 20
const MAX_BASE_LENGTH = 100
const MIN_BASE_LENGTH = 3
const RANDOM = '[a-z0-9]{10}'
const INVALID_EXTENSION_CHARS = /[^\w.*\-+=#]+/g
// Go's \W, like JavaScript's, is ASCII: any other letter splits words too.
const SNAKECASE_SPLIT = /[\W_]+/

const encoder = new TextEncoder()
const decoder = new TextDecoder()

interface CleanName {
    /** The snake_case base, before a short one is padded with random characters. */
    base: string
    /** The clean extension with its dot, or null when PocketBase guesses one from the content. */
    ext: string | null
}

// The extension from the second-to-last dot when there is one ("x.tar.gz").
function extractExtension(name: string): string {
    const primary = name.lastIndexOf('.')
    if (primary === -1) return ''
    const secondary = name.lastIndexOf('.', primary - 1)
    return name.slice(secondary >= 0 ? secondary : primary)
}

function trimDots(value: string): string {
    return value.replace(/^\.+|\.+$/g, '')
}

const isUpper = (c: string) => c >= 'A' && c <= 'Z'

function snakecase(value: string): string {
    const words = value.split(SNAKECASE_SPLIT).filter(Boolean)
    const parts = words.map(word =>
        [...word]
            .map((c, i) => (isUpper(c) && i > 0 && !isUpper(word[i - 1]) ? `_${c}` : c))
            .join('')
    )
    return parts.join('_').toLowerCase()
}

function cleanName(filename: string): CleanName {
    // The cut counts bytes and keeps the end; a character it splits decodes
    // as U+FFFD, a non-word character, as the split bytes are in Go.
    const bytes = encoder.encode(filename)
    const name =
        bytes.length > MAX_NAME_BYTES
            ? decoder.decode(bytes.subarray(bytes.length - MAX_NAME_BYTES))
            : filename

    const originalExt = extractExtension(name)
    let ext: string | null = `.${trimDots(originalExt.replace(INVALID_EXTENSION_CHARS, ''))}`
    if (ext === '.') ext = null
    else if (ext.length > MAX_EXTENSION_LENGTH) {
        ext = `.${trimDots(ext.slice(-MAX_EXTENSION_LENGTH))}`
    }

    const base = snakecase(trimDots(name.slice(0, name.length - originalExt.length)))
    return { base: base.length > MAX_BASE_LENGTH ? base.slice(0, MAX_BASE_LENGTH) : base, ext }
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** True when PocketBase would store a file sent as `filename` under `storedName`. */
export function isStoredAs(filename: string, storedName: string): boolean {
    const { base, ext } = cleanName(filename)
    const basePart = escapeRegExp(base) + (base.length < MIN_BASE_LENGTH ? RANDOM : '')
    // An extension PocketBase guessed from the content can be any clean one.
    const extPart = ext === null ? '(\\.[\\w.*\\-+=#]*)?' : escapeRegExp(ext)
    return new RegExp(`^${basePart}_${RANDOM}${extPart}$`).test(storedName)
}

/** True when PocketBase stores the two names alike, so their stored files look the same. */
export function sameStoredName(a: string, b: string): boolean {
    const nameA = cleanName(a)
    const nameB = cleanName(b)
    return nameA.base === nameB.base && nameA.ext === nameB.ext
}
