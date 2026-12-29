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
  /** Present and `true` when an earlier approval lapsed under `strictApprovals`. */
  readonly lapsed?: true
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
// is lifecycle-aware when the snapshot holds a tombstone, uses `generation`,
// `restoration`, `consumedGeneration`, `lineage` or `evidence`, sets
// `lifecycle: true` or `danglingReferences: 'report'`, or any change carries
// `kind`. Only lifecycle-aware calls return the optional fields declared below,
// and only they can report `provenInvalid: true`.

/**
 * 0.1 behaviour: an edge to an undeclared node fails the call with
 * `unresolved edge`, and results keep their 0.1 shape.
 */
export type LegacySnapshotPolicy = {
  readonly danglingReferences?: 'reject' | undefined
  readonly lifecycle?: false | undefined
  readonly strictApprovals?: false | undefined
  /** A node that carries a lifecycle field makes the call lifecycle-aware. */
  readonly nodes: readonly LegacyNodeShape[]
}

/** A 0.1 node: no tombstone state and no incarnation fields. */
export type LegacyNodeShape = {
  readonly id: string
  readonly state?: undefined
  readonly generation?: undefined
  readonly restoration?: undefined
  readonly lineage?: undefined
  readonly evidence?: undefined
}

export type DanglingReferencePolicy = 'reject' | 'report'

/**
 * EG-14: what one node states about itself, whatever `complete` says about the
 * manifest as a whole. A statement that contradicts the node or the manifest is
 * rejected with `invalid node`. No field means no statement.
 *
 * `observed`: this live node's version and its full dependency list were seen.
 * `unobserved`: nothing about this live node was seen, not even whether it still
 * exists. It has no version, and the manifest is incomplete.
 */
export type NodeEvidence = 'observed' | 'unobserved'

/** EG-14: the removal of this node was confirmed independently of the manifest. */
export type AbsenceEvidence = 'confirmedAbsent'

/** A confirmed removal. `from` is the version being removed. A deletion has no `to`. */
export type DeleteChange = {
  readonly scope: string
  readonly id: string
  readonly kind: 'delete'
  readonly from: string
  /** Opaque caller label for when the removal happened. Never interpreted. */
  readonly tombstoneAt?: string | null | undefined
  /** EG-14: needed on an incomplete manifest, which cannot confirm a removal by itself. */
  readonly evidence?: AbsenceEvidence | undefined
  readonly to?: never
}

/**
 * EG-14: a confirmed removal of a node whose version was not known at the time.
 * `from` must be an explicit `null`.
 */
export type ConfirmedAbsenceChange = {
  readonly scope: string
  readonly id: string
  readonly kind: 'delete'
  readonly from: null
  readonly evidence: AbsenceEvidence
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

export type GraphChange =
  | Change
  | UpdateChange
  | DeleteChange
  | ConfirmedAbsenceChange
  | RestoreChange
  | ReappearChange
  | RegainVisibilityChange
  | LoseVisibilityChange

/** A deletion as echoed in `proposedChanges`. */
export type EffectiveDeleteChange = {
  readonly scope: string
  readonly id: string
  readonly kind: 'delete'
  /** `null` only for a `ConfirmedAbsenceChange`. */
  readonly from: string | null
  readonly tombstoneAt: string | null
  /** EG-14: present only when the change carried it. */
  readonly evidence?: AbsenceEvidence
}

export type EffectiveChange =
  | Change
  | EffectiveDeleteChange
  | EffectiveRestorationChange
  | EffectiveVisibilityChange

/**
 * A node that existed and was removed. It has no current version and no live
 * dependencies. A tombstone without a dependency record is valid in all three
 * snapshot shapes. One with a record is valid only in the shape of that record,
 * even when the record is empty; every function refuses it elsewhere with
 * `invalid node`.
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
  /**
   * EG-14b: what the deleted version depended on, as it was approved. Written by
   * `applyDeletion`, `applyChanges` and ledger events; never traversed. An empty
   * list says that the node was a source. Absent means that nobody recorded it.
   * A removal of a node whose version was not known records nothing.
   * Standard snapshots take ids, versioned snapshots take edges.
   */
  readonly formerInputs?: readonly (string | VersionedLifecycleInput)[] | undefined
  /** EG-14b: `formerInputs` in the alternatives shape. A tombstone has at most one of the two. */
  readonly formerGroups?: readonly LifecycleDependencyGroup[] | undefined
  readonly lineage?: undefined
  /** EG-14: the removal was confirmed independently of the manifest. */
  readonly evidence?: AbsenceEvidence | undefined
  /** EG-09: generation of the incarnation that was deleted. Absent means 0. */
  readonly generation?: number | undefined
}

