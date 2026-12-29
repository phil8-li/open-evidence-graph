// EG-20: Optional Node-only workspace dependency discovery declarations.
// Entry point: `open-evidence-graph/discover`.

import type { VersionedGraph } from './index.js'

export type DiscoverOptions = {
  /** Maximum number of regular files to scan before truncating. Default 10000. */
  readonly maxFiles?: number | undefined
  /** Maximum byte size of an individual file to read and hash. Default 5242880 (5 MiB). */
  readonly maxFileBytes?: number | undefined
  /**
   * Requests complete coverage only for untruncated scans without unresolved references.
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
  | 'package-dependency'
  | 'make-prerequisite'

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
 * appears in both lists.
 */
export function confirmInferredEdges(
  discovery: DiscoveryResult,
  request: ConfirmInferredEdgesRequest,
): DiscoveryResult
