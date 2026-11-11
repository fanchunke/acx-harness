/** Projection of a checked, complete answer into text and source anchors. */

import type {
  EvidenceStatus,
  RegisteredKnowledgeEvidence,
  TurnEvidenceRegistry,
} from './evidence.js'

/** Offset in the visible response, measured in Unicode code points. */
export interface AcxCitationAnchor {
  readonly responseIndex: number
  readonly textOffset: number
}

/** Citation evidence only; Go remains responsible for projecting source access. */
export interface AcxCitation {
  readonly citationId: string
  readonly chunkId: string
  readonly documentId: string
  readonly knowledgeBaseId: string
  readonly documentName: string
  readonly text: string
  readonly score: number
  readonly anchors: readonly AcxCitationAnchor[]
}

/** A provider's known token counts, summed across accepted model steps. */
export interface AcxTokenUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
}

/** A complete answer whose prose citation controls have been removed. */
export interface PresentedAnswer {
  readonly answer: string
  readonly citations: readonly AcxCitation[]
}

/** Runtime-owned answer policy; citation parsing does not decide this classification. */
export type AcxAnswerKind = 'answer' | 'clarify' | 'social' | 'limitation'

/** Authoritative terminal result; null usage means the provider did not report it. */
export interface AcxTurnResult extends PresentedAnswer {
  readonly kind: AcxAnswerKind
  readonly evidenceStatus: EvidenceStatus
  readonly usage: AcxTokenUsage | null
}

export type AnswerPresentationErrorCode =
  | 'INVALID_CITATION'
  | 'UNKNOWN_CITATION'
  | 'UNSELECTED_CITATION'
  | 'EMPTY_ANSWER'

/** Reject a candidate before publication; do not repair a fabricated citation silently. */
export class AnswerPresentationError extends Error {
  constructor(readonly code: AnswerPresentationErrorCode, message: string) {
    super(message)
    this.name = 'AnswerPresentationError'
  }
}

const SOURCE_ID = /^K[1-9][0-9]*$/u
const MARKER_OPEN = '[[cite'

/**
 * Validate a complete candidate and anchor citations after removing their controls.
 * Explicit code spans, fenced code, and escaped controls remain literal Markdown.
 * Offsets count the returned string, not rendered HTML. This verifies identity,
 * not factual support; callers publish only after this function succeeds.
 */
export function presentAnswer(
  rawAnswer: string,
  registry: TurnEvidenceRegistry,
  selectedSourceIds: readonly string[] = registry.sourceIds,
): PresentedAnswer {
  const allowed = new Set(selectedSourceIds)
  for (const sourceId of allowed) {
    if (!SOURCE_ID.test(sourceId) || registry.get(sourceId) === undefined) {
      throw new AnswerPresentationError('UNKNOWN_CITATION', 'selected evidence is not available in this turn')
    }
  }

  const parts: string[] = []
  const anchors = new Map<string, AcxCitationAnchor[]>()
  let cursor = 0
  let textOffset = 0
  for (const markerStart of citationControlStarts(rawAnswer)) {
    const visible = rawAnswer.slice(cursor, markerStart)
    parts.push(visible)
    textOffset += Array.from(visible).length
    const markerEnd = rawAnswer.indexOf(']]', markerStart + MARKER_OPEN.length)
    if (markerEnd < 0) {
      throw new AnswerPresentationError('INVALID_CITATION', 'citation control is incomplete')
    }
    const control = rawAnswer.slice(markerStart, markerEnd + 2)
    const match = /^\[\[cite:(K[1-9][0-9]*)\]\]$/u.exec(control)
    const sourceId = match?.[1]
    if (sourceId === undefined) {
      throw new AnswerPresentationError('INVALID_CITATION', 'citation control is malformed')
    }
    if (registry.get(sourceId) === undefined) {
      throw new AnswerPresentationError('UNKNOWN_CITATION', 'citation does not belong to this turn')
    }
    if (!allowed.has(sourceId)) {
      throw new AnswerPresentationError('UNSELECTED_CITATION', 'citation is not selected for this answer')
    }
    const positions = anchors.get(sourceId) ?? []
    if (!positions.some(anchor => anchor.textOffset === textOffset)) {
      positions.push(Object.freeze({ responseIndex: 0, textOffset }))
    }
    anchors.set(sourceId, positions)
    cursor = markerEnd + 2
  }
  parts.push(rawAnswer.slice(cursor))

  const answer = parts.join('')
  if (!citationControlStarts(answer).next().done) {
    // Removing a control can join backtick runs or assemble another control.
    // Reject that candidate rather than emit metadata that cannot be replayed.
    throw new AnswerPresentationError('INVALID_CITATION', 'citation removal changes literal control boundaries')
  }
  if (answer.trim().length === 0) {
    throw new AnswerPresentationError('EMPTY_ANSWER', 'final answer must contain visible text')
  }
  const citations = [...anchors].map(([sourceId, positions]) =>
    projectCitation(registry.get(sourceId)!, positions))
  return Object.freeze({ answer, citations: Object.freeze(citations) })
}

