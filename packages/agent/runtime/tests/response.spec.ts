import { describe, expect, it } from 'vitest'
import { TurnEvidenceRegistry } from '../src/evidence.js'
import { buildTurnResult, parseTurnResult, presentAnswer } from '../src/response.js'

function registry(): TurnEvidenceRegistry {
  const evidence = new TurnEvidenceRegistry()
  evidence.register([
    { chunkId: '1', documentId: '10', knowledgeBaseId: '100', documentName: 'First', text: 'One.', score: 0.9 },
    { chunkId: '2', documentId: '10', knowledgeBaseId: '100', documentName: 'Second', text: 'Two.', score: 0.8 },
  ])
  return evidence
}

describe('answer presentation', () => {
  it('places repeated citation anchors in visible Unicode code points', () => {
    const output = presentAnswer('😀退款[[cite:K1]][[cite:K1]]。再见[[cite:K1]][[cite:K2]]', registry())
    expect(output.answer).toBe('😀退款。再见')
    expect(output.citations[0]).toMatchObject({
      citationId: 'K1',
      anchors: [
        { responseIndex: 0, textOffset: 3 },
        { responseIndex: 0, textOffset: 6 },
      ],
    })
    expect(output.citations[1]?.anchors).toEqual([{ responseIndex: 0, textOffset: 6 }])
    expect(output.citations[0]).not.toHaveProperty('documentUrl')
    expect(output.citations[0]).not.toHaveProperty('documentFileId')
  })

  it('rejects source IDs absent from the turn or excluded by the final selection', () => {
    expect(() => presentAnswer('Answer[[cite:K3]]', registry())).toThrow(/does not belong/)
    expect(() => presentAnswer('Answer[[cite:K2]]', registry(), ['K1'])).toThrow(/not selected/)
    expect(() => presentAnswer('Hello', new TurnEvidenceRegistry(), ['K1'])).toThrow(/not available/)
  })

  it.each(['[[cite:K0]]', '[[cite:K01]]', '[[cite:K1,K2]]', '[[cite:K1]', '[[cite', '[[cite:]]'])(
    'rejects malformed reserved controls before publication: %s',
    (marker) => {
      expect(() => presentAnswer(`Answer${marker}`, registry())).toThrow(/citation control/)
    },
  )

  it('permits plain social answers without evidence and preserves whitespace offsets', () => {
    expect(presentAnswer('Hello!', new TurnEvidenceRegistry())).toEqual({ answer: 'Hello!', citations: [] })
    expect(presentAnswer('  Text[[cite:K1]]  ', registry()).citations[0]?.anchors)
      .toEqual([{ responseIndex: 0, textOffset: 6 }])
    expect(() => presentAnswer('[[cite:K1]]', registry())).toThrow(/visible text/)
  })

  it.each([
    '`[[cite:K999]]`',
    '``literal ` and [[cite:K999]]``',
    '`first line\n[[cite:broken]]\nlast line`',
    '`[[cite`',
    '\\``[[cite:K999]]`',
    '`[[cite:K999]]\\`',
    '\\[[cite:K999]]',
  ])('preserves supported literal citation examples without evidence: %s', (answer) => {
    const result = buildTurnResult({ kind: 'social', rawAnswer: answer, registry: new TurnEvidenceRegistry() })
    expect(result.answer).toBe(answer)
    expect(result.citations).toEqual([])
    expect(parseTurnResult(JSON.parse(JSON.stringify(result)))).toEqual(result)
  })

  it.each([
    '```text\n[[cite:K999]]\n```',
    '~~~text\r\n[[cite:broken]]\r\n~~~~\t',
    '   ```text\n[[cite:K999]]\n  `````  ',
    '````text\n```\n[[cite:K999]]\n````',
    '```\n~~~\n[[cite:K999]]\n```',
    '~~~\n```\n[[cite:K999]]\n~~~',
    '```text\n[[cite:K999]]',
    '~~~\r[[cite:broken]]\r~~~',
  ])('preserves fenced code and its citation controls: %s', (answer) => {
    const result = buildTurnResult({ kind: 'social', rawAnswer: answer, registry: new TurnEvidenceRegistry() })
    expect(result.answer).toBe(answer)
    expect(result.citations).toEqual([])
    expect(parseTurnResult(JSON.parse(JSON.stringify(result)))).toEqual(result)
  })

  it.each(['\u2028', '\u2029'])('does not count fenced controls as factual citations when info contains %j', (separator) => {
    const answer = `~~~lang${separator}metadata\n[[cite:K1]]\n~~~`
    const result = buildTurnResult({ kind: 'answer', rawAnswer: answer, registry: registry(), selectedSourceIds: ['K1'] })
    expect(result.answer).toBe(answer)
    expect(result.citations).toEqual([])
    expect(parseTurnResult(JSON.parse(JSON.stringify(result)))).toEqual(result)
  })

  it('counts literal Markdown and emoji when anchoring later prose citations', () => {
    const prefix = '😀 `[[cite:K999]]`\n~~~\n[[cite:broken]]\n~~~\n\\[[cite:K999]] 退款'
    const result = buildTurnResult({ kind: 'answer', rawAnswer: `${prefix}[[cite:K1]]`, registry: registry() })
    expect(result.answer).toBe(prefix)
    expect(result.citations).toHaveLength(1)
    expect(result.citations[0]?.anchors).toEqual([{ responseIndex: 0, textOffset: Array.from(prefix).length }])
    expect(parseTurnResult(JSON.parse(JSON.stringify(result)))).toEqual(result)
  })

  it('requires exact inline delimiter lengths and leaves unmatched runs as prose', () => {
    const output = presentAnswer('``unmatched `text [[cite:K1]]', registry())
    expect(output.answer).toBe('``unmatched `text ')
    expect(output.citations).toHaveLength(1)
    expect(() => presentAnswer('`unmatched [[cite:K999]]', registry())).toThrow(/does not belong/)
    expect(() => presentAnswer('\\`escaped [[cite:K999]]', registry())).toThrow(/does not belong/)
  })

  it('does not pair inline runs across a fenced code block', () => {
    const answer = '`before\n~~~\n[[cite:broken]]\n~~~\n[[cite:K999]] after`'
    expect(() => presentAnswer(answer, registry())).toThrow(/does not belong/)
  })

  it.each(['\n\n', '\r\n \t\r\n'])('does not pair inline runs across a blank line: %j', (separator) => {
    const output = presentAnswer(`\`before${separator}Answer[[cite:K1]] after\``, registry())
    expect(output.answer).toBe(`\`before${separator}Answer after\``)
    expect(output.citations).toHaveLength(1)
    expect(() => presentAnswer(`\`before${separator}[[cite:K999]] after\``, registry()))
      .toThrow(/does not belong/)
  })

  it('limits fence indentation and requires a blank closing suffix', () => {
    expect(() => presentAnswer('    ~~~\n[[cite:K999]]\n    ~~~', registry())).toThrow(/does not belong/)
    const prefix = '```\n```not-a-close\n[[cite:K999]]\n```\n'
    const output = presentAnswer(`${prefix}Answer[[cite:K1]]`, registry())
    expect(output.answer).toBe(`${prefix}Answer`)
    expect(output.citations).toHaveLength(1)
    expect(() => presentAnswer('```not`a`fence\n[[cite:K999]]', registry())).toThrow(/does not belong/)
  })

  it('uses backslash parity for escaped controls without rewriting the escapes', () => {
    const evenPrefix = '\\'.repeat(2)
    const oddPrefix = '\\'.repeat(3)
    const output = presentAnswer(`${evenPrefix}[[cite:K1]]`, registry())
    expect(output.answer).toBe(evenPrefix)
    expect(output.citations[0]?.anchors).toEqual([{ responseIndex: 0, textOffset: 2 }])
    expect(presentAnswer(`${oddPrefix}[[cite:K999]]`, new TurnEvidenceRegistry()).answer)
      .toBe(`${oddPrefix}[[cite:K999]]`)
  })

  it('keeps reserved controls strict outside the supported literal contexts', () => {
    for (const answer of [
      '[link](https://example.test/[[cite:K999]])',
      '<span>[[cite:K999]]</span>',
      '`[[cite:K999]]` then [[cite:broken]]',
    ]) {
      expect(() => presentAnswer(answer, registry())).toThrow()
      const result = buildTurnResult({ kind: 'social', rawAnswer: 'Hello', registry: new TurnEvidenceRegistry() })
      expect(parseTurnResult({ ...result, answer })).toBeUndefined()
    }
  })

  it('rejects removal that would expose a previously literal or newly joined control', () => {
    expect(() => presentAnswer('`[[cite:K999]]`[[cite:K1]]`unmatched', registry()))
      .toThrow(/literal control boundaries/)
    expect(() => presentAnswer('[[ci[[cite:K1]]te:K999]]', registry()))
      .toThrow(/literal control boundaries/)
  })

  it('distinguishes unknown usage from real zero counts and freezes final results', () => {
    const evidence = registry()
    const unknown = buildTurnResult({ kind: 'answer', rawAnswer: 'One[[cite:K1]]', registry: evidence })
    expect(unknown.usage).toBeNull()
    expect(unknown.evidenceStatus).toBe('nonempty')
    const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
    const result = buildTurnResult({ kind: 'social', rawAnswer: 'Hello', registry: evidence, usage })
    usage.totalTokens = 7
    expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0, totalTokens: 0 })
    expect(Object.isFrozen(result)).toBe(true)
    expect(Object.isFrozen(result.citations)).toBe(true)
  })

  it('rejects invalid usage instead of publishing misleading totals', () => {
    expect(() => buildTurnResult({
      kind: 'social',
      rawAnswer: 'Hello',
      registry: registry(),
      usage: { inputTokens: 4, outputTokens: 2, totalTokens: 5 },
    })).toThrow(/total token usage/)
  })

  it('round-trips terminal metadata while rejecting extra access fields and invalid offsets', () => {
    const result = buildTurnResult({ kind: 'answer', rawAnswer: '😀[[cite:K1]]', registry: registry() })
    expect(parseTurnResult(JSON.parse(JSON.stringify(result)))).toEqual(result)
    expect(parseTurnResult({ ...result, authorization: 'Bearer secret' })).toBeUndefined()
    expect(parseTurnResult({
      ...result,
      citations: [{ ...result.citations[0], documentUrl: 'https://private.example.test' }],
    })).toBeUndefined()
    expect(parseTurnResult({
      ...result,
      citations: [{ ...result.citations[0], anchors: [{ responseIndex: 0, textOffset: 2 }] }],
    })).toBeUndefined()
    expect(parseTurnResult({ ...result, evidenceStatus: 'empty' })).toBeUndefined()
  })

  it('rejects duplicate citations, non-finite usage and unstripped controls in persisted results', () => {
    const result = buildTurnResult({ kind: 'answer', rawAnswer: 'One[[cite:K1]]', registry: registry() })
    expect(parseTurnResult({ ...result, citations: [result.citations[0], result.citations[0]] })).toBeUndefined()
    expect(parseTurnResult({
      ...result,
      usage: { inputTokens: Infinity, outputTokens: 1, totalTokens: Infinity },
    })).toBeUndefined()
    expect(parseTurnResult({ ...result, answer: 'One[[cite:K1]]' })).toBeUndefined()
    expect(parseTurnResult({ ...result, kind: 'unknown' })).toBeUndefined()
  })
})
