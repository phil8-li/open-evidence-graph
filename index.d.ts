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

export function impact(graph: Graph & LegacySnapshotPolicy, changes: readonly Change[]): ImpactResult
export function impact(
  graph: LifecycleGraph,
  changes: readonly GraphChange[],
): LifecycleImpactResult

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
  graph: VersionedGraph & LegacySnapshotPolicy,
  changes?: readonly Change[] | undefined,
): SnapshotValidationResult
export function validateSnapshot(
  graph: LifecycleVersionedGraph,
  changes?: readonly GraphChange[] | undefined,
): LifecycleSnapshotValidationResult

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
  graph: AlternativeGraph & LegacySnapshotPolicy,
  changes?: readonly Change[] | undefined,
): AlternativeEvaluationResult
export function evaluateAlternatives(
  graph: LifecycleAlternativeGraph,
  changes?: readonly GraphChange[] | undefined,
): LifecycleAlternativeEvaluationResult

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
  graph: Graph & LegacySnapshotPolicy,
  changes: readonly Change[],
  options?: ExplainOptions | undefined,
): CausalPathIterator
export function iterateCausalPaths(
  graph: LifecycleGraph,
  changes: readonly GraphChange[],
  options?: ExplainOptions | undefined,
): LifecycleCausalPathIterator

export function explainImpact(
  graph: Graph & LegacySnapshotPolicy,
  changes: readonly Change[],
  options?: ExplainOptions | undefined,
): ExplainImpactResult
export function explainImpact(
  graph: LifecycleGraph,
  changes: readonly GraphChange[],
  options?: ExplainOptions | undefined,
): LifecycleExplainImpactResult

// EG-08: Deletion is a first-class change
//
// Every 0.1 call keeps its 0.1 types and returns a deep-equal 0.1 result. A call
// is lifecycle-aware when the snapshot holds a tombstone, sets `lifecycle: true`
// or `danglingReferences: 'report'`, or any change carries `kind`. Only
// lifecycle-aware calls return the optional fields declared below, and only they
// can report `provenInvalid: true`.

/**
 * 0.1 behaviour: an edge to an undeclared node fails the call with
 * `unresolved edge`, and results keep their 0.1 shape.
 */
export type LegacySnapshotPolicy = {
  readonly danglingReferences?: 'reject' | undefined
  readonly lifecycle?: false | undefined
}

export type DanglingReferencePolicy = 'reject' | 'report'

/** A confirmed removal. `from` is the version being removed. A deletion has no `to`. */
export type DeleteChange = {
  readonly scope: string
  readonly id: string
  readonly kind: 'delete'
  readonly from: string
  /** Opaque caller label for when the removal happened. Never interpreted. */
  readonly tombstoneAt?: string | null | undefined
  readonly to?: never
}

export type UpdateChange = {
  readonly scope: string
  readonly id: string
  readonly kind?: 'update' | undefined
  readonly from: string
  readonly to: string
}

export type GraphChange = Change | UpdateChange | DeleteChange

/** A deletion as echoed in `proposedChanges`. */
export type EffectiveDeleteChange = {
  readonly scope: string
  readonly id: string
  readonly kind: 'delete'
  readonly from: string
  readonly tombstoneAt: string | null
}

export type EffectiveChange = Change | EffectiveDeleteChange

/**
 * A node that existed and was removed. It has no current version and no
 * dependencies. The same tombstone is valid in all three snapshot shapes.
 */
export type Tombstone = {
  readonly scope: string
  readonly id: string
  readonly state: 'deleted'
  /** Last version before removal, when known. */
  readonly deletedFromVersion?: string | null | undefined
  /** Opaque caller label for when the removal happened. Never interpreted. */
  readonly tombstoneAt?: string | null | undefined
  readonly version?: null | undefined
  readonly inputs?: readonly [] | undefined
  readonly groups?: readonly [] | undefined
}

export type LiveNodeState = {
  readonly state?: 'live' | undefined
}

export type LifecycleGraph = {
  readonly scope: string
  readonly complete: boolean
  readonly danglingReferences?: DanglingReferencePolicy | undefined
  /** `true` asks for lifecycle-aware results even with no tombstone present. */
  readonly lifecycle?: boolean | undefined
  readonly nodes: readonly ((GraphNode & LiveNodeState) | Tombstone)[]
}

export type LifecycleVersionedGraph = {
  readonly scope: string
  readonly complete: boolean
  readonly danglingReferences?: DanglingReferencePolicy | undefined
  /** `true` asks for lifecycle-aware results even with no tombstone present. */
  readonly lifecycle?: boolean | undefined
  readonly nodes: readonly ((VersionedGraphNode & LiveNodeState) | Tombstone)[]
}

