/** Domain values shared by the ACX Agent runtime and its backend adapter. */

import { HarnessError } from '@deepseek-ai/dsh-llm'
import type {
  AppId,
  KnowledgeBaseId,
  KnowledgeChunkId,
  KnowledgeDocumentId,
  TaskSopId,
  TenantId,
  UserId,
} from './brand.js'

/** Trusted identities selecting one tenant App and business session. */
export interface AcxAppBinding {
  readonly tenantId: TenantId
  readonly appId: AppId
  readonly userId: UserId
  readonly channel: string
}

/** Delegated backend authorization that must never enter durable model state. */
export interface AcxBackendAccess {
  readonly authorization: string
}

/** Frozen request metadata admitted by a trusted ingress. */
export type AcxUserMetadata = Readonly<Record<string, string>>

/** Current values used while resolving one user turn. */
export interface AcxTurnResolutionInput {
  readonly userMetadata: AcxUserMetadata
  readonly access?: AcxBackendAccess
}

/** ACX conversation mode recorded on an App. */
export type AcxConversationMode = 'strategy' | 'agent'

/** Application fields needed by the Agent runtime. */
export interface AcxApp {
  readonly id: AppId
  readonly tenantId: TenantId
  readonly name: string
  readonly description?: string
  readonly timezone?: string
  readonly conversationMode: AcxConversationMode
}

/** Persona fields that guide every capability used by the Agent. */
export interface AcxPersona {
  readonly name?: string
  readonly description?: string
  readonly tone?: string
  readonly responsibilities?: string
  readonly handoverConditions?: string
  readonly historyUserTurns?: number
}

/** Weekday names used by optional selection schedules. */
export type AcxWeekday =
  | 'monday'
  | 'tuesday'
  | 'wednesday'
  | 'thursday'
  | 'friday'
  | 'saturday'
  | 'sunday'

/** Time conditions evaluated in the App timezone. */
export interface AcxSelectionSchedule {
  readonly startsAtUnixSeconds?: string
  readonly endsAtUnixSeconds?: string
  readonly dailyStartSecond?: number
  readonly dailyEndSecond?: number
  readonly activeWeekdays?: readonly AcxWeekday[]
}

/** One request tag group that must match. */
export interface AcxRequiredTagGroup {
  readonly groupKey: string
  readonly anyOfTagIds: readonly string[]
}

/** Optional availability policy shared by knowledge bases and Task SOPs. */
export interface AcxSelectionPolicy {
  readonly scheduleAlternatives?: readonly AcxSelectionSchedule[]
  readonly requiredTagGroups?: readonly AcxRequiredTagGroup[]
}

/** One knowledge base available to the current App. */
export interface AcxKnowledgeBase {
  readonly id: KnowledgeBaseId
  readonly name: string
  readonly description?: string
  readonly enabled: boolean
  readonly selectionPolicy?: AcxSelectionPolicy
}

/** A declarative action that a future trusted Task SOP executor may expose. */
export interface TaskActionDescriptor {
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
}

/** Agent instructions selected by when-to-use guidance, not a workflow graph. */
export interface TaskSop {
  readonly id: TaskSopId
  readonly name: string
  readonly whenToUse: string
  readonly instructions: string
  readonly enabled: boolean
  readonly selectionPolicy?: AcxSelectionPolicy
  readonly actions: readonly TaskActionDescriptor[]
  readonly knowledgeBaseIds: readonly KnowledgeBaseId[]
}

/** Immutable business context resolved once for one user turn. */
export interface AcxTurnContext {
  readonly app: AcxApp
  readonly persona?: AcxPersona
  readonly knowledgeBases: readonly AcxKnowledgeBase[]
  readonly taskSops: readonly TaskSop[]
  readonly resolvedAt: number
}

/** Model-selectable inputs for one semantic knowledge search. */
export interface KnowledgeSearchRequest {
  readonly query: string
  readonly maxResults: number
  readonly minScore: number
}

/** Runtime-owned scope for one knowledge search. */
export interface KnowledgeSearchContext {
  readonly appId: AppId
  readonly allowedKnowledgeBaseIds: readonly KnowledgeBaseId[]
  readonly appTimezone?: string
  readonly userMetadata: AcxUserMetadata
  readonly access: AcxBackendAccess
}

/** One normalized, citeable knowledge chunk. */
export interface KnowledgeChunk {
  readonly id: KnowledgeChunkId
  readonly documentId: KnowledgeDocumentId
  readonly knowledgeBaseId: KnowledgeBaseId
  readonly documentName: string
  readonly documentUrl: string
  readonly documentFileId: string
  readonly text: string
  readonly score: number
}

/** Stable failures owned by ACX knowledge search. */
export type KnowledgeErrorCode =
  | 'KNOWLEDGE_BACKEND_UNAVAILABLE'
  | 'KNOWLEDGE_BACKEND_FAILURE'
  | 'KNOWLEDGE_ACCESS_DENIED'
  | 'KNOWLEDGE_INVALID_RESPONSE'
  | 'KNOWLEDGE_SCOPE_VIOLATION'

/** Typed knowledge failure retained in DSH tool results. */
export class KnowledgeError extends HarnessError {
  /** Create a non-sensitive knowledge error. */
  constructor(message: string, code: KnowledgeErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'KnowledgeError'
  }
}

/** Deployment adapter for current ACX Agent context and knowledge retrieval. */
export interface AcxAgentBackend {
  /** Resolve current Persona, knowledge bases, and Task SOPs without cross-turn caching. */
  resolveTurnContext(
    binding: AcxAppBinding,
    input: AcxTurnResolutionInput,
    signal: AbortSignal,
  ): Promise<AcxTurnContext>

  /** Search only the knowledge bases allowed by the supplied turn. */
  searchKnowledge(
    request: KnowledgeSearchRequest,
    context: KnowledgeSearchContext,
    signal: AbortSignal,
  ): Promise<readonly KnowledgeChunk[]>
}
