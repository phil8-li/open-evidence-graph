// EG-01..EG-04: Reference core types (mutable baseline preserved for 0.1.0 TS consumers)

export type GraphNode = {
  scope: string
  id: string
  version: string
  inputs: readonly string[]
}

export type Graph = {
  scope: string
  complete: boolean
  nodes: readonly GraphNode[]
}

export type Change = {
  scope: string
  id: string
  from: string
  to: string
}

export type AffectedNode = {
  id: string
  /** Parent in the affected BFS forest (`null` on roots); following `via` always terminates at `null` within `affected`. */
  via: string | null
}

export type ImpactResult = {
  complete: boolean
  affected: AffectedNode[]
}

export function impact(graph: Graph, changes: readonly Change[]): ImpactResult

// EG-05: Versioned edges and pre-change snapshot validation

export type VersionedInput = {
  readonly id: string
  readonly consumedVersion?: string | null | undefined
}

export type VersionedGraphNode = {
  readonly scope: string
  readonly id: string
  readonly version?: string | null | undefined
  readonly inputs: readonly VersionedInput[]
}

export type VersionedGraph = {
  readonly scope: string
  readonly complete: boolean
  readonly nodes: readonly VersionedGraphNode[]
}

export type UnknownVersionReason =
  | 'missingConsumedVersion'
  | 'missingCurrentVersion'
  | 'missingBothVersions'

export type StaleEdge = {
  readonly from: string
  readonly to: string
  readonly consumedVersion: string
  readonly currentVersion: string
  readonly status: 'stale'
}

export type UnknownVersionEdge = {
  readonly from: string
  readonly to: string
  readonly consumedVersion: string | null
  readonly currentVersion: string | null
  readonly status: 'unknownVersion'
  readonly reason: UnknownVersionReason
}

export type ImpactCauseKind =
  | 'staleEdge'
  | 'unknownVersionEdge'
  | 'proposedChange'
  | 'transitive'

export type SnapshotSeedOrigin = {
  readonly kind: 'staleEdge' | 'unknownVersionEdge'
  readonly from: string
}

export type VersionedImpactNode = {
  readonly id: string
  /** Parent in the affected BFS forest (`null` on changed or snapshot-seeded roots); following `via` always terminates at `null` within `affected`/`snapshotImpact`. */
  readonly via: string | null
  /** Upstream edge that seeded this node as a snapshot root (`null` for `proposedChange` roots and transitive descendants). */
  readonly origin: SnapshotSeedOrigin | null
  /** Safety invariant: static dependency/version checks signal possible impact, never proven semantic invalidity. `causes` carries the evidence tier. */
  readonly assessment: 'possibleImpact'
  readonly provenInvalid: false
  /** Evidence tier distinguishing direct causes (`staleEdge`, `unknownVersionEdge`, `proposedChange`) from `transitive` reachability. */
  readonly causes: ImpactCauseKind[]
  readonly staleInputs: StaleEdge[]
  readonly unknownVersionInputs: UnknownVersionEdge[]
}

export type SnapshotValidationResult = {
  readonly complete: boolean
  readonly hasStaleEdges: boolean
  readonly hasUnknownVersions: boolean
  readonly staleEdges: StaleEdge[]
  readonly unknownVersionEdges: UnknownVersionEdge[]
  readonly snapshotImpact: VersionedImpactNode[]
  readonly proposedChanges: Change[]
  readonly affected: VersionedImpactNode[]
}

export function validateSnapshot(
  graph: VersionedGraph,
  changes?: readonly Change[] | undefined,
): SnapshotValidationResult

// EG-06: Independent alternatives (all-of / any-of edge groups)

export type DependencyGroupMode = 'all-of' | 'any-of'

export type DependencyGroup = {
  readonly mode: DependencyGroupMode
  readonly inputs: readonly VersionedInput[]
}

export type AlternativeGraphNode = {
  readonly scope: string
  readonly id: string
  readonly version?: string | null | undefined
  readonly groups: readonly DependencyGroup[]
}

