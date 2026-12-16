export type Phase =
  | "CREATED"
  | "ANALYSIS"
  | "DESIGN"
  | "LOCKED"
  | "DEVELOPING"
  | "TESTING"
  | "TRIAGE"
  | "FIXING"
  | "REVIEW"
  | "ARBITRATION"
  | "VALIDATING"
  | "DELIVERING"
  | "AWAITING_ACCEPTANCE"
  | "COMPLETED"
  | "CANCELLED"
  | "NEEDS_HUMAN_REVIEW"
  | "BLOCKED"
  | "BUDGET_EXHAUSTED";
export interface Packet {
  taskId: string;
  requirementVersion: number;
  agent: string;
  status: "RETURNED";
  summary: string;
  changedFiles: string[];
  codeVersion: string;
  evidence: string[];
  blockingIssues: string[];
  requestedNextAction: Phase | null;
}
export interface Limits {
  featureTokens: number;
  projectTokens: number;
  agentTokens: number;
  bugTokens: number;
  requestTokens: number;
  maxCalls: number;
  maxMinutes: number;
  maxRepairs: number;
  maxBugFixes: number;
  maxNoProgress: number;
  maxDisputes: number;
  maxArbitrations: number;
  maxPostFix: number;
  maxReviews: number;
  maxApiRetries: number;
  maxDesigns: number;
  maxUSD: number;
  usdPerMillion: number;
}
export interface Requirement {
  version: number;
  locked: true;
  brief: string;
  acceptance: string[];
  level: number;
  base?: string;
  requiredGates?: string[];
}
export interface Bug {
  id: string;
  fingerprint: string;
  testId: string;
  title: string;
  status: "OPEN" | "VERIFIED";
  codeVersion: string;
  retryCount: number;
  noProgressCount: number;
  arbitrationCount: number;
  disputeCount: number;
}
export interface Decision {
  id: string;
  bugId: string;
  decision: string;
  reason: string;
  codeVersion: string;
}
export interface Flow {
  id: string;
  title: string;
  phase: Phase;
  updatedAt: string;
  calls: number;
  tokens: number;
  repairs: number;
  delivery: string;
  requirements: Requirement[];
  bugs: Bug[];
  decisions: Decision[];
  config: Limits;
  packets?: Packet[];
  history: { phase: Phase; at: string; reason?: string }[];
}
export interface Usage {
  feature: string;
  provider: string;
  account: string;
  role: string;
  model: string;
  calls: number;
  tokens: number;
  estimated: boolean;
  cost: number | null;
}
export interface Governance {
  flows: Flow[];
  config: Limits;
  localConfig: Limits;
  usage: Usage[];
}
export interface ModelAdapter {
  (
    path: string,
    request: {
      role: string;
      task: string;
      title: string;
      context?: string;
      expectedProvider: string;
      expectedAccount?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ answer?: string; error?: string; truncated?: boolean }>;
}
