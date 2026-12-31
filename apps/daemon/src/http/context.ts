import { Hono } from "hono";
import type { Subject } from "rxjs";
import type { ProgramRunner } from "../units/programs.js";
import type { SubmissionQueue } from "../units/submissions.js";
import type { WorkerSupervisor } from "../units/supervisor.js";
import type { WycoGate } from "../gate/gate.js";
import type { SourceStatus } from "../sources/mcp-client.js";
import type { CallerRole, DaemonAuth } from "./auth.js";
import type { OpenPages } from "./pages.js";

/** A view to show in the shell, with the input to open it with. */
export interface OpenedUnit {
    unit_id: string;
    input: Record<string, unknown>;
}

/** What the routes work with. Each group of routes takes the parts it needs. */
export interface RouteContext {
    gate: WycoGate;
    auth: DaemonAuth;
    supervisor: WorkerSupervisor;
    programs: ProgramRunner;
    submissions: SubmissionQueue;
    pages: OpenPages;
    /** Units opened without a new input. The gate announces the others itself. */
    opened$: Subject<OpenedUnit>;
    sources: () => SourceStatus[];
}

/** Routes that know who is calling. */
export type DaemonRoutes = Hono<{ Variables: { role: CallerRole } }>;

export function newRoutes(): DaemonRoutes {
    return new Hono<{ Variables: { role: CallerRole } }>();
}
