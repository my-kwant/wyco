import { Hono } from "hono";
import type { Subject } from "rxjs";
import type { ComponentBuilder } from "../apps/components.js";
import type { ProgramRunner } from "../apps/programs.js";
import type { SubmissionQueue } from "../apps/submissions.js";
import type { WorkerSupervisor } from "../apps/supervisor.js";
import type { WycoGate } from "../gate/gate.js";
import type { SourceStatus } from "../sources/mcp-client.js";
import type { CallerRole, DaemonAuth } from "./auth.js";

/** An app to show in the shell, with the props to open it with. */
export interface OpenedApp {
    app_id: string;
    props: Record<string, unknown>;
}

/** What the routes work with. Each group of routes takes the parts it needs. */
export interface RouteContext {
    gate: WycoGate;
    auth: DaemonAuth;
    supervisor: WorkerSupervisor;
    programs: ProgramRunner;
    components: ComponentBuilder;
    submissions: SubmissionQueue;
    /** Apps opened without new props. The gate announces the others itself. */
    opened$: Subject<OpenedApp>;
    sources: () => SourceStatus[];
}

/** Routes that know who is calling. */
export type DaemonRoutes = Hono<{ Variables: { role: CallerRole } }>;

export function newRoutes(): DaemonRoutes {
    return new Hono<{ Variables: { role: CallerRole } }>();
}
