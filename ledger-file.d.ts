// EG-15: Local append-only ledger file adapter declarations.
// Optional Node-only entry point (`open-evidence-graph/ledger-file`).

import type {
  HistoryEventInput,
  HistoryLedger,
  HistoryLedgerOptions,
  HistorySnapshot,
} from './index.js'

export const LEDGER_FILE_FORMAT: 'open-evidence-graph/ledger-file@1'

export type CreateLedgerFileOptions = HistoryLedgerOptions & {
  /** Maximum time to wait for the exclusive writer lock, in milliseconds. Default 5000. */
  readonly lockTimeoutMs?: number | undefined
}

export type OpenLedgerFileOptions = {
  /** Default lock wait timeout for appends through this handle, in milliseconds. Default 5000. */
  readonly lockTimeoutMs?: number | undefined
}

export type LedgerAppendOptions = {
  /** Optimistic concurrency guard: must equal the current head sequence on disk. */
  readonly expectedSequence?: number | undefined
  /**
   * Idempotency key. Re-sending the same commitId with identical event content
   * returns the existing commit without appending; reusing a commitId with
   * different content throws `commit conflict`.
   */
  readonly commitId?: string | undefined
  /** Maximum time to wait for the exclusive writer lock, in milliseconds. */
  readonly lockTimeoutMs?: number | undefined
}

export type LedgerFileState = {
  readonly format: 'open-evidence-graph/ledger-file@1'
  readonly sequence: number
  readonly revision: number
  readonly recordCount: number
  readonly byteLength: number
  readonly headHash: string
  readonly ledger: HistoryLedger
}

export type LedgerCommitResult = {
  /** `true` when a new record was written and fsynced; `false` on an idempotent duplicate. */
  readonly committed: boolean
  /** `true` when `commitId` already existed with identical content. */
  readonly duplicate: boolean
  /** Monotonic sequence number of this commit record. */
  readonly sequence: number
  /** Head sequence of the file after this call. */
  readonly headSequence: number
  /** First ledger revision introduced by this commit. */
  readonly fromRevision: number
  /** Last ledger revision introduced by this commit. */
  readonly toRevision: number
  /** Head revision of the ledger after this call. */
  readonly headRevision: number
  /** SHA-256 hex checksum/hash of this commit record. */
  readonly hash: string
  /** SHA-256 hex hash of the immediately preceding record. */
  readonly previousHash: string
  /** Total frame byte length on disk for this record. */
  readonly byteLength: number
  /** Commit ID recorded on this commit, or `null`. */
  readonly commitId: string | null
  /** Frozen `HistoryLedger` as of `headSequence`. */
  readonly ledger: HistoryLedger
}

export type LedgerRecordInfo = {
  readonly sequence: number
  readonly kind: 'baseline' | 'commit'
  readonly offset: number
  readonly byteLength: number
  readonly payloadLength: number
  readonly checksum: string
  readonly previousHash: string
  readonly commitId: string | null
  readonly fromRevision: number
  readonly toRevision: number
}

export type LedgerFileVerification = {
  readonly ok: true
  readonly recordCount: number
  readonly headSequence: number
  readonly headRevision: number
  readonly headHash: string
  /** Number of prefixes (0..headSequence) verified against from-scratch recomputation. */
  readonly prefixesChecked: number
  /** Number of `(revision, knownAt)` views verified by `verifyHistoryLedger`. */
  readonly viewsChecked: number
}

export type LedgerCorruptReason =
  | 'emptyFile'
  | 'invalidHeader'
  | 'sequenceMismatch'
  | 'checksumMismatch'
  | 'hashChainMismatch'
  | 'invalidPayload'
  | 'invalidReplay'
  | 'tornBaseline'

export type LedgerFileInspectionOk = {
  readonly status: 'ok'
  readonly format: 'open-evidence-graph/ledger-file@1'
  readonly recordCount: number
  readonly sequence: number
  readonly revision: number
  readonly validBytes: number
  readonly totalBytes: number
  readonly droppedBytes: 0
  readonly headHash: string
  readonly locked: boolean
  readonly lockStale: boolean | null
}

export type LedgerFileInspectionTornTail = {
  readonly status: 'tornTail'
  readonly format: 'open-evidence-graph/ledger-file@1'
  readonly recordCount: number
  readonly sequence: number
  readonly revision: number
  readonly validBytes: number
  readonly totalBytes: number
  readonly droppedBytes: number
  readonly droppedOffset: number
  readonly headHash: string
  readonly locked: boolean
  readonly lockStale: boolean | null
}

export type LedgerFileInspectionCorrupt = {
  readonly status: 'corrupt'
  readonly format: null
  readonly recordCount: number
  readonly sequence: number | null
  readonly revision: number | null
  readonly validBytes: number
  readonly totalBytes: number
  readonly droppedBytes: 0
  readonly corruptOffset: number
  readonly reason: LedgerCorruptReason
  readonly headHash: string | null
  readonly locked: boolean
  readonly lockStale: boolean | null
}

export type LedgerFileInspection =
  | LedgerFileInspectionOk
  | LedgerFileInspectionTornTail
  | LedgerFileInspectionCorrupt

