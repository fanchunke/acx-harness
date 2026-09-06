/** ACX identifiers used by the Agent runtime. */

import { brandString, type Branded } from '@deepseek-ai/dsh-brand'

/** Identifies one ACX tenant. */
export type TenantId = Branded<'TenantId'>
/** Brand an admitted tenant identifier. */
export const TenantId = (value: string): TenantId => brandString<TenantId>(value)

/** Identifies one ACX application. */
export type AppId = Branded<'AppId'>
/** Brand an admitted application identifier. */
export const AppId = (value: string): AppId => brandString<AppId>(value)

/** Identifies one ACX end user. */
export type UserId = Branded<'UserId'>
/** Brand an admitted user identifier. */
export const UserId = (value: string): UserId => brandString<UserId>(value)

/** Identifies one ACX knowledge base. */
export type KnowledgeBaseId = Branded<'KnowledgeBaseId'>
/** Brand an admitted knowledge-base identifier. */
export const KnowledgeBaseId = (value: string): KnowledgeBaseId =>
  brandString<KnowledgeBaseId>(value)

/** Identifies one ACX task SOP. */
export type TaskSopId = Branded<'TaskSopId'>
/** Brand an admitted task-SOP identifier. */
export const TaskSopId = (value: string): TaskSopId => brandString<TaskSopId>(value)

/** Identifies one retrieved knowledge chunk. */
export type KnowledgeChunkId = Branded<'KnowledgeChunkId'>
/** Brand an admitted chunk identifier. */
export const KnowledgeChunkId = (value: string): KnowledgeChunkId =>
  brandString<KnowledgeChunkId>(value)

/** Identifies one source document. */
export type KnowledgeDocumentId = Branded<'KnowledgeDocumentId'>
/** Brand an admitted document identifier. */
export const KnowledgeDocumentId = (value: string): KnowledgeDocumentId =>
  brandString<KnowledgeDocumentId>(value)
