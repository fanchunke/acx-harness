import { createHash } from 'node:crypto'
import type { KnowledgeBaseId, TaskSopId } from './brand.js'
import type { AcxTurnContext, TaskSop } from './types.js'

/** A continuation hint only; each turn must admit the current catalog again. */
export interface TaskSopSelection {
  readonly id: TaskSopId
  readonly fingerprint: string
}

/** Correlates one proposed selection with its committed tool result. */
export interface TaskSopChange {
  readonly token: number
  readonly taskId: string | null
}

export type TaskSopSummary = Readonly<Pick<TaskSop, 'id' | 'name' | 'whenToUse'>>
export type ActiveTaskSop = Readonly<Pick<TaskSop, 'id' | 'name' | 'whenToUse' | 'instructions' | 'knowledgeBaseIds'>>

/** A safe task availability or transition failure for the model-facing tool. */
export class TaskSopError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TaskSopError'
  }
}

interface AdmittedTask {
  readonly task: ActiveTaskSop
  readonly selection: TaskSopSelection
}

/** A frozen catalog with tool-result commit and next-step activation barriers. */
export class TurnTaskSops {
  readonly catalog: readonly TaskSopSummary[]
  private readonly tasks = new Map<string, AdmittedTask>()
  private readonly appKnowledgeBaseIds: readonly KnowledgeBaseId[]
  private committed: AdmittedTask | undefined
  private effective: AdmittedTask | undefined
  private pending: TaskSopChange | undefined
  private awaitingNextStep = false
  private ready = false
  private nextToken = 0

  constructor(context: AcxTurnContext, previous?: TaskSopSelection) {
    if (context.taskSops.length > 32) throw new TaskSopError('Task SOP catalog exceeds 32 entries')
    if (context.knowledgeBases.length > 1_000) throw new TaskSopError('App knowledge scope exceeds 1000 entries')
    const appIds = new Set<KnowledgeBaseId>()
    for (const knowledgeBase of context.knowledgeBases) {
      if (knowledgeBase.enabled !== true) continue
      requireText(knowledgeBase.id, 128, 'knowledge-base ID')
      appIds.add(knowledgeBase.id)
    }
    this.appKnowledgeBaseIds = Object.freeze([...appIds])

    const seenIds = new Set<string>()
    const catalog: TaskSopSummary[] = []
    for (const candidate of context.taskSops) {
      requireText(candidate.id, 128, 'Task SOP ID')
      if (seenIds.has(candidate.id)) throw new TaskSopError('Task SOP catalog contains a duplicate ID')
      seenIds.add(candidate.id)
      // Conditions and business actions require contracts outside this read-only slice.
      if (candidate.enabled !== true || !Array.isArray(candidate.actions)
        || candidate.actions.length !== 0 || candidate.selectionPolicy !== undefined) continue
      requireText(candidate.name, 128, 'Task SOP name')
      requireText(candidate.whenToUse, 1_000, 'Task SOP discovery guidance')
      requireText(candidate.instructions, 16_000, 'Task SOP instructions')
      if (candidate.knowledgeBaseIds.length > 1_000) throw new TaskSopError('Task SOP knowledge scope exceeds 1000 entries')
      const knowledgeBaseIds = candidate.knowledgeBaseIds.map((id) => {
        requireText(id, 128, 'Task SOP knowledge-base ID')
        return id
      })
      const task: ActiveTaskSop = Object.freeze({
        id: candidate.id,
        name: candidate.name,
        whenToUse: candidate.whenToUse,
        instructions: candidate.instructions,
        knowledgeBaseIds: Object.freeze(knowledgeBaseIds),
      })
      const fingerprint = createHash('sha256').update(JSON.stringify([
        task.id, task.name, task.whenToUse, task.instructions, task.knowledgeBaseIds,
      ])).digest('hex')
      const admitted: AdmittedTask = Object.freeze({
        task,
        selection: Object.freeze({ id: task.id, fingerprint }),
      })
      this.tasks.set(task.id, admitted)
      catalog.push(Object.freeze({ id: task.id, name: task.name, whenToUse: task.whenToUse }))
    }
    this.catalog = Object.freeze(catalog)
    const prior = previous === undefined ? undefined : this.tasks.get(previous.id)
    if (prior !== undefined && prior.selection.fingerprint === previous?.fingerprint) this.committed = prior
  }

  get selection(): TaskSopSelection | undefined {
    return this.committed?.selection
  }

  get activeTask(): ActiveTaskSop | undefined {
    return this.effective?.task
  }

  get knowledgeBaseIds(): readonly KnowledgeBaseId[] {
    const task = this.effective?.task
    if (task === undefined) return this.appKnowledgeBaseIds
    const taskIds = new Set(task.knowledgeBaseIds)
    return Object.freeze(this.appKnowledgeBaseIds.filter(id => taskIds.has(id)))
  }

  /** Promote only committed selection; a failed tool cannot change the effective scope. */
  beginStep(): boolean {
    if (this.pending !== undefined) throw new TaskSopError('Task SOP change has not been committed')
    const changed = this.effective !== this.committed
    this.effective = this.committed
    this.awaitingNextStep = false
    this.ready = true
    return changed
  }

  prepare(taskId: string | null): TaskSopChange {
    this.assertReady()
    if (taskId !== null && !this.tasks.has(taskId)) throw new TaskSopError('Task SOP is unavailable')
    this.pending = Object.freeze({ token: ++this.nextToken, taskId })
    return this.pending
  }

  accept(change: TaskSopChange): void {
    if (!this.matchesPending(change)) return
    this.committed = change.taskId === null ? undefined : this.tasks.get(change.taskId)
    this.pending = undefined
    this.awaitingNextStep = true
  }

  reject(change: TaskSopChange): void {
    if (this.matchesPending(change)) this.pending = undefined
  }

  assertReady(): void {
    if (!this.ready || this.pending !== undefined || this.awaitingNextStep) {
      throw new TaskSopError('Task SOP selection must be applied in the next model step')
    }
  }

  private matchesPending(change: TaskSopChange): boolean {
    return this.pending !== undefined && change.token === this.pending.token && change.taskId === this.pending.taskId
  }
}

function requireText(value: string, limit: number, field: string): void {
  if (typeof value !== 'string' || value.trim().length === 0 || Array.from(value).length > limit) {
    throw new TaskSopError(`${field} must contain 1 through ${limit} Unicode code points`)
  }
}
