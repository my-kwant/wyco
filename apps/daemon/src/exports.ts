/** What tests and other packages use of the daemon. `index.ts` starts it instead. */
export { SubmissionQueue, type Attempt, type SubmissionAnswer, type TryAnswer } from "./units/submissions.js";
export { codeInUse } from "./units/code.js";
export { ProgramRunner } from "./units/programs.js";
export { EnvironmentStore } from "./units/environment-store.js";
export { RevisionError, RevisionStore, type RevisionErrorCode } from "./units/revisions.js";
export type { Session } from "./units/caller.js";
export { SessionError, SessionRegistry } from "./units/sessions.js";
export type { SlotProvider } from "./units/slots.js";
export { DiskUnitStore, type SavedUnit } from "./units/storage.js";
export { WorkerSupervisor } from "./units/supervisor.js";
export { generateDeclarations } from "./build/codegen.js";
export { compileProgram, compileView, typecheck } from "./build/compiler.js";
export { accessInForce, approvedAccess } from "./gate/access.js";
export { AgentPermissions, type AgentChoice, type ListedAction } from "./gate/agent-permissions.js";
export { ApprovalBroker } from "./gate/approvals.js";
export { AuditLog, POLICY, USER } from "./gate/audit.js";
export { DeviceControl, type Device, type DeviceStatus, type Handover } from "./gate/control.js";
export { DeviceChoices } from "./gate/device-choices.js";
export {
    environmentId,
    environmentToSave,
    resolveEnvironment,
    withoutWording,
    type DescribedEnvironment,
    type Environment,
} from "./gate/environments.js";
export { escalationReasons } from "./gate/escalation.js";
export { WycoGate, type SubmitUpdateResult, type UnitRunner } from "./gate/gate.js";
export { projectJsonSchema, projectValue } from "./gate/projector.js";
export { SlidingWindowRateLimiter } from "./gate/ratelimit.js";
export { SchemaValidator } from "./gate/validator.js";
export { createDaemonApp } from "./http/app.js";
export { DaemonAuth } from "./http/auth.js";
export { Browser, findBrowser } from "./preview/browser.js";
export { shellCommands, shellFlags } from "./shell-window.js";
export { applyEdits } from "./units/edits.js";
export { RenderChecker, type RenderReport, type TrialReport } from "./preview/render-check.js";
export { sampleFor } from "./preview/sample.js";
export { McpServerManager, mcpToolToDescriptor } from "./sources/mcp-client.js";
export { CapabilityRegistry, parseWycoYaml, type CapabilityInvoker } from "./sources/registry.js";
export { SecretStore } from "./sources/secrets.js";