export type LiveNodeState = {
  readonly state?: 'live' | undefined
  /** EG-09: incarnation counter. Absent means 0, the original incarnation. */
  readonly generation?: number | undefined
  /** EG-09: how the current incarnation came back. Requires `generation >= 1`. */
  readonly restoration?: RestorationKind | undefined
  /**
   * EG-14b: `'unresolved'` says that this node's dependencies are not known. It
   * declares none, always needs review, and never grounds anything. Only
   * `rewireInputs` (or a ledger `rewire` event) resolves it.
   */
  readonly lineage?: 'unresolved' | undefined
  /** EG-14: what this node states about itself. */
  readonly evidence?: NodeEvidence | undefined
}

export type LifecycleGraph = {
  readonly scope: string
  readonly complete: boolean
  readonly danglingReferences?: DanglingReferencePolicy | undefined
  /** `true` asks for lifecycle-aware results even with no tombstone present. */
  readonly lifecycle?: boolean | undefined
  /** `true` lapses earlier approvals on updates, stale `loseVisibility`, or mismatched `regainVisibility` until `reverifyInputs` or `rewireInputs`. */
  readonly strictApprovals?: boolean | undefined
  readonly nodes: readonly ((GraphNode & LiveNodeState) | Tombstone)[]
}

/** A versioned node whose edges may record the incarnation they were approved against. */
export type LifecycleVersionedGraphNode = LiveNodeState & {
  readonly scope: string
  readonly id: string
  readonly version?: string | null | undefined
  readonly inputs: readonly VersionedLifecycleInput[]
}

export type LifecycleVersionedGraph = {
  readonly scope: string
  readonly complete: boolean
  readonly danglingReferences?: DanglingReferencePolicy | undefined
  /** `true` asks for lifecycle-aware results even with no tombstone present. */
  readonly lifecycle?: boolean | undefined
  /** `true` lapses earlier approvals on updates, stale `loseVisibility`, or mismatched `regainVisibility` until `reverifyInputs` or `rewireInputs`. */
  readonly strictApprovals?: boolean | undefined
  readonly nodes: readonly (LifecycleVersionedGraphNode | Tombstone)[]
}

export type LifecycleDependencyGroup = {
  readonly mode: DependencyGroupMode
  readonly inputs: readonly VersionedLifecycleInput[]
}

export type LifecycleAlternativeGraphNode = LiveNodeState & {
  readonly scope: string
  readonly id: string
  readonly version?: string | null | undefined
  readonly groups: readonly LifecycleDependencyGroup[]
}

export type LifecycleAlternativeGraph = {
  readonly scope: string
  readonly complete: boolean
  readonly danglingReferences?: DanglingReferencePolicy | undefined
  /** `true` asks for lifecycle-aware results even with no tombstone present. */
  readonly lifecycle?: boolean | undefined
  /** `true` lapses earlier approvals on updates, stale `loseVisibility`, or mismatched `regainVisibility` until `reverifyInputs` or `rewireInputs`. */
  readonly strictApprovals?: boolean | undefined
  readonly nodes: readonly (LifecycleAlternativeGraphNode | Tombstone)[]
}

/** `confirmed`: the manifest is complete, or the tombstone carries `evidence: 'confirmedAbsent'`. */
export type TombstoneRecord = {
  readonly id: string
  readonly deletedFromVersion: string | null
  readonly tombstoneAt: string | null
  readonly confirmed: boolean
  /** EG-09: generation of the deleted incarnation. Present only when above 0. */
  readonly generation?: number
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
  | RestorationCause
  | 'proposedChange'
  | 'danglingReference'
  | 'unresolvedLineage'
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
  /** EG-09: present only when the call proposes a restoration or reappearance. */
  readonly restorations?: RestorationRecord[]
  /** EG-14b: present only when the snapshot holds a node whose dependencies are not known. */
  readonly unresolvedLineageNodes?: string[]
}

export type LifecycleImpactCauseKind =
  | ImpactCauseKind
  | DeletionCause
  | 'danglingReference'
  | 'restoredNode'
  | 'unresolvedLineage'
  | 'restoredInput'
  | 'regainedVisibility'
  | 'lostVisibility'

export type LifecycleSnapshotSeedOrigin = {
  readonly kind: 'staleEdge' | 'unknownVersionEdge' | 'danglingReference' | 'restoredInput'
  readonly from: string
}

