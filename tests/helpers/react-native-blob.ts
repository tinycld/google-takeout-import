import { vi } from 'vitest'

// React Native's Blob and File take only strings and other Blobs as parts.
// Bytes in an ArrayBuffer or a typed array make them throw
// (react-native/Libraries/Blob/BlobManager.js). Node's Blob takes them, so a
// test of native upload code installs these to fail the way a phone does.
//
// They wrap Node's own classes rather than extend them: Node's FormData checks
// a value against the global Blob's prototype, and every Node Blob (the
// expo-file-system stub's File included) must still pass that check.

const NOT_SUPPORTED = "Creating blobs from 'ArrayBuffer' and 'ArrayBufferView' are not supported"

function hasBinaryPart(parts: unknown) {
    return (
        Array.isArray(parts) &&
        parts.some(part => part instanceof ArrayBuffer || ArrayBuffer.isView(part))
    )
}

function refusingBytes<T extends typeof Blob>(NodeClass: T): T {
    return new Proxy(NodeClass, {
        construct(target, args, newTarget) {
            if (hasBinaryPart(args[0])) throw new Error(NOT_SUPPORTED)
            return Reflect.construct(target, args, newTarget)
        },
    })
}

/** Replaces the global Blob and File with React Native's limits. Undo with vi.unstubAllGlobals(). */
export function useReactNativeBlob() {
    vi.stubGlobal('Blob', refusingBytes(globalThis.Blob))
    vi.stubGlobal('File', refusingBytes(globalThis.File))
}
