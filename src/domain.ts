export type Role = 'pm' | 'orchestrator' | 'lead' | 'implementer' | 'qa' | 'reviewer'
export type Profile = 'orchestrator' | 'standard' | 'complex' | 'visual'
export const profiles: Profile[] = ['orchestrator', 'standard', 'complex', 'visual']
export type Models = Partial<Record<Profile, string>>
export type RunStatus = 'queued' | 'running' | 'waiting' | 'blocked' | 'done'
export type TaskStatus = 'planned' | 'ready' | 'working' | 'checking' | 'done' | 'blocked'
export type FailureKind = 'environment' | 'model' | 'invalid' | 'timeout' | 'interrupted' | 'transient' | 'blocked'
export interface Command { label: string; argv: string[] }
export interface CommandEvent { command: string; exitCode: number; output?: string }
export interface CheckResult extends Command { durationMs?:number; tests?:number; exitCode: number | null; status: 'pass' | 'fail' | 'timeout' | 'error'; artifact: string }
export interface Passport {
  root: string
  head: string
  branch: string
  manifests: string[]
  instructions: string[]
  ci: string[]
  workflows: string[]
  checks: Command[]
  notes: string[]
}
export interface Project {
  passport: Passport
  models: Models
  checks: Command[]
  setup: Command[]
  codex: { version?: string; flags?: string[]; state: 'unverified' | 'verified' | 'failed'; reason?: string }
}
export interface Brief { result: string; deliverables: string[]; criteria: string[]; gates: string[] }
export interface Task {
  id: string
  title: string
  description: string
  criteria: string[]
  dependsOn: string[]
  gate: string
  profile: Profile
  status: TaskStatus
  tree?: string
  before?: string
  reason?: string
  remark?: string
  overrideModel?: string
  generation: number
}
export type PlannedTask = Pick<Task, 'id' | 'title' | 'description' | 'criteria' | 'dependsOn' | 'gate' | 'profile'>
export interface PlanResult { tasks: PlannedTask[]; note: string }
export interface LeadResult { approach: string; risks: string[]; checks: string[] }
export interface Verdict { verdict: 'pass' | 'fail' | 'blocked'; summary: string; findings: string[]; evidence: string[] }
export interface Handoff {
  status: 'changed' | 'unchanged' | 'blocked' | 'decision'
  summary: string
  remaining: string[]
  doubts: string[]
  backlog: string[]
  decision: { question: string; options: string[]; recommendation: string; evidence: string[] }
}
export interface Outcome {
  ok: boolean
  value?: unknown
  reason?: string
  kind?: FailureKind
  session?: string
  actions?: CommandEvent[]
  checks?: CheckResult[]
  artifacts?: string[]
}
export interface Attempt {
  id: string
  role: Role
  taskId: string
  model?: string
  tree?: string
  status: 'intent' | 'running' | 'succeeded' | 'failed' | 'interrupted'
  startedAt: string
  endedAt?: string
  outcome?: Outcome
  checkRevision?: number
  generation: number
}
export interface Decision {
  id: string
  title: string
  reason: string
  tree: string
  taskIds: string[]
  status: 'pending' | 'approved' | 'superseded'
  options: string[]
  recommendation: string
  evidence: string[]
  createdAt: string
  approvedAt?: string
  choice?: string
}
export interface Note { at: string; text: string; taskId?: string; kind: 'clarification' | 'rework' | 'doubt' | 'backlog' }
export interface Run {
  delivery?: { repository:string; issue:number; scope:string[]; forbidden:string[]; hooks:boolean; maxAttempts:number; calls:number }
  id: string
  repo: string
  dir: string
  worktree: string
  branch: string
  base: string
  goal: string
  passport: Passport
  status: RunStatus
  paused: boolean
  reason?: string
  brief?: Brief
  tasks: Task[]
  attempts: Attempt[]
  decisions: Decision[]
  notes: Note[]
  models: Models
  checks: Command[]
  setup: Command[]
  requiredGates: string[]
  finalApproval?: string
  timeoutMs: number
  maxRetries: number
  workspaceTree?: string
  finalTree?: string
  finalCommit?: string
  checkRevision?: number
  finalGeneration: number
  createdAt: string
  updatedAt: string
  mode: 'codex' | 'fixture'
}
export interface Event { id: number; at: string; type: string; detail: string }
export const stamp = () => new Date().toISOString()
export const own = (value: object, key: string) => Object.hasOwn(value, key)
