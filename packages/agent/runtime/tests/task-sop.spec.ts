import { describe, expect, it } from 'vitest'
import { AppId, KnowledgeBaseId, TaskSopId, TenantId } from '../src/brand.js'
import { TaskSopError, TurnTaskSops } from '../src/task-sop.js'
import type { AcxTurnContext, TaskSop } from '../src/types.js'

function task(overrides: Partial<TaskSop> = {}): TaskSop {
  return {
    id: TaskSopId('refund'),
    name: 'Refund guidance',
    whenToUse: 'The user asks about a refund.',
    instructions: 'Ask for {{order_number}} before explaining the policy.',
    enabled: true,
    actions: [],
    knowledgeBaseIds: [KnowledgeBaseId('10')],
    ...overrides,
  }
}

function context(taskSops: readonly TaskSop[] = [task()]): AcxTurnContext {
  return {
    app: { id: AppId('app-1'), tenantId: TenantId('tenant-1'), name: 'Support', conversationMode: 'agent' },
    knowledgeBases: [
      { id: KnowledgeBaseId('10'), name: 'Refund policy', enabled: true },
      { id: KnowledgeBaseId('11'), name: 'Disabled', enabled: false },
      { id: KnowledgeBaseId('12'), name: 'Shipping policy', enabled: true },
    ],
    taskSops,
    resolvedAt: 1,
  }
}

function select(state: TurnTaskSops, taskId = 'refund'): void {
  state.beginStep()
  state.accept(state.prepare(taskId))
  state.beginStep()
}