export type LifecycleAlternativeGraph = {
  readonly scope: string
  readonly complete: boolean
  readonly danglingReferences?: DanglingReferencePolicy | undefined
  /** `true` asks for lifecycle-aware results even with no tombstone present. */
  readonly lifecycle?: boolean | undefined
  readonly nodes: readonly ((AlternativeGraphNode & LiveNodeState) | Tombstone)[]
}

/** `confirmed` is `false` whenever the manifest is incomplete. */
export type TombstoneRecord = {
  readonly id: string
  readonly deletedFromVersion: string | null
  readonly tombstoneAt: string | null
  readonly confirmed: boolean
}

export type DeletionRecord = TombstoneRecord & {
  /** `change`: proposed in this call. `tombstone`: recorded in the snapshot. */
  readonly source: 'change' | 'tombstone'
}

/** An edge whose upstream node is deleted. Never reported as stale or unknown. */
export type DeletedInputEdge = {
  readonly from: string
  readonly to: string
  readonly consumedVersion: string | null
  readonly deletedFromVersion: string | null
  readonly tombstoneAt: string | null
  readonly status: 'deletedInput'
  readonly confirmed: boolean
  /** `true` when the deletion is a proposed change rather than a recorded tombstone. */
  readonly proposed: boolean
}

/**
 * An edge to an undeclared node (`danglingReferences: 'report'` only).
 * `missingNode`: the manifest is complete, so the node is provably absent.
 * `unobserved`: the manifest is incomplete, so nothing is proven.
 */
export type DanglingEdge = {
  readonly from: string
  readonly to: string
  readonly status: 'dangling'
  readonly resolution: 'missingNode' | 'unobserved'
}

export type DanglingReference = DanglingEdge & {
  readonly consumedVersion: string | null
}

/**
 * `deletedNode`: the node itself is deleted. `deletedInput`: a direct input is
 * deleted. `deletedUpstream`: a deleted node is further upstream.
 */
export type DeletionCause = 'deletedNode' | 'deletedInput' | 'deletedUpstream'

export type LifecycleImpactCause =
  | DeletionCause
  | 'proposedChange'
  | 'danglingReference'
  | 'transitive'

export type LifecycleAffectedNode = {
  readonly id: string
  readonly via: string | null
  /** Strongest evidence for this entry. Deletion outranks update. */
  readonly cause?: LifecycleImpactCause
}

export type LifecycleImpactResult = {
  readonly complete: boolean
  readonly affected: LifecycleAffectedNode[]
  readonly deletions?: DeletionRecord[]
  readonly danglingReferences?: DanglingEdge[]
}

export type LifecycleImpactCauseKind =
  | ImpactCauseKind
  | DeletionCause
  | 'danglingReference'

export type LifecycleSnapshotSeedOrigin = {
  readonly kind: 'staleEdge' | 'unknownVersionEdge' | 'danglingReference'
  readonly from: string
}

export type LifecycleVersionedImpactNode = {
  readonly id: string
  /** Deleted nodes are roots (`via: null`); their consumers point back at them. */
  readonly via: string | null
  readonly origin: LifecycleSnapshotSeedOrigin | null
  /**
   * `provenInvalid`: a mandatory prerequisite is confirmed absent (deleted, or
   * missing from a complete manifest). Version changes stay `possibleImpact`.
   */
  readonly assessment: 'possibleImpact' | 'provenInvalid'
  readonly provenInvalid: boolean
  readonly causes: LifecycleImpactCauseKind[]
  readonly staleInputs: StaleEdge[]
  readonly unknownVersionInputs: UnknownVersionEdge[]
  readonly deletedInputs?: DeletedInputEdge[]
  readonly danglingInputs?: DanglingReference[]
}

export type LifecycleSnapshotValidationResult = {
  readonly complete: boolean
  readonly hasStaleEdges: boolean
  readonly hasUnknownVersions: boolean
  readonly hasDeletedInputs?: boolean
  readonly hasDanglingReferences?: boolean
  readonly staleEdges: StaleEdge[]
  readonly unknownVersionEdges: UnknownVersionEdge[]
  /** Edges into recorded tombstones. Disjoint from `staleEdges` and `unknownVersionEdges`. */
  readonly deletedInputEdges?: DeletedInputEdge[]
  readonly danglingReferences?: DanglingReference[]
  readonly tombstones?: TombstoneRecord[]
  readonly snapshotImpact: LifecycleVersionedImpactNode[]
  readonly proposedChanges: EffectiveChange[]
  readonly affected: LifecycleVersionedImpactNode[]
}

export type LifecycleAlternativeImpactReason =
  | AlternativeImpactReason
  | DeletionCause
  | 'danglingReference'

