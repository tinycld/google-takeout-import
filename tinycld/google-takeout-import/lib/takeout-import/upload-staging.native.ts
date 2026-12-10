import { uploadFileFromUri } from '@tinycld/core/lib/upload-file.native'
import { Directory, File, FileMode, Paths } from 'expo-file-system'
import type { UploadStaging } from './upload-staging'

export type { UploadStaging } from './upload-staging'

// React Native's Blob throws on bytes, so each part is a cache file that the
// native uploader streams from disk (core/lib/native-upload.native.ts). The
// files of one upload share a directory, created on first use, and are named
// by position: two attachments can have the same name. The part carries the
// real name and type.
export function createUploadStaging(): UploadStaging {
    let directory: Directory | null = null
    let count = 0

    function staging(): Directory {
        if (!directory) {
            directory = new Directory(
                Paths.cache,
                `takeout-upload-${Date.now()}-${Math.random().toString(16).slice(2)}`
            )
            directory.create({ intermediates: true, idempotent: true })
        }
        return directory
    }

    return {
        file(bytes, name, type) {
            const target = new File(staging(), String(count++))
            target.create()
            const handle = target.open(FileMode.ReadWrite)
            try {
                handle.writeBytesSync(new Uint8Array(bytes))
            } finally {
                handle.close()
            }
            return uploadFileFromUri(target.uri, name, type)
        },
        remove() {
            if (directory?.exists) directory.delete()
            directory = null
        },
    }
}
