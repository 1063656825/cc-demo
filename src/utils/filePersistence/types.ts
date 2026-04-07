// File persistence types
export const DEFAULT_UPLOAD_CONCURRENCY = 5
export const FILE_COUNT_LIMIT = 100
export const OUTPUTS_SUBDIR = '.outputs'

export type FailedPersistence = {
  path: string
  error: string
}

export type PersistedFile = {
  path: string
  fileId: string
}

export type FilesPersistedEventData = {
  fileCount: number
  failedCount: number
  durationMs: number
}

export type TurnStartTime = number
