import type { UploadFile } from '@tinycld/core/lib/upload-file-types'

/**
 * Turns bytes the import has read into upload parts. On web a part is a
 * browser `File` made from the bytes. React Native's Blob refuses bytes, so
 * upload-staging.native.ts writes them to a cache file instead, which
 * `remove()` deletes. Call `remove()` once the upload has settled, retries
 * included.
 */
export interface UploadStaging {
    file(bytes: ArrayBuffer, name: string, type: string): UploadFile
    remove(): void
}

export function createUploadStaging(): UploadStaging {
    return {
        file: (bytes, name, type) => new File([bytes], name, { type }),
        remove: () => {},
    }
}
