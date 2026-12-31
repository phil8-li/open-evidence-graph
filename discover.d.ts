// EG-20: Optional Node-only workspace dependency discovery declarations.
// Entry point: `open-evidence-graph/discover`.

import type { ReviewPlan, VersionedGraph } from './index.js'

export type DiscoverOptions = {
  /** Maximum number of regular files to scan before truncating. Default 10000. */
  readonly maxFiles?: number | undefined
  /** Maximum byte size of an individual file to read and hash. Default 5242880 (5 MiB). */
  readonly maxFileBytes?: number | undefined
  /**
   * Requests complete coverage only for untruncated scans without unresolved references
   * or unread files. One image, CSV file or symbolic link is enough to keep
   * `graph.complete` false: nothing shows what that file depends on.
   * Defaults to `false` because a directory scan cannot
   * prove a file has no outside dependencies.
   */
  readonly assumeComplete?: boolean | undefined
}

export type ExplicitEdgeKind =
  | 'markdown-link'
  | 'markdown-reference-link'
  | 'markdown-image'
  | 'markdown-wikilink'
  | 'package-main'
  | 'package-module'
  | 'package-types'
  | 'package-bin'
  | 'package-export'
  | 'package-import'
  | 'package-browser'
  | 'package-style'
  | 'package-dependency'
  | 'make-prerequisite'
  /** From a Makefile to each file that one of its recipes builds. */
  | 'make-rule'

export type InferredEdgeKind =
  | 'markdown-wikilink-ambiguous'
  | 'markdown-prose'
  | 'markdown-frontmatter'
  | 'markdown-code-span'
  | 'package-script'
  | 'make-recipe'

export type DiscoveredEdgeKind = ExplicitEdgeKind | InferredEdgeKind

export type DiscoveredEdge<K extends string = DiscoveredEdgeKind> = {
  /** Dependency (input) node id, as a POSIX path relative to the scanned directory. */
  readonly from: string
  /** Consumer (dependent) node id, as a POSIX path relative to the scanned directory. */
  readonly to: string
  /** How the relationship was discovered. */
  readonly kind: K
  /** 1-based line number where the relationship was first observed. */
  readonly line: number
}

export type UnresolvedKind =
  | 'missing-target'
  | 'outside-root'
  | 'invalid-target'
  | 'unsupported-syntax'
  | 'invalid-json'
  | 'unreadable'

export type UnresolvedReference = {
  /** POSIX path of the file containing the unresolved reference, relative to the root directory. */
  readonly file: string
  /** 1-based line number where the reference appeared. */
  readonly line: number
  /** Why the reference could not be resolved into a graph edge. */
  readonly kind: UnresolvedKind
}

export type DiscoveryTruncation = {
  readonly files: boolean
  readonly bytes: boolean
}

export type UnreadKind =
  /** The scan has no parser for this format: CSV, HTML, Office files, PDF, images, source code and so on. */
  | 'unsupported-format'
  /** A Markdown file, `package.json` or Makefile that is not valid UTF-8 or UTF-16 text. */
  | 'not-text'
  /** A symbolic link. It is never followed and is not a node. */
  | 'symlink'

export type UnreadFile = {
  /** POSIX path relative to the scanned directory. */
  readonly file: string
  readonly kind: UnreadKind
}

export type DiscoveryResult = {
  /** Versioned snapshot (`scope: 'workspace'`) containing explicit edges only. */
  readonly graph: VersionedGraph
  /** Deduplicated explicit edges included in `graph`. */
  readonly explicitEdges: readonly DiscoveredEdge<ExplicitEdgeKind | InferredEdgeKind>[]
  /** Heuristic edges excluded from `graph` until explicitly confirmed. */
  readonly inferredEdges: readonly DiscoveredEdge<InferredEdgeKind>[]
  /** References that could not be resolved (missing targets, paths escaping root, unsupported syntax). */
  readonly unresolved: readonly UnresolvedReference[]
  /** Whether any scan budget was exceeded. */
  readonly truncated: DiscoveryTruncation
  /**
   * Every scanned entry whose content no parser read, sorted by path. These
   * files can depend on anything, so any entry keeps `graph.complete` false.
   */
  readonly unread: readonly UnreadFile[]
}