export type LifecycleVersionedImpactNode = {
  readonly id: string
  /** Deleted nodes are roots (`via: null`); their consumers point back at them. */
  readonly via: string | null
  readonly origin: LifecycleSnapshotSeedOrigin | null
  /**
   * `provenInvalid`: a mandatory prerequisite is confirmed absent (deleted, or
   * missing from a complete manifest). Version changes stay `possibleImpact`. On
   * an incomplete manifest only an `observed` node can be proven invalid, by a
   * chain of observed nodes from a removal with its own evidence.
   */
  readonly assessment: 'possibleImpact' | 'provenInvalid'
  readonly provenInvalid: boolean
  readonly causes: LifecycleImpactCauseKind[]
  readonly staleInputs: StaleEdge[]
  readonly unknownVersionInputs: UnknownVersionEdge[]
  readonly deletedInputs?: DeletedInputEdge[]
  readonly danglingInputs?: DanglingReference[]
  /** EG-09: edges whose approval a restoration or reappearance invalidated. */
  readonly restoredInputs?: RestoredInputEdge[]
  /** EG-09: `true` when at least one direct input must be re-verified. */
  readonly approvalInvalidated?: boolean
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
  /** EG-09: edges into a node that came back. Disjoint from every other edge list. */
  readonly restoredInputEdges?: RestoredInputEdge[]
  readonly hasRestoredInputs?: boolean
  /** EG-14b: present only when the snapshot holds a node whose dependencies are not known. */
  readonly unresolvedLineageNodes?: string[]
  readonly snapshotImpact: LifecycleVersionedImpactNode[]
  readonly proposedChanges: EffectiveChange[]
  readonly affected: LifecycleVersionedImpactNode[]
}

export type LifecycleAlternativeImpactReason =
  | AlternativeImpactReason
  | DeletionCause
  | 'danglingReference'
  | 'restoredNode'
  | 'unresolvedLineage'
  | 'restoredInput'
  | 'regainedVisibility'
  | 'lostVisibility'

export type LifecycleAlternativeSeedOrigin = {
  readonly kind:
    | 'staleEdge'
    | 'unknownVersionEdge'
    | 'unresolvedCycle'
    | 'danglingReference'
    | 'restoredInput'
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
  /** EG-09: `true` when at least one direct input must be re-verified. */
  readonly approvalInvalidated?: boolean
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
  /**
   * Never contains a tombstone. When `complete` is `false`, holds only `observed`
   * nodes that are grounded through `observed` nodes, so it is empty when no node
   * carries evidence.
   */
  readonly fresh: string[]
  readonly unresolvedCycleNodes: string[]
  readonly provenInvalidNodes?: string[]
  /**
   * EG-10: nodes that need review but are not proven invalid.
   */
  readonly possibleImpactNodes?: string[]
  /**
   * EG-10: live nodes that are neither affected nor certified fresh. Only an
   * incomplete manifest has any. Together with `fresh`, `possibleImpactNodes`
   * and `provenInvalidNodes` this lists every declared node exactly once.
   */
  readonly uncertifiedNodes?: string[]
  /** EG-09: edges into a node that came back. Disjoint from every other edge list. */
  readonly restoredInputEdges?: RestoredInputEdge[]
  /**
   * EG-10: one grounded support per fresh node. Following `via` reaches a node
   * with no dependencies in finitely many steps, so a cycle never supports itself.
   */
  readonly grounding?: GroundingStep[]
  /** EG-14b: present only when the snapshot holds a node whose dependencies are not known. */
  readonly unresolvedLineageNodes?: string[]
}

export type LifecycleCausalPath = CausalPath & {
  /** Derived from the root kind and depth: a deleted root yields a deletion cause. */
  readonly cause?: LifecycleImpactCause
}

