import { describe, expect, it } from 'vitest'
import { TurnEvidenceRegistry, knowledgeFailureOutcome, mergeEvidenceStatus } from '../src/evidence.js'

function passage(text = 'Refunds take three working days.') {
  return {
    chunkId: '10',
    documentId: '20',
    knowledgeBaseId: '30',
    documentName: 'Refund policy',
    text,
    score: 0.9,
  }
}

describe('TurnEvidenceRegistry', () => {
  it('classifies stable access failures and preserves their priority in visible outcomes', () => {
    expect(knowledgeFailureOutcome('KNOWLEDGE_ACCESS_DENIED')).toBe('denied')
    expect(knowledgeFailureOutcome('KNOWLEDGE_SCOPE_VIOLATION')).toBe('denied')
    expect(knowledgeFailureOutcome('KNOWLEDGE_BACKEND_FAILURE')).toBe('unavailable')
    expect(knowledgeFailureOutcome('remote message: permission denied')).toBe('unavailable')
    expect(knowledgeFailureOutcome(undefined)).toBe('unavailable')
    expect(mergeEvidenceStatus('denied', 'unavailable')).toBe('denied')
    expect(mergeEvidenceStatus('denied', 'empty')).toBe('denied')
    expect(mergeEvidenceStatus('nonempty', 'denied')).toBe('nonempty')
  })

  it('reuses exact evidence across retrievals and freezes its first presentation', () => {
    const registry = new TurnEvidenceRegistry()
    const input = passage()
    const first = registry.register([input])[0]
    input.documentName = 'Changed name'
    input.score = 0.6
    const repeated = registry.register([input])[0]

    expect(first).toBe(repeated)
    expect(first).toMatchObject({ sourceId: 'K1', documentName: 'Refund policy', score: 0.9 })
    expect(Object.isFrozen(first)).toBe(true)
    expect(registry.sourceIds).toEqual(['K1'])
    expect(registry.outcomes).toEqual(['nonempty', 'nonempty'])
  })

  it('keeps different visible text and knowledge scope as distinct sources', () => {
    const registry = new TurnEvidenceRegistry()
    expect(registry.register([passage('Shortened')])[0]?.sourceId).toBe('K1')
    expect(registry.register([passage('Full text')])[0]?.sourceId).toBe('K2')
    expect(registry.register([{ ...passage('Full text'), knowledgeBaseId: '31' }])[0]?.sourceId).toBe('K3')
    expect(new TurnEvidenceRegistry().get('K1')).toBeUndefined()
  })

  it('discards extra source access and authorization fields', () => {
    const registry = new TurnEvidenceRegistry()
    const input = {
      ...passage(),
      documentUrl: 'https://internal.example.test/private',
      documentFileId: 'private-file',
      authorization: 'Bearer private-token',
    }
    const snapshot = registry.register([input])[0]
    expect(snapshot).not.toHaveProperty('documentUrl')
    expect(snapshot).not.toHaveProperty('documentFileId')
    expect(snapshot).not.toHaveProperty('authorization')
  })

  it('does not turn a retrieval failure into an empty result', () => {
    const registry = new TurnEvidenceRegistry()
    expect(registry.status).toBe('not_searched')
    registry.register([])
    expect(registry.status).toBe('empty')
    registry.recordFailure('unavailable')
    registry.register([])
    expect(registry.status).toBe('unavailable')
    registry.recordFailure('denied')
    expect(registry.status).toBe('denied')
    registry.register([passage()])
    expect(registry.status).toBe('nonempty')
    expect(registry.outcomes).toEqual(['empty', 'unavailable', 'empty', 'denied', 'nonempty'])
  })

  it('does not partially admit an invalid result', () => {
    const registry = new TurnEvidenceRegistry()
    expect(() => registry.register([passage(), passage('')])).toThrow(/model-visible text/)
    expect(registry.sourceIds).toEqual([])
    expect(registry.status).toBe('not_searched')
  })
})