/** Build a terminal result without confusing missing usage with zero token consumption. */
export function buildTurnResult(input: {
  readonly kind: AcxAnswerKind
  readonly rawAnswer: string
  readonly registry: TurnEvidenceRegistry
  readonly selectedSourceIds?: readonly string[]
  readonly usage?: AcxTokenUsage | null
}): AcxTurnResult {
  const presented = presentAnswer(input.rawAnswer, input.registry, input.selectedSourceIds)
  const usage = input.usage ?? null
  if (usage !== null) {
    for (const count of [usage.inputTokens, usage.outputTokens, usage.totalTokens]) {
      if (!Number.isSafeInteger(count) || count < 0) {
        throw new TypeError('token usage must contain non-negative safe integers')
      }
    }
    if (usage.inputTokens + usage.outputTokens !== usage.totalTokens) {
      throw new TypeError('total token usage must equal input plus output tokens')
    }
  }
  return Object.freeze({
    kind: input.kind,
    ...presented,
    evidenceStatus: input.registry.status,
    usage: usage === null ? null : Object.freeze({
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
    }),
  })
}

/** Admit a persisted final-result payload before projecting it to a public transport. */
export function parseTurnResult(value: unknown): AcxTurnResult | undefined {
  if (!isRecordWithKeys(value, ['kind', 'answer', 'citations', 'evidenceStatus', 'usage'])) return undefined
  if (value.kind !== 'answer' && value.kind !== 'clarify'
    && value.kind !== 'social' && value.kind !== 'limitation') return undefined
  if (typeof value.answer !== 'string' || value.answer.trim().length === 0
    || !citationControlStarts(value.answer).next().done) return undefined
  if (value.evidenceStatus !== 'not_searched' && value.evidenceStatus !== 'nonempty'
    && value.evidenceStatus !== 'empty' && value.evidenceStatus !== 'unavailable'
    && value.evidenceStatus !== 'denied') return undefined
  if (!Array.isArray(value.citations)) return undefined

  const answerLength = Array.from(value.answer).length
  const citations: AcxCitation[] = []
  const sourceIds = new Set<string>()
  for (const candidate of value.citations) {
    if (!isRecordWithKeys(candidate, [
      'citationId', 'chunkId', 'documentId', 'knowledgeBaseId', 'documentName', 'text', 'score', 'anchors',
    ])) return undefined
    if (typeof candidate.citationId !== 'string' || !SOURCE_ID.test(candidate.citationId)
      || sourceIds.has(candidate.citationId)) return undefined
    if (typeof candidate.chunkId !== 'string' || candidate.chunkId.length === 0
      || typeof candidate.documentId !== 'string' || candidate.documentId.length === 0
      || typeof candidate.knowledgeBaseId !== 'string' || candidate.knowledgeBaseId.length === 0
      || typeof candidate.documentName !== 'string'
      || typeof candidate.text !== 'string' || candidate.text.trim().length === 0
      || typeof candidate.score !== 'number' || !Number.isFinite(candidate.score)
      || candidate.score < 0 || candidate.score > 1
      || !Array.isArray(candidate.anchors) || candidate.anchors.length === 0) return undefined

    const anchors: AcxCitationAnchor[] = []
    const offsets = new Set<number>()
    for (const anchor of candidate.anchors) {
      if (!isRecordWithKeys(anchor, ['responseIndex', 'textOffset'])
        || anchor.responseIndex !== 0 || !isTokenCount(anchor.textOffset)
        || anchor.textOffset > answerLength || offsets.has(anchor.textOffset)) return undefined
      offsets.add(anchor.textOffset)
      anchors.push(Object.freeze({ responseIndex: 0, textOffset: anchor.textOffset }))
    }
    sourceIds.add(candidate.citationId)
    citations.push(Object.freeze({
      citationId: candidate.citationId,
      chunkId: candidate.chunkId,
      documentId: candidate.documentId,
      knowledgeBaseId: candidate.knowledgeBaseId,
      documentName: candidate.documentName,
      text: candidate.text,
      score: candidate.score,
      anchors: Object.freeze(anchors),
    }))
  }
  if (citations.length > 0 && value.evidenceStatus !== 'nonempty') return undefined

  let usage: AcxTokenUsage | null = null
  if (value.usage !== null) {
    if (!isRecordWithKeys(value.usage, ['inputTokens', 'outputTokens', 'totalTokens'])
      || !isTokenCount(value.usage.inputTokens) || !isTokenCount(value.usage.outputTokens)
      || !isTokenCount(value.usage.totalTokens)
      || value.usage.totalTokens !== value.usage.inputTokens + value.usage.outputTokens) return undefined
    usage = Object.freeze({
      inputTokens: value.usage.inputTokens,
      outputTokens: value.usage.outputTokens,
      totalTokens: value.usage.totalTokens,
    })
  }
  return Object.freeze({
    kind: value.kind,
    answer: value.answer,
    citations: Object.freeze(citations),
    evidenceStatus: value.evidenceStatus,
    usage,
  })
}