export type AlternativeGraph = {
  readonly scope: string
  readonly complete: boolean
  readonly nodes: readonly AlternativeGraphNode[]
}

export type AlternativeImpactReason =
  | 'proposedChange'
  | 'staleEdge'
  | 'unknownVersionEdge'
  | 'unsatisfiedGroup'
  | 'unresolvedCycle'
  | 'incompleteCoverage'

export type AlternativeSeedOrigin = {
  readonly kind: 'staleEdge' | 'unknownVersionEdge' | 'unresolvedCycle'
  readonly from: string
}

export type AlternativeAffectedNode = {
  readonly id: string
  /** Parent in the affected BFS forest (`null` on roots); following `via` always terminates at `null` within `affected`. */
  readonly via: string | null
  /** Upstream edge that seeded this node (`null` for `proposedChange` roots and transitive descendants). */
  readonly origin: AlternativeSeedOrigin | null
  /** Safety invariant: static checks signal possible impact, never proven semantic invalidity. `reasons` carries the evidence tier. */
  readonly assessment: 'possibleImpact'
  readonly provenInvalid: false
  readonly reasons: AlternativeImpactReason[]
  readonly unsatisfiedGroups: number[]
}

export type PreservedGroupWitness = {
  readonly groupIndex: number
  readonly mode: DependencyGroupMode
  readonly freshInputs: string[]
}

export type PreservedNode = {
  readonly id: string
  readonly disturbedInputs: string[]
  readonly preservedBy: PreservedGroupWitness[]
}

export type AlternativeEvaluationResult = {
  readonly complete: boolean
  readonly cycleSemantics: 'least-fixed-point-grounding'
  readonly staleEdges: StaleEdge[]
  readonly unknownVersionEdges: UnknownVersionEdge[]
  readonly affected: AlternativeAffectedNode[]
  readonly preserved: PreservedNode[]
  readonly fresh: string[]
  readonly unresolvedCycleNodes: string[]
}

export function evaluateAlternatives(
  graph: AlternativeGraph,
  changes?: readonly Change[] | undefined,
): AlternativeEvaluationResult

// EG-07: Bounded causal path explanations

export type TruncationReason =
  | 'maxRoots'
  | 'maxDepth'
  | 'maxPaths'
  | 'maxSteps'
  | 'consumerStopped'

export type ExplainOptions = {
  readonly roots?: readonly string[] | undefined
  readonly targets?: readonly string[] | undefined
  readonly maxRoots?: number | undefined
  readonly maxDepth?: number | undefined
  readonly maxPaths?: number | undefined
  readonly maxSteps?: number | undefined
}

export type CausalPath = {
  readonly root: string
  readonly target: string
  readonly path: string[]
  readonly depth: number
}

export type ExplainStats = {
  readonly visitedSteps: number
  readonly emittedPaths: number
  readonly cyclesSkipped: number
  readonly examinedEdges: number
}

export type CausalPathIterator = IterableIterator<CausalPath> & {
  readonly complete: boolean
  readonly done: boolean
  readonly roots: string[]
  readonly omittedRoots: string[]
  /** Always `true` while `done` is `false`, or when any truncation reason was recorded. Meaningful as an exhaustiveness check only once `done` is `true`. */
  readonly truncated: boolean
  readonly reasons: TruncationReason[]
  readonly stats: ExplainStats
}

export type ExplainImpactResult = {
  readonly complete: boolean
  readonly roots: string[]
  readonly omittedRoots: string[]
  readonly paths: CausalPath[]
  readonly truncated: boolean
  readonly reasons: TruncationReason[]
  readonly stats: ExplainStats
}

export const DEFAULT_EXPLAIN_LIMITS: Readonly<{
  maxRoots: number
  maxDepth: number
  maxPaths: number
  maxSteps: number
}>

export function iterateCausalPaths(
  graph: Graph,
  changes: readonly Change[],
  options?: ExplainOptions | undefined,
): CausalPathIterator

export function explainImpact(
  graph: Graph,
  changes: readonly Change[],
  options?: ExplainOptions | undefined,
): ExplainImpactResult