export type LifecycleAlternativeSeedOrigin = {
  readonly kind: 'staleEdge' | 'unknownVersionEdge' | 'unresolvedCycle' | 'danglingReference'
  readonly from: string
}

export type LifecycleAlternativeAffectedNode = {
  readonly id: string
  readonly via: string | null
  readonly origin: LifecycleAlternativeSeedOrigin | null
  /**
   * `provenInvalid`: every declared way of grounding this node needs a
   * confirmed absent node. A surviving alternative keeps it out of this state.
   */
  readonly assessment: 'possibleImpact' | 'provenInvalid'
  readonly provenInvalid: boolean
  readonly reasons: LifecycleAlternativeImpactReason[]
  readonly unsatisfiedGroups: number[]
}

export type LifecycleAlternativeEvaluationResult = {
  readonly complete: boolean
  readonly cycleSemantics: 'least-fixed-point-grounding'
  readonly staleEdges: StaleEdge[]
  readonly unknownVersionEdges: UnknownVersionEdge[]
  readonly deletedInputEdges?: DeletedInputEdge[]
  readonly danglingReferences?: DanglingReference[]
  readonly tombstones?: TombstoneRecord[]
  readonly affected: LifecycleAlternativeAffectedNode[]
  readonly preserved: PreservedNode[]
  /** Never contains a tombstone. Always empty when `complete` is `false`. */
  readonly fresh: string[]
  readonly unresolvedCycleNodes: string[]
  readonly provenInvalidNodes?: string[]
}

export type LifecycleCausalPath = CausalPath & {
  /** Derived from the root kind and depth: a deleted root yields a deletion cause. */
  readonly cause?: LifecycleImpactCause
}

export type LifecycleCausalPathIterator = IterableIterator<LifecycleCausalPath> & {
  readonly complete: boolean
  readonly done: boolean
  readonly roots: string[]
  readonly omittedRoots: string[]
  /** Selected roots that are deleted nodes (proposed deletions, then tombstones). */
  readonly deletedRoots: string[]
  readonly truncated: boolean
  readonly reasons: TruncationReason[]
  readonly stats: ExplainStats
}

export type LifecycleExplainImpactResult = {
  readonly complete: boolean
  readonly roots: string[]
  readonly omittedRoots: string[]
  readonly deletedRoots?: string[]
  readonly paths: LifecycleCausalPath[]
  readonly truncated: boolean
  readonly reasons: TruncationReason[]
  readonly stats: ExplainStats
}

/**
 * Replace each deleted node with a tombstone, in place in declaration order.
 * Consumers keep their declared edges. Returns a new normalized snapshot.
 * Throws `unconfirmed deletion` when `complete` is `false`.
 */
export function applyDeletion(
  graph: LifecycleAlternativeGraph,
  changes: readonly DeleteChange[],
): LifecycleAlternativeGraph
export function applyDeletion(
  graph: LifecycleVersionedGraph,
  changes: readonly DeleteChange[],
): LifecycleVersionedGraph
export function applyDeletion(
  graph: LifecycleGraph,
  changes: readonly DeleteChange[],
): LifecycleGraph

export type TombstoneMigrationOptions = {
  /** Nodes the caller confirms were removed: still present, or omitted but referenced. */
  readonly deleted?:
    | readonly {
        readonly id: string
        readonly deletedFromVersion?: string | null | undefined
        readonly tombstoneAt?: string | null | undefined
      }[]
    | undefined
  /** Fake version labels that earlier callers stored on deleted nodes. */
  readonly sentinelVersions?: readonly string[] | undefined
}

export type MigratedTombstone = {
  readonly id: string
  readonly deletedFromVersion: string | null
  readonly tombstoneAt: string | null
  readonly origin: 'declared' | 'sentinelVersion' | 'danglingReference'
}

export type TombstoneMigrationResult<G> = {
  readonly graph: G
  readonly tombstones: MigratedTombstone[]
  /** References that still point at an undeclared node. Never guessed to be deletions. */
  readonly unresolvedReferences: { readonly from: string; readonly to: string }[]
}

/**
 * Upgrade a pre-tombstone snapshot. Throws `unconfirmed deletion` when it would
 * create a tombstone on an incomplete manifest.
 */
export function migrateToTombstoneSnapshot(
  graph: LifecycleAlternativeGraph,
  options?: TombstoneMigrationOptions | undefined,
): TombstoneMigrationResult<LifecycleAlternativeGraph>
export function migrateToTombstoneSnapshot(
  graph: LifecycleVersionedGraph,
  options?: TombstoneMigrationOptions | undefined,
): TombstoneMigrationResult<LifecycleVersionedGraph>
export function migrateToTombstoneSnapshot(
  graph: LifecycleGraph,
  options?: TombstoneMigrationOptions | undefined,
): TombstoneMigrationResult<LifecycleGraph>