describe('TurnTaskSops', () => {
  it('discovers only unconditional tasks without actions and never exposes instructions in the catalog', () => {
    const state = new TurnTaskSops(context([
      task(),
      task({ id: TaskSopId('disabled'), enabled: false }),
      task({ id: TaskSopId('conditional'), selectionPolicy: {} }),
      task({ id: TaskSopId('scheduled'), selectionPolicy: { scheduleAlternatives: [] } }),
      task({ id: TaskSopId('action'), actions: [{ name: 'refund', description: 'Refund order', inputSchema: {} }] }),
    ]))

    expect(state.catalog).toEqual([{ id: 'refund', name: 'Refund guidance', whenToUse: 'The user asks about a refund.' }])
    expect(JSON.stringify(state.catalog)).not.toContain('instructions')
    expect(JSON.stringify(state.catalog)).not.toContain('order_number')
    state.beginStep()
    for (const id of ['disabled', 'conditional', 'scheduled', 'action', 'missing']) {
      expect(() => state.prepare(id)).toThrow(TaskSopError)
    }
    expect(() => state.assertReady()).not.toThrow()
  })

  it('commits a matching tool result and applies it only at the next step', () => {
    const state = new TurnTaskSops(context())
    expect(() => state.assertReady()).toThrow(TaskSopError)
    expect(() => state.prepare('refund')).toThrow(TaskSopError)
    expect(state.beginStep()).toBe(false)
    const change = state.prepare('refund')

    expect(Object.isFrozen(change)).toBe(true)
    expect(state.selection).toBeUndefined()
    expect(state.activeTask).toBeUndefined()
    expect(state.knowledgeBaseIds).toEqual(['10', '12'])
    expect(() => state.assertReady()).toThrow(TaskSopError)
    expect(() => state.prepare(null)).toThrow(TaskSopError)
    expect(() => state.beginStep()).toThrow(TaskSopError)
    state.accept({ ...change, token: change.token + 1 })
    state.reject({ ...change, taskId: null })
    expect(state.selection).toBeUndefined()
    expect(() => state.beginStep()).toThrow(TaskSopError)

    state.accept(change)
    expect(state.selection).toMatchObject({ id: 'refund', fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u) })
    expect(JSON.stringify(state.selection)).not.toContain('order_number')
    expect(state.activeTask).toBeUndefined()
    expect(() => state.assertReady()).toThrow(TaskSopError)
    state.accept(change)
    state.reject(change)
    expect(() => state.assertReady()).toThrow(TaskSopError)
    expect(state.beginStep()).toBe(true)
    expect(state.activeTask?.instructions).toContain('{{order_number}}')
    expect(state.knowledgeBaseIds).toEqual(['10'])
    expect(() => state.assertReady()).not.toThrow()
    expect(state.beginStep()).toBe(false)
  })

  it('rejects pending changes without replacing the active task and ignores stale results', () => {
    const state = new TurnTaskSops(context([task(), task({ id: TaskSopId('shipping'), knowledgeBaseIds: [KnowledgeBaseId('12')] })]))
    select(state)
    const rejected = state.prepare('shipping')
    state.reject(rejected)
    expect(() => state.assertReady()).not.toThrow()
    expect(state.activeTask?.id).toBe('refund')
    const current = state.prepare('shipping')
    expect(current.token).toBeGreaterThan(rejected.token)
    state.accept(rejected)
    state.reject(rejected)
    expect(() => state.assertReady()).toThrow(TaskSopError)
    expect(state.selection?.id).toBe('refund')
    state.accept(current)
    expect(state.activeTask?.id).toBe('refund')
    expect(state.beginStep()).toBe(true)
    expect(state.activeTask?.id).toBe('shipping')
    expect(state.knowledgeBaseIds).toEqual(['12'])
  })

  it('applies exit and no-op changes through the same next-step barrier', () => {
    const state = new TurnTaskSops(context())
    select(state)
    state.accept(state.prepare('refund'))
    expect(() => state.assertReady()).toThrow(TaskSopError)
    expect(state.beginStep()).toBe(false)
    state.accept(state.prepare(null))
    expect(state.selection).toBeUndefined()
    expect(state.activeTask?.id).toBe('refund')
    expect(state.knowledgeBaseIds).toEqual(['10'])
    expect(state.beginStep()).toBe(true)
    expect(state.activeTask).toBeUndefined()
    expect(state.knowledgeBaseIds).toEqual(['10', '12'])
    state.accept(state.prepare(null))
    expect(() => state.assertReady()).toThrow(TaskSopError)
    expect(state.beginStep()).toBe(false)
  })

  it('intersects task knowledge with enabled App scope and treats empty task scope as empty', () => {
    const state = new TurnTaskSops(context([
      task({ knowledgeBaseIds: [KnowledgeBaseId('10'), KnowledgeBaseId('11'), KnowledgeBaseId('external')] }),
      task({ id: TaskSopId('conversation'), knowledgeBaseIds: [] }),
    ]))
    select(state)
    expect(state.knowledgeBaseIds).toEqual(['10'])
    state.accept(state.prepare('conversation'))
    state.beginStep()
    expect(state.knowledgeBaseIds).toEqual([])
  })

  it('owns frozen snapshots independent of later backend mutations', () => {
    const raw = { ...task(), knowledgeBaseIds: [KnowledgeBaseId('10')] }
    const input = { ...context([raw]), knowledgeBases: [...context().knowledgeBases] }
    const state = new TurnTaskSops(input)
    raw.instructions = 'Changed after resolution'
    raw.name = 'Changed name'
    raw.knowledgeBaseIds.push(KnowledgeBaseId('12'))
    input.knowledgeBases.push({ id: KnowledgeBaseId('external'), name: 'Injected', enabled: true })
    select(state)

    expect(state.catalog[0]?.name).toBe('Refund guidance')
    expect(state.activeTask?.instructions).toContain('{{order_number}}')
    expect(state.activeTask?.knowledgeBaseIds).toEqual(['10'])
    expect(state.knowledgeBaseIds).toEqual(['10'])
    for (const snapshot of [state.catalog, state.catalog[0], state.selection, state.activeTask, state.activeTask?.knowledgeBaseIds, state.knowledgeBaseIds]) {
      expect(Object.isFrozen(snapshot)).toBe(true)
    }
  })

  it('revalidates a continuation hint against fresh catalog content without treating resolvedAt as a revision', () => {
    const first = new TurnTaskSops(context())
    select(first)
    const same = new TurnTaskSops({ ...context(), resolvedAt: 2 }, first.selection)
    expect(same.selection).toEqual(first.selection)
    expect(same.activeTask).toBeUndefined()
    expect(same.beginStep()).toBe(true)
    expect(same.activeTask?.id).toBe('refund')

    const variants: readonly TaskSop[][] = [
      [],
      [task({ enabled: false })],
      [task({ selectionPolicy: {} })],
      [task({ actions: [{ name: 'refund', description: 'Execute refund', inputSchema: {} }] })],
      [task({ instructions: 'Updated guidance' })],
      [task({ knowledgeBaseIds: [KnowledgeBaseId('12')] })],
      [task({ name: 'Updated name' })],
      [task({ whenToUse: 'A different use case' })],
    ]
    for (const tasks of variants) {
      const next = new TurnTaskSops(context(tasks), first.selection)
      expect(next.selection).toBeUndefined()
      expect(next.beginStep()).toBe(false)
      expect(next.activeTask).toBeUndefined()
    }
    const restarted = new TurnTaskSops(context())
    restarted.beginStep()
    expect(restarted.activeTask).toBeUndefined()
  })

  it('rejects duplicate task IDs even when one duplicate is unavailable', () => {
    expect(() => new TurnTaskSops(context([task(), task({ enabled: false })]))).toThrow(/duplicate ID/u)
  })

  it('bounds total catalog and knowledge scopes', () => {
    const tasks = Array.from({ length: 32 }, (_, index) => task({ id: TaskSopId(`task-${index}`) }))
    expect(new TurnTaskSops(context(tasks)).catalog).toHaveLength(32)
    expect(() => new TurnTaskSops(context([...tasks, task({ enabled: false })]))).toThrow(/32 entries/u)
    expect(() => new TurnTaskSops(context([task({
      knowledgeBaseIds: Array.from({ length: 1_001 }, (_, index) => KnowledgeBaseId(String(index))),
    })]))).toThrow(/1000 entries/u)
    expect(() => new TurnTaskSops({
      ...context(),
      knowledgeBases: Array.from({ length: 1_001 }, (_, index) => ({ id: KnowledgeBaseId(String(index)), name: 'KB', enabled: true })),
    })).toThrow(/1000 entries/u)
  })

  it.each([
    task({ id: TaskSopId(' ') }),
    task({ name: '' }),
    task({ whenToUse: '\n' }),
    task({ instructions: ' ' }),
    task({ id: TaskSopId('x'.repeat(129)) }),
    task({ name: 'x'.repeat(129) }),
    task({ whenToUse: 'x'.repeat(1_001) }),
    task({ instructions: 'x'.repeat(16_001) }),
    task({ knowledgeBaseIds: [KnowledgeBaseId('')] }),
  ])('rejects empty or oversized active-task fields', (invalid) => {
    expect(() => new TurnTaskSops(context([invalid]))).toThrow(TaskSopError)
  })

  it('counts Unicode code points in bounded fields and omits undeclared source fields', () => {
    const configured = {
      ...task(), name: '😀'.repeat(128), whenToUse: '😀'.repeat(1_000), instructions: '😀'.repeat(16_000),
      privateSource: 'backend-private',
    }
    const state = new TurnTaskSops(context([configured]))
    select(state)
    expect(state.activeTask?.name).toBe(configured.name)
    expect(JSON.stringify([state.catalog, state.activeTask, state.selection])).not.toContain('backend-private')
  })
})