/** One step of a grounded derivation. `via` is `null` for a node with no dependencies. */
export type GroundingStep = {
  readonly id: string
  readonly via: string | null
  /** Group whose satisfaction completed the grounding, or `null` when `via` is `null`. */
  readonly groupIndex: number | null
  /** Length of the `via` chain down to a node with no dependencies. */
  readonly depth: number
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
 * Throws `unconfirmed deletion` when `complete` is `false` and a change carries
 * no `evidence`.
 */
export function applyDeletion(
  graph: LifecycleAlternativeGraph,
  changes: readonly (DeleteChange | ConfirmedAbsenceChange)[],
): LifecycleAlternativeGraph
export function applyDeletion(
  graph: LifecycleVersionedGraph,
  changes: readonly (DeleteChange | ConfirmedAbsenceChange)[],
): LifecycleVersionedGraph
export function applyDeletion(
  graph: LifecycleGraph,
  changes: readonly (DeleteChange | ConfirmedAbsenceChange)[],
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
  /**
   * EG-14b: mark every node that came back and declares no dependencies as
   * `lineage: 'unresolved'`. For snapshots written by 0.2, which dropped the
   * dependencies of a deleted node. Default `false`.
   */
  readonly unresolvedRestorations?: boolean | undefined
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

// EG-09: Restoration and reappearance, separate from regained visibility
//
// A node that was deleted and comes back is a new incarnation: its `generation`
// rises above the tombstone's and above every generation an edge into it
// claims. An edge records the generation it was approved against in
// `consumedGeneration`. A mismatch invalidates the approval even when the
// version strings are identical; only `reverifyInputs` reinstates it.
// Regaining visibility of a node whose version was unknown is not a new
// incarnation and invalidates nothing by itself.

export type RestorationKind = 'restore' | 'reappear'

/** `restoredNode`: the node itself came back. `restoredInput`: a direct input did. */
export type RestorationCause = 'restoredNode' | 'restoredInput' | 'restoredUpstream'

/**
 * The deleted node is brought back as the same thing (for example from a backup).
 * When `to` is the deleted version and the tombstone records its dependencies,
 * they come back exactly as they were approved. Otherwise the node comes back
 * with `lineage: 'unresolved'` (EG-14b).
 */
export type RestoreChange = {
  readonly scope: string
  readonly id: string
  readonly kind: 'restore'
  readonly to: string
  readonly from?: never
}

/**
 * Something appears again under the id of a deleted node. No continuity is
 * claimed, so it always comes back with `lineage: 'unresolved'` (EG-14b).
 */
export type ReappearChange = {
  readonly scope: string
  readonly id: string
  readonly kind: 'reappear'
  readonly to: string
  readonly from?: never
}

/** A node whose version was unknown is observed again. Incomplete manifests only. */
export type RegainVisibilityChange = {
  readonly scope: string
  readonly id: string
  readonly kind: 'regainVisibility'
  readonly to: string
  readonly from?: never
}

/** A node's current version can no longer be observed. Incomplete manifests only. */
export type LoseVisibilityChange = {
  readonly scope: string
  readonly id: string
  readonly kind: 'loseVisibility'
  readonly from: string
  readonly to?: never
}

export type EffectiveRestorationChange = {
  readonly scope: string
  readonly id: string
  readonly kind: RestorationKind
  readonly to: string
}

export type EffectiveVisibilityChange =
  | { readonly scope: string; readonly id: string; readonly kind: 'regainVisibility'; readonly to: string }
  | { readonly scope: string; readonly id: string; readonly kind: 'loseVisibility'; readonly from: string }

export type RestorationRecord = {
  readonly id: string
  readonly kind: RestorationKind
  readonly to: string
  /** Generation the node will have once the change is applied. */
  readonly generation: number
  readonly deletedFromVersion: string | null
  /** `true` when `to` equals the deleted version. Approvals are still invalidated. */
  readonly sameVersionAsDeleted: boolean
}

/**
 * An edge approved against an earlier incarnation of its input. Never fresh,
 * never stale: the versions may even be identical.
 */
export type RestoredInputEdge = {
  readonly from: string
  readonly to: string
  readonly consumedVersion: string | null
  readonly currentVersion: string | null
  readonly consumedGeneration: number
  readonly currentGeneration: number
  readonly restoration: RestorationKind | null
  readonly versionMatches: boolean
  readonly status: 'restoredInput'
  readonly approvalInvalidated: true
  /** `true` when the restoration is a proposed change rather than recorded state. */
  readonly proposed: boolean
}

export type VersionedLifecycleInput = VersionedInput & {
  /** Generation of the input this edge was approved against. Absent means 0. */
  readonly consumedGeneration?: number | undefined
  /** `true` when an earlier approval lapsed under `strictApprovals` and has not yet been re-verified. */
  readonly lapsed?: boolean | undefined
}

/**
 * Apply any mix of changes and return the next snapshot. Updates move the
 * version and leave consumer edges alone (they become stale). Deletions become
 * tombstones. Restorations and reappearances raise the generation.
 */
export function applyChanges(
  graph: LifecycleAlternativeGraph,
  changes: readonly GraphChange[],
): LifecycleAlternativeGraph
export function applyChanges(
  graph: LifecycleVersionedGraph,
  changes: readonly GraphChange[],
): LifecycleVersionedGraph
export function applyChanges(graph: LifecycleGraph, changes: readonly GraphChange[]): LifecycleGraph

export type ReverifyRequest = {
  /** The consumer that was re-checked. */
  readonly id: string
  /** Inputs it was re-checked against. Absent means every live input with a known version. */
  readonly inputs?: readonly string[] | undefined
}

/**
 * Record that a consumer was re-verified against the current version and
 * generation of its inputs. This is the only way an invalidated approval is
 * reinstated. Versioned and alternatives snapshots only.
 */
export function reverifyInputs(
  graph: LifecycleAlternativeGraph,
  request: ReverifyRequest,
): LifecycleAlternativeGraph
export function reverifyInputs(
  graph: LifecycleVersionedGraph,
  request: ReverifyRequest,
): LifecycleVersionedGraph

// EG-14b: Dependencies of a node that came back

export type RewireRequest = {
  /** The live node whose dependencies are declared. */
  readonly id: string
  /** Standard and versioned snapshots. An empty list says that the node is a source. */
  readonly inputs?: readonly (string | VersionedLifecycleInput)[] | undefined
  /** Alternatives snapshots. An empty list says that the node is a source. */
  readonly groups?: readonly LifecycleDependencyGroup[] | undefined
}

/**
 * State what a live node depends on, replacing what it declared before. This is
 * the only way to resolve `lineage: 'unresolved'`. Each edge is an approval of
 * the version and generation it names.
 */
export function rewireInputs(
  graph: LifecycleAlternativeGraph,
  request: RewireRequest,
): LifecycleAlternativeGraph
export function rewireInputs(
  graph: LifecycleVersionedGraph,
  request: RewireRequest,
): LifecycleVersionedGraph
export function rewireInputs(graph: LifecycleGraph, request: RewireRequest): LifecycleGraph

// EG-13: Append-only history ledger and as-of reconstruction

export type HistorySnapshot = LifecycleGraph | LifecycleVersionedGraph | LifecycleAlternativeGraph

/** One input approval recorded on a stored `reverify` event at append time. */
export type RecordedApproval = {
  readonly id: string
  readonly consumedVersion: string
  readonly consumedGeneration: number
}

/** One node state recorded on a stored `coverage` event for an `'observed'` statement. */
export type RecordedObservation = {
  readonly id: string
  readonly version: string
  readonly generation: number
  readonly inputs?: readonly (string | VersionedLifecycleInput)[] | undefined
  readonly groups?: readonly LifecycleDependencyGroup[] | undefined
}

/** An event that changes the state of the snapshot. */
export type HistoryStateEventInput =
  /** Apply changes to node versions and lifecycle state. */
  | { readonly type: 'change'; readonly changes: readonly GraphChange[]; readonly label?: string | undefined }
  /**
   * A consumer was re-verified against its current inputs. When an earlier
   * revision is later corrected, replay derives the exact approvals from this
   * event's as-recorded timeline (omitting `approved` by default to keep events
   * compact). Caller-supplied `approved` is validated against live state at
   * append time.
   */
  | {
      readonly type: 'reverify'
      readonly id: string
      readonly inputs?: readonly string[] | undefined
      readonly approved?: readonly RecordedApproval[] | undefined
      readonly label?: string | undefined
    }
  /** New nodes were declared. Their ids must be unused. */
  | {
      readonly type: 'declare'
      readonly nodes: HistorySnapshot['nodes']
      readonly label?: string | undefined
    }
  /** A live node's dependencies were replaced. Also resolves an unresolved lineage. */
  | {
      readonly type: 'rewire'
      readonly id: string
      readonly inputs?: readonly (string | VersionedLifecycleInput)[] | undefined
      readonly groups?: readonly LifecycleDependencyGroup[] | undefined
      readonly label?: string | undefined
    }
  /**
   * The manifest became complete or incomplete, or single nodes were observed,
   * lost, or confirmed absent (EG-14). `evidence: null` withdraws a statement.
   * An item takes no other key than `id` and `evidence`. Set
   * `preserveConfirmedAbsences: true` when transitioning from `complete: true`
   * to `complete: false` to carry `evidence: 'confirmedAbsent'` onto existing
   * confirmed tombstones.
   */
  | {
      readonly type: 'coverage'
      readonly complete: boolean
      readonly evidence?:
        | readonly { readonly id: string; readonly evidence: NodeEvidence | AbsenceEvidence | null }[]
        | undefined
      readonly observed?: readonly RecordedObservation[] | undefined
      readonly preserveConfirmedAbsences?: boolean | undefined
      readonly label?: string | undefined
    }

/**
 * A correction never edits the event it corrects. It is appended, and applies
 * only to views whose `knownAt` is at or after the correction.
 * `replacement: null` voids the corrected event. Each correction must leave a
 * history that still replays, so correct a dependent event before the event it
 * depends on.
 */
export type HistoryCorrectionInput = {
  readonly type: 'correction'
  readonly corrects: number
  readonly replacement: HistoryStateEventInput | null
  readonly reason?: string | undefined
  readonly label?: string | undefined
}

export type HistoryEventInput = HistoryStateEventInput | HistoryCorrectionInput

/** Written by `migrateHistoryLedger` only. Revisions before it were recorded by 0.2. */
export type HistoryMigrationEvent = {
  readonly type: 'migration'
  readonly from: 'open-evidence-graph/history@1'
}

export type HistoryEvent = (HistoryEventInput | HistoryMigrationEvent) & { readonly revision: number }

/** Opt-in chained SHA-256 digests over baseline and every stored event. */
export type HistoryIntegrity = {
  readonly algorithm: 'sha256'
  readonly baselineDigest: string
  readonly headDigest: string
  readonly eventDigests: readonly string[]
}

/** Plain frozen JSON. Revision 0 is the baseline; event `n` produces revision `n`. */
export type HistoryLedger = {
  readonly format: 'open-evidence-graph/history@2'
  readonly checkpointInterval: number
  readonly shape: 'standard' | 'versioned' | 'alternatives'
  readonly baseline: HistorySnapshot
  readonly events: readonly HistoryEvent[]
  /** Present when created with `{ integrity: true }`. Verified by `verifyHistoryLedger`. */
  readonly integrity?: HistoryIntegrity | undefined
}

/** A ledger stored by 0.2. Every history function but `migrateHistoryLedger` refuses it. */
export type HistoryLedgerV1 = {
  readonly format: 'open-evidence-graph/history@1'
  readonly checkpointInterval: number
  readonly shape: 'standard' | 'versioned' | 'alternatives'
  readonly baseline: HistorySnapshot
  readonly events: readonly (HistoryEventInput & { readonly revision: number })[]
}

/**
 * EG-14b: upgrade a ledger that 0.2 recorded, by appending one `migration`
 * event. Views up to the old head still give the answer 0.2 gave, marked
 * `recordedUnder`. In every later view a node that came back has unresolved
 * lineage until it is rewired. A current ledger is returned unchanged. A ledger
 * with a view that does not replay, or with an event that 0.2 could not have
 * recorded, throws `invalid ledger`.
 */
export function migrateHistoryLedger(ledger: HistoryLedger | HistoryLedgerV1): HistoryLedger

export type HistoryLedgerOptions = {
  /** Revisions between cached checkpoints. Default 64. */
  readonly checkpointInterval?: number | undefined
  /** Needed only when the baseline declares no edge yet. Default then: `versioned`. */
  readonly shape?: 'standard' | 'versioned' | 'alternatives' | undefined
  /** When `true`, sets `strictApprovals: true` on the baseline so version reversions never silently reinstate lapsed approvals. */
  readonly strictApprovals?: boolean | undefined
  /** When `true`, maintains a browser-safe chained SHA-256 `integrity` record verified by `verifyHistoryLedger`. */
  readonly integrity?: boolean | undefined
}

export function createHistoryLedger(
  baseline: HistorySnapshot,
  options?: HistoryLedgerOptions | undefined,
): HistoryLedger

/** Append events and return a new ledger. Throws without appending when any event does not apply. */
export function appendHistory(
  ledger: HistoryLedger,
  events: readonly HistoryEventInput[],
): HistoryLedger

export type HistoryViewOptions = {
  /**
   * Corrections recorded up to this revision are applied. Default: the
   * requested revision itself, so an old answer never changes when history
   * grows. Pass the ledger head to see history as corrected today.
   */
  readonly knownAt?: number | undefined
}

/**
 * The affected nodes of one point, classified the same way in every shape.
 * The standard shape records no approvals: it reports what a recorded deletion
 * or dangling reference reaches and nothing about an applied update or
 * restoration.
 */
export type HistoryImpactSummary = {
  readonly shape: 'standard' | 'versioned' | 'alternatives'
  readonly complete: boolean
  /** Nodes that need review, in declaration order. */
  readonly affected: string[]
  readonly possibleImpact: string[]
  readonly provenInvalid: string[]
  /** `null` for shapes that cannot certify freshness. */
  readonly fresh: string[] | null
  readonly tombstones: string[]
  readonly approvalInvalidated: string[]
  /** EG-14b: nodes whose dependencies are not known. Present only when there are any. */
  readonly unresolvedLineage?: string[]
}

export type AppliedCorrection = {
  /** Revision of the correction event. */
  readonly revision: number
  readonly corrects: number
  readonly voided: boolean
}

export type HistoryPoint = {
  readonly revision: number
  readonly knownAt: number
  readonly head: number
  readonly snapshot: HistorySnapshot
  readonly impact: HistoryImpactSummary
  readonly appliedCorrections: AppliedCorrection[]
  /**
   * EG-14b: this answer was recorded by 0.2 and is repeated as it was. 0.2 lost
   * the dependencies of a node that came back and could call it fresh.
   */
  readonly recordedUnder?: 'open-evidence-graph/history@1'
}

export function reconstructAsOf(
  ledger: HistoryLedger,
  revision: number,
  options?: HistoryViewOptions | undefined,
): HistoryPoint

export type HistoryPointRef = number | { readonly revision: number; readonly knownAt?: number | undefined }

export type HistoryComparison = {
  readonly from: { readonly revision: number; readonly knownAt: number }
  readonly to: { readonly revision: number; readonly knownAt: number }
  /** These deltas omit ids absent at `to`. A redeclared id is compared with its state at `from`. */
  readonly nodes: {
    readonly added: string[]
    /** Live at `from` and a tombstone at `to`. */
    readonly deleted: string[]
    /** Came back between the two points, by restoration or reappearance. */
    readonly restored: string[]
    readonly versionChanged: { readonly id: string; readonly from: string | null; readonly to: string | null }[]
    /** Live at both points, with other dependencies or a lineage that became known or unknown. */
    readonly dependenciesChanged: string[]
  }
  readonly impact: {
    readonly newlyAffected: string[]
    readonly resolved: string[]
    readonly stillAffected: string[]
    readonly newlyProvenInvalid: string[]
    readonly noLongerProvenInvalid: string[]
    readonly approvalNewlyInvalidated: string[]
    /**
     * No longer flagged at `to`. Every previously flagged input has an effective
     * `reverify` newly visible at `to` and an unlapsed edge matching the input's
     * current known version and generation. Separate checks can cover different inputs.
     */
    readonly approvalReverified: string[]
    /**
     * All other flags that disappeared, including withdrawn lapses, dropped
     * edges, deletions and backward comparisons. The node may still be stale.
     */
    readonly approvalEvidenceRemoved: string[]
  }
}

export function compareHistoryPoints(
  ledger: HistoryLedger,
  from: HistoryPointRef,
  to: HistoryPointRef,
): HistoryComparison

export type CorrectionReplay = {
  /** The ledger with the corrections appended. The input ledger is unchanged. */
  readonly ledger: HistoryLedger
  readonly appended: number[]
  /** Earliest corrected revision, or `null` when `corrections` is empty. */
  readonly firstCorrectedRevision: number | null
  /** For each revision from the first corrected one up to the old head. */
  readonly revisions: {
    readonly revision: number
    /** `true` when the corrected view differs from what was recorded at the time. */
    readonly changed: boolean
    readonly asRecorded: HistoryImpactSummary
    readonly asCorrected: HistoryImpactSummary
  }[]
}

/**
 * Append corrections atomically and report how each affected revision reads
 * once corrected. Earlier as-recorded answers are unchanged by construction.
 */
export function replayCorrections(
  ledger: HistoryLedger,
  corrections: readonly Omit<HistoryCorrectionInput, 'type'>[],
): CorrectionReplay

export type HistoryVerificationOptions = {
  /** Trusted head digest previously obtained from `computeLedgerDigest(ledger)`. */
  readonly expectedDigest?: string | undefined
  /** Trusted head revision count stored apart from the ledger JSON. */
  readonly expectedHead?: number | undefined
}

export type HistoryVerification = {
  readonly ok: boolean
  /** Number of (revision, knownAt) views compared. */
  readonly checked: number
  readonly mismatches: { readonly revision: number; readonly knownAt: number }[]
  /** Computed chained SHA-256 head digest. Present when `ledger.integrity` or verification options are used. */
  readonly digest?: string
  /** `true` when the integrity chain and any supplied expected digest/head match. Present with `digest`. */
  readonly integrityOk?: boolean
}

/**
 * Compute the deterministic, browser-safe chained SHA-256 head digest over a
 * ledger's baseline and every stored event in revision order. Store
 * `(head, digest)` apart and pass it to `verifyHistoryLedger` on reload to
 * detect changed events, removed events, swapped pairs, or baseline edits.
 */
export function computeLedgerDigest(ledger: HistoryLedger): string

/**
 * Compare what the ledger gives for every revision, as recorded and as
 * corrected, with a second, independent replay from the baseline. Without
 * `ledger.integrity` or `options`, this checks schema, event validity, and that
 * reconstruction only. An embedded `{ integrity: true }` block
 * detects accidental damage (in-place edits without updating the chain) only;
 * it does not detect a dropped tail whose digests were removed or a stripped
 * `integrity` block. To detect removed events or deliberate edits on a
 * deserialized ledger, store `{ expectedDigest, expectedHead }` apart and pass
 * both here.
 */
export function verifyHistoryLedger(
  ledger: HistoryLedger,
  options?: HistoryVerificationOptions | undefined,
): HistoryVerification

// EG-17: a conditional review plan; no changes or approvals are persisted.
export type ReviewOptions = {
  readonly inferredEdges?: readonly { readonly from: string; readonly to: string }[] | undefined
  readonly maxPathNodes?: number | undefined
  readonly maxDownstreamWork?: number | undefined
}

export type ReviewItem = {
  readonly id: string
  readonly tier: 'mustCheck' | 'afterUpstream' | 'blocked'
  readonly mustCheckFirst: boolean
  /** Conditional on checking the entire frontier without changing any output version. */
  readonly clearsIfUnchanged: boolean
  readonly clearance: 'certified' | 'uncertified' | null
  readonly reasons: string[]
  readonly shortestPath: string[]
  /** Number of edges, including any omitted by the path budget. */
  readonly shortestPathLength: number
  readonly pathTruncated: boolean
  readonly downstreamAffected: number | null
  readonly assessment: 'possibleImpact' | 'provenInvalid'
  readonly provenInvalid: boolean
  readonly needsConfirmation: boolean
  readonly inferredInputs: string[]
  readonly action: 'confirmInput' | 'rewire' | 'replaceInput' | 'recoverVersion' | 'reverify'
    | 'resolveCycle' | 'waitForUpstream' | 'none'
}

export type ReviewPlan = {
  readonly shape: 'standard' | 'versioned' | 'alternatives'
  readonly complete: boolean
  readonly items: ReviewItem[]
  readonly totalCount: number
  readonly mustCheckFirstCount: number
  readonly clearsIfUnchangedCount: number
  readonly uncertifiedIfUnchangedCount: number
  readonly blockedCount: number
  /** Upper bound among currently listed items outside the first checks. Replan on change. */
  readonly remainingIfChangedCount: number
  readonly needsConfirmationCount: number
  readonly truncated: { readonly paths: boolean; readonly downstream: boolean }
}

export function planReview(
  graph: HistorySnapshot,
  changes?: readonly GraphChange[] | undefined,
  options?: ReviewOptions | undefined,
): ReviewPlan

// EG-18: Incremental evaluator handle for repeated speculative evaluations and mutations

export type IncrementalGraphShape = 'standard' | 'versioned' | 'alternatives'

export type IncrementalGraphOptions = {
  /** Selects `impact`, `validateSnapshot`, or `evaluateAlternatives`. Inferred from the snapshot when omitted. */
  readonly shape?: IncrementalGraphShape | undefined
}

export type IncrementalEvalStats = {
  readonly mode: 'incremental' | 'full'
  readonly visitedNodes: number
  readonly visitedEdges: number
}

export type IncrementalStandardGraph = {
  readonly shape: 'standard'
  /** Current evaluator when different from the initial shape. */
  readonly rewiredShape?: 'versioned' | undefined
  evaluate(changes?: readonly GraphChange[] | undefined): ImpactResult | LifecycleImpactResult
  applyChanges(changes: readonly GraphChange[]): void
  reverifyInputs(request: ReverifyRequest): void
  rewireInputs(request: RewireRequest): void
  snapshot(): LifecycleGraph
  stats(): IncrementalEvalStats
}

export type IncrementalVersionedGraph = {
  readonly shape: 'versioned'
  /** Current evaluator when different from the initial shape. */
  readonly rewiredShape?: 'standard' | undefined
  evaluate(
    changes?: readonly GraphChange[] | undefined,
  ): SnapshotValidationResult | LifecycleSnapshotValidationResult
  applyChanges(changes: readonly GraphChange[]): void
  reverifyInputs(request: ReverifyRequest): void
  rewireInputs(request: RewireRequest): void
  snapshot(): LifecycleVersionedGraph
  stats(): IncrementalEvalStats
}

export type IncrementalAlternativeGraph = {
  readonly shape: 'alternatives'
  evaluate(
    changes?: readonly GraphChange[] | undefined,
  ): AlternativeEvaluationResult | LifecycleAlternativeEvaluationResult
  applyChanges(changes: readonly GraphChange[]): void
  reverifyInputs(request: ReverifyRequest): void
  rewireInputs(request: RewireRequest): void
  snapshot(): LifecycleAlternativeGraph
  stats(): IncrementalEvalStats
}

/** An edgeless rewire can change the runtime shape. Check shape again after rewiring. */
export type IncrementalGraph =
  | IncrementalStandardGraph
  | IncrementalVersionedGraph
  | IncrementalAlternativeGraph

export function createIncrementalGraph(
  graph: LifecycleAlternativeGraph,
  options?: { readonly shape?: 'alternatives' | undefined } | undefined,
): IncrementalAlternativeGraph
export function createIncrementalGraph(
  graph: LifecycleVersionedGraph,
  options?: { readonly shape?: 'versioned' | undefined } | undefined,
): IncrementalVersionedGraph
export function createIncrementalGraph(
  graph: LifecycleGraph,
  options: { readonly shape: 'standard' },
): IncrementalStandardGraph
export function createIncrementalGraph(
  graph: HistorySnapshot,
  options?: IncrementalGraphOptions | undefined,
): IncrementalGraph