/** A result saved by a version that did not report `unread`. */
export type SavedDiscoveryResult = Omit<DiscoveryResult, 'unread'> & {
  readonly unread?: readonly UnreadFile[] | undefined
}

export type EdgePair = {
  readonly from: string
  readonly to: string
}

export type ConfirmInferredEdgesRequest = {
  /** Inferred pairs to promote into `graph` and `explicitEdges`. */
  readonly confirm?: readonly EdgePair[] | undefined
  /** Inferred pairs to discard from `inferredEdges`. */
  readonly reject?: readonly EdgePair[] | undefined
}

/**
 * Scan `dir` read-only without following symlinks and build a versioned graph
 * containing explicit relationships only. Heuristic relationships are returned
 * separately in `inferredEdges`.
 */
export function discoverGraph(dir: string, options?: DiscoverOptions | undefined): DiscoveryResult

/**
 * Return a new frozen discovery result with explicitly listed inferred pairs
 * moved into `graph` (under `confirm`) or discarded (under `reject`). Throws
 * `invalid options` if any pair is not currently inferred, is duplicated, or
 * appears in both lists, or if `graph.complete` is true beside a truncated scan,
 * an unresolved reference or an unread file. A saved result without `unread`
 * gives a result without `unread`: an empty list would claim that every file
 * was read.
 */
export function confirmInferredEdges(
  discovery: DiscoveryResult,
  request: ConfirmInferredEdgesRequest,
): DiscoveryResult
export function confirmInferredEdges(
  discovery: SavedDiscoveryResult,
  request: ConfirmInferredEdgesRequest,
): SavedDiscoveryResult

export type CompareDirectoriesOptions = {
  /** Maximum number of regular files to scan in each folder. Default 10000. */
  readonly maxFiles?: number | undefined
  /** Maximum byte size of an individual file to read and hash. Default 5242880 (5 MiB). */
  readonly maxFileBytes?: number | undefined
  /** Links from `plan` items with `needsConfirmation` to accept or to discard. */
  readonly confirmations?: ConfirmInferredEdgesRequest | undefined
}

export type ChangedFile = {
  readonly id: string
  /** SHA-256 of the file in the old folder. */
  readonly oldVersion: string
  /** SHA-256 of the file in the new folder. */
  readonly newVersion: string
}

export type PossibleMove = {
  /** A removed file. */
  readonly from: string
  /** An added file with the same content. */
  readonly to: string
  readonly version: string
}

export type DiscoveryCoverage = Pick<DiscoveryResult, 'truncated' | 'unresolved' | 'unread'>

export type DirectoryComparisonResult = {
  /** Files in both folders with different content. */
  readonly changed: readonly ChangedFile[]
  /** Files that only the new folder has. */
  readonly added: readonly string[]
  /** Files that only the old folder has. The plan treats them as out of reach, not as deleted. */
  readonly removed: readonly string[]
  readonly possiblyMoved: readonly PossibleMove[]
  /**
   * Paths that one or both scans met but could not read, sorted: over the size
   * limit, a read error or a symbolic link. Their content can differ, so an empty
   * `changed` list says nothing about them.
   */
  readonly notCompared: readonly string[]
  /**
   * Files on the review list, in review order, with the same content in both
   * folders although something that they use changed or is gone. They may be out of date.
   */
  readonly unchangedDerived: readonly string[]
  /**
   * What to review, from the links of the old folder. A link that only the new
   * folder has asks for confirmation. `complete` is always false.
   */
  readonly plan: ReviewPlan
  /** Every unread entry of either folder, without repeats. */
  readonly unread: readonly UnreadFile[]
  readonly discovery: { readonly old: DiscoveryCoverage; readonly new: DiscoveryCoverage }
}

/**
 * Scan two versions of a folder read-only, compare their files by SHA-256 and
 * plan the review of everything that uses a changed or missing file. Never
 * records a deletion, an approval or complete coverage. Throws `invalid path`
 * or `invalid options`.
 */
export function compareDirectories(
  oldDir: string,
  newDir: string,
  options?: CompareDirectoriesOptions | undefined,
): DirectoryComparisonResult
