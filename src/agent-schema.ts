import { profiles } from './domain.ts'
import type { Role } from './domain.ts'

const str = { type: 'string' }
const list = (items: object) => ({ type: 'array', items })
const obj = (properties: Record<string, object>) => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) })
const oneOf = (...values: string[]) => ({ type: 'string', enum: values })
const strings = list(str)
const verdict = obj({ verdict: oneOf('pass', 'fail', 'blocked'), summary: str, findings: strings, evidence: strings })
const schemas: Record<Role, object> = {
  pm: obj({ result: str, deliverables: strings, criteria: strings, gates: strings }),
  orchestrator: obj({ tasks: list(obj({
    id: str, title: str, description: str, criteria: strings, dependsOn: strings, gate: str, profile: oneOf(...profiles),
  })), note: str }),
  lead: obj({ approach: str, risks: strings, checks: strings }),
  implementer: obj({
    status: oneOf('changed', 'unchanged', 'blocked', 'decision'), summary: str, remaining: strings, doubts: strings, backlog: strings,
    decision: obj({ question: str, options: strings, recommendation: str, evidence: strings }),
  }),
  qa: verdict,
  reviewer: verdict,
}
export const roleSchema = (role: Role) => schemas[role]
type Shape = { type: 'string' | 'array' | 'object'; enum?: string[]; items?: Shape; properties?: Record<string, Shape> }
function matches(shape: Shape, raw: unknown): boolean {
  if (shape.type === 'string') return typeof raw === 'string' && raw.length <= 16000 && (!shape.enum || shape.enum.includes(raw))
  if (shape.type === 'array') return Array.isArray(raw) && raw.length <= 100 && raw.every(v => matches(shape.items!, v))
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const entries = Object.entries(shape.properties!)
  return Object.keys(raw).length === entries.length && entries.every(([key, schema]) =>
    Object.hasOwn(raw, key) && matches(schema, (raw as Record<string, unknown>)[key]))
}
export const validRoleResult = (role: Role, raw: unknown): boolean => matches(schemas[role] as Shape, raw)

export const findingSchema=obj({
  id:str,severity:oneOf('P0','P1','P2','P3'),blocking:{type:'boolean'},path:str,symbol:str,title:str,evidence:str,
  expected:str,actual:str,reproduction:str,verification:str,
})
export const internalSchema=obj({schemaVersion:{type:'integer',enum:[1]},verdict:oneOf('APPROVE','REQUEST_CHANGES','BLOCKED'),
  findings:list(findingSchema),verified:strings,limitations:strings,residualRisks:strings})
