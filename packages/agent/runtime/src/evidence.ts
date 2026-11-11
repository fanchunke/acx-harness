/** Turn-local identities for the exact evidence snapshots shown to the model. */

/** An admitted and already bounded knowledge passage, with no source-access data. */
export interface KnowledgeEvidenceInput {
  readonly chunkId: string
  readonly documentId: string
  readonly knowledgeBaseId: string
  readonly documentName: string
  readonly text: string
  readonly score: number
}

/** An immutable passage identified consistently across searches in one turn. */
export interface RegisteredKnowledgeEvidence extends KnowledgeEvidenceInput {
  readonly sourceId: string
}

/** Outcome of one completed knowledge search, distinct from model answer quality. */
export type KnowledgeSearchOutcome = 'nonempty' | 'empty' | 'unavailable' | 'denied'

/** Aggregate retrieval state; individual outcomes retain partial failures. */
export type EvidenceStatus = 'not_searched' | KnowledgeSearchOutcome

const STATUS_PRIORITY: Readonly<Record<EvidenceStatus, number>> = {
  not_searched: 0, empty: 1, unavailable: 2, denied: 3, nonempty: 4,
}

/** Keep confirmed evidence and authorization failures visible across later searches. */
export function mergeEvidenceStatus(current: EvidenceStatus, next: EvidenceStatus): EvidenceStatus {
  return STATUS_PRIORITY[next] > STATUS_PRIORITY[current] ? next : current
}

/** Classify stable tool error codes without inspecting remote messages or credentials. */
export function knowledgeFailureOutcome(code: unknown): 'denied' | 'unavailable' {
  return code === 'KNOWLEDGE_ACCESS_DENIED' || code === 'KNOWLEDGE_SCOPE_VIOLATION'
    ? 'denied' : 'unavailable'
}

/** Allocate a fresh instance per turn; identities must never span user turns. */
export class TurnEvidenceRegistry {
  private readonly snapshots = new Map<string, RegisteredKnowledgeEvidence>()
  private readonly identities = new Map<string, string>()
  private readonly searchOutcomes: KnowledgeSearchOutcome[] = []

  /** Opaque citation labels available in this turn, in first-seen order. */
  public get sourceIds(): readonly string[] {
    return Object.freeze([...this.snapshots.keys()])
  }

  /** Retrieval outcomes in execution order, including failures after useful results. */
  public get outcomes(): readonly KnowledgeSearchOutcome[] {
    return Object.freeze([...this.searchOutcomes])
  }

  /** Useful evidence wins; without it, failures are never described as an empty search. */
  public get status(): EvidenceStatus {
    return this.searchOutcomes.reduce<EvidenceStatus>(mergeEvidenceStatus, 'not_searched')
  }

  /** Find the frozen snapshot admitted for one citation label. */
  public get(sourceId: string): RegisteredKnowledgeEvidence | undefined {
    return this.snapshots.get(sourceId)
  }

  /** Register only passages actually included in the model-visible tool result. */
  public register(evidence: readonly KnowledgeEvidenceInput[]): readonly RegisteredKnowledgeEvidence[] {
    // Validate the whole result before mutating the turn's evidence ledger.
    for (const item of evidence) validateEvidence(item)
    const registered = evidence.map((item) => {
      const identity = JSON.stringify([
        item.knowledgeBaseId,
        item.documentId,
        item.chunkId,
        item.text,
      ])
      const existingId = this.identities.get(identity)
      if (existingId !== undefined) return this.snapshots.get(existingId)!

      const sourceId = `K${this.snapshots.size + 1}`
      // Deliberately enumerate fields: callers may carry raw URLs, file IDs or access tokens.
      const snapshot: RegisteredKnowledgeEvidence = Object.freeze({
        sourceId,
        chunkId: item.chunkId,
        documentId: item.documentId,
        knowledgeBaseId: item.knowledgeBaseId,
        documentName: item.documentName,
        text: item.text,
        score: item.score,
      })
      this.snapshots.set(sourceId, snapshot)
      this.identities.set(identity, sourceId)
      return snapshot
    })
    this.searchOutcomes.push(registered.length === 0 ? 'empty' : 'nonempty')
    return Object.freeze(registered)
  }

  /** Record an attempted search that produced no usable evidence due to failure. */
  public recordFailure(outcome: 'unavailable' | 'denied'): void {
    this.searchOutcomes.push(outcome)
  }
}

function validateEvidence(item: KnowledgeEvidenceInput): void {
  if (item.chunkId.length === 0 || item.documentId.length === 0 || item.knowledgeBaseId.length === 0) {
    throw new TypeError('knowledge evidence requires chunk, document and knowledge-base identities')
  }
  if (item.text.trim().length === 0) {
    throw new TypeError('knowledge evidence must contain model-visible text')
  }
  if (!Number.isFinite(item.score) || item.score < 0 || item.score > 1) {
    throw new TypeError('knowledge evidence score must be between zero and one')
  }
}
