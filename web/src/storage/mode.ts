export type StorageMode = 'local' | 'api'

let mode: StorageMode = 'local'

export const getStorageMode = () => mode
export const setStorageMode = (m: StorageMode) => {
  mode = m
}

/** Local/sample books always use client hash ids (`bk_...`); cloud books use server UUIDs. */
export const isLocalBookId = (id: string) => id.startsWith('bk_')
