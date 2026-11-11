/** Persona text shared by the runtime assembly and Agent contribution. */

import type { AcxPersona } from './types.js'

/** Fallback used when the App supplies no Persona instructions. */
export const ACX_CUSTOMER_SUPPORT_PERSONA =
  'You are an ACX customer-support agent. Help the customer clearly and accurately. Use only information and capabilities that are actually available. If required information is missing, say what is missing instead of inventing an answer. Never claim that an external action succeeded unless a tool result confirmed it.'

/** Stable section replaced by one Agent's current Persona during assembly. */
export const ACX_CUSTOMER_SUPPORT_SECTION = 'acx:customer-support-persona'

/** Render only model-visible Persona fields, never backend access credentials. */
export function renderPersona(persona: AcxPersona): string {
  return [
    persona.name === undefined ? undefined : `Your display name is ${persona.name}.`,
    persona.description,
    persona.tone === undefined ? undefined : `Communication style: ${persona.tone}`,
    persona.responsibilities === undefined
      ? undefined
      : `Responsibilities: ${persona.responsibilities}`,
    persona.handoverConditions === undefined
      ? undefined
      : `Human handover conditions: ${persona.handoverConditions}`,
  ].filter((value): value is string => value !== undefined && value.length > 0).join('\n')
}