export type RecoverLedgerFileOptions = {
  /**
   * `'truncate'` (default): acquires the writer lock, truncates the torn final
   * record back to the last intact record, and fsyncs.
   * `'ignore'`: read-only; ignores the torn final record without changing disk.
   */
  readonly mode?: 'truncate' | 'ignore' | undefined
  /** Clear a verified stale writer lock before truncating. Default `false`. */
  readonly breakStaleLock?: boolean | undefined
  /** Age threshold in milliseconds for clearing an empty/unreadable lock file. Default 30000. */
  readonly staleAfterMs?: number | undefined
  /** Maximum time to wait for the exclusive writer lock, in milliseconds. Default 5000. */
  readonly lockTimeoutMs?: number | undefined
}

export type LedgerRecoveryResult = {
  readonly recovered: boolean
  readonly mode: 'truncate' | 'ignore'
  readonly sequence: number
  readonly revision: number
  readonly validBytes: number
  readonly droppedBytes: number
  readonly droppedOffset: number | null
  readonly headHash: string
  readonly staleLockCleared: boolean
  readonly ledger: HistoryLedger
}

export type ClearStaleLockOptions = {
  /** Age threshold in milliseconds for clearing an empty/unreadable lock file. Default 30000. */
  readonly staleAfterMs?: number | undefined
  /**
   * Explicit recovery for a stale `<realPath>.lock.recover` file left by a
   * crashed cleaner (refuses with `lock active` if its PID appears alive).
   * Pass only after confirming no cleaner is running: concurrent use can lose
   * an acknowledged commit, so never pass it from automatic start-up code.
   * Default `false`.
   */
  readonly clearRecoveryLock?: boolean | undefined
  /**
   * Force removal of `<realPath>.lock` and any `<realPath>.lock.recover` even
   * when the recorded PID appears alive (e.g. OS PID recycling). Safe only when
   * no writer or cleaner is running. Default `false`.
   */
  readonly force?: boolean | undefined
}

export type ClearStaleLockResult = {
  readonly cleared: boolean
  readonly reason: 'notLocked' | 'deadProcess' | 'expired' | 'forced'
  readonly pid: number | null
}

export type LedgerFileHandle = {
  /** Read and verify all records from disk and return the reconstructed ledger. */
  readonly load: () => Promise<LedgerFileState>
  /**
   * Atomically append one or more history events. Resolves symlinks to the
   * canonical file path, refuses hard-linked ledger files (`invalid path`),
   * acquires the exclusive writer lock, checks `commitId` idempotency (calling
   * `fsync` before acknowledging duplicates) and `expectedSequence`, re-checks
   * lock ownership, writes the chained record, calls `fsync`, unlocks, and
   * acknowledges.
   */
  readonly append: (
    events: readonly HistoryEventInput[],
    options?: LedgerAppendOptions | undefined,
  ) => Promise<LedgerCommitResult>
  /**
   * Replay records `0..maxSequence` from disk and return the reconstructed
   * snapshot and ledger state for that prefix.
   */
  readonly replayPrefix: (maxSequence: number) => Promise<LedgerFileState>
  /** Return verified framing and chain metadata for every record in the file. */
  readonly readRecords: () => Promise<readonly LedgerRecordInfo[]>
  /**
   * Verify on-disk frame integrity (headers, SHA-256 checksums, hash chain,
   * sequences, and schemas), run an internal self-consistency check across
   * incremental per-commit replay, batch prefix replay, and full-ledger
   * as-recorded reconstruction for every prefix `0..headSequence`, and run
   * `verifyHistoryLedger`.
   */
  readonly verify: () => Promise<LedgerFileVerification>
}

/**
 * Create a new append-only ledger file with owner-only permissions (`0o600`),
 * writing and fsyncing baseline record 0 atomically. Refuses if the file
 * already exists (`ledger file exists`).
 */
export function createLedgerFile(
  filePath: string,
  baseline: HistorySnapshot,
  options?: CreateLedgerFileOptions | undefined,
): Promise<LedgerFileHandle>

/**
 * Open an existing append-only ledger file and verify every record. Refuses a
 * torn final record (`torn ledger tail`) and any other corruption
 * (`corrupt ledger file`).
 */
export function openLedgerFile(
  filePath: string,
  options?: OpenLedgerFileOptions | undefined,
): Promise<LedgerFileHandle>

/** Read-only integrity and lock inspection. Never modifies the file. */
export function inspectLedgerFile(filePath: string): Promise<LedgerFileInspection>

/**
 * Explicit recovery for a torn final commit record. Corruption anywhere else
 * throws `corrupt ledger file` without modifying the file.
 */
export function recoverLedgerFile(
  filePath: string,
  options?: RecoverLedgerFileOptions | undefined,
): Promise<LedgerRecoveryResult>

/**
 * Safely clear a stale writer lock left by a killed process. Refuses to remove
 * an active lock (`lock active`) unless `force: true` is passed, and never
 * automatically reclaims a leftover `<realPath>.lock.recover` (use
 * `clearRecoveryLock: true` for a dead cleaner lock or `force: true` once all
 * writers and cleaners have stopped).
 */
export function clearStaleLedgerLock(
  filePath: string,
  options?: ClearStaleLockOptions | undefined,
): Promise<ClearStaleLockResult>