/** Locate reserved controls outside the explicitly supported Markdown literals. */
function* citationControlStarts(text: string): Generator<number> {
  let proseStart = 0
  let fence: { character: string; width: number } | undefined
  for (const line of text.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/gu)) {
    if (line[0].length === 0) break
    const content = line[0].replace(/[\r\n]+$/u, '')
    if (fence === undefined && /^[ \t]*$/u.test(content)) {
      // Inline code may span lines, but not separate Markdown paragraphs.
      yield* proseCitationControlStarts(text, proseStart, line.index)
      proseStart = line.index + line[0].length
      continue
    }
    const delimiter = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/u.exec(content)
    if (delimiter === null) continue
    const run = delimiter[1]!
    const suffix = delimiter[2]!
    if (fence !== undefined) {
      if (run[0] === fence.character && run.length >= fence.width && /^[ \t]*$/u.test(suffix)) {
        fence = undefined
        proseStart = line.index + line[0].length
      }
    } else if (run[0] !== '`' || !suffix.includes('`')) {
      yield* proseCitationControlStarts(text, proseStart, line.index)
      fence = { character: run[0]!, width: run.length }
    }
  }
  // An unclosed fence keeps the rest of the answer literal.
  if (fence === undefined) yield* proseCitationControlStarts(text, proseStart, text.length)
}

function* proseCitationControlStarts(text: string, start: number, end: number): Generator<number> {
  const tokens = [...text.slice(start, end).matchAll(/`+|\[\[cite/gu)]
  const nextRunByWidth = new Map<number, number>()
  const closingRun = new Map<number, number>()
  // Match exact run widths without repeatedly scanning unmatched backticks.
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const token = tokens[index]!
    if (token[0][0] !== '`') continue
    const width = token[0].length
    // Escaping the first backtick leaves the rest of an opening run available;
    // inside a code span, a closing run is literal and keeps its full width.
    const openingWidth = width - (isEscaped(text, start + token.index) ? 1 : 0)
    const closing = nextRunByWidth.get(openingWidth)
    if (closing !== undefined) closingRun.set(index, closing)
    nextRunByWidth.set(width, index)
  }
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    const offset = start + token.index
    if (token[0][0] === '`') {
      const closing = closingRun.get(index)
      if (closing !== undefined) index = closing
    } else if (!isEscaped(text, offset)) {
      yield offset
    }
  }
}

function isEscaped(text: string, offset: number): boolean {
  let backslashes = 0
  while (offset > 0 && text[offset - 1] === '\\') {
    backslashes += 1
    offset -= 1
  }
  return backslashes % 2 === 1
}

function isRecordWithKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const ownKeys = Object.keys(value)
  return ownKeys.length === keys.length && ownKeys.every(key => keys.includes(key))
}

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function projectCitation(
  source: RegisteredKnowledgeEvidence,
  anchors: readonly AcxCitationAnchor[],
): AcxCitation {
  return Object.freeze({
    citationId: source.sourceId,
    chunkId: source.chunkId,
    documentId: source.documentId,
    knowledgeBaseId: source.knowledgeBaseId,
    documentName: source.documentName,
    text: source.text,
    score: source.score,
    anchors: Object.freeze([...anchors]),
  })
}
