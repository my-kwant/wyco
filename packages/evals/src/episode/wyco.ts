import {
    createDaemonApp,
    DaemonAuth,
    WorkerSupervisor,
    WycoGate,
    type RenderChecker,
} from "@wyco/daemon";
import { WycoMcpFrontend } from "@wyco/mcp-server";

/** Nothing listens there: every request is answered in this process. */
const DAEMON_URL = "http://127.0.0.1:1";

/** A wyco of its own for one episode, with made-up sources. */
export interface EpisodeWyco {
    gate: WycoGate;
    supervisor: WorkerSupervisor;
    /** What the agent connects to. */
    server: WycoMcpFrontend;
    /** What the user does in the shell with a program, such as `switchProgram("focus", "start")`. */
    switchProgram: (unitId: string, how: "start" | "stop") => Promise<void>;
}

export function startWyco(connectSources: (gate: WycoGate) => void, renderChecker: RenderChecker): EpisodeWyco {
    const gate = new WycoGate();
    connectSources(gate);

    const supervisor = new WorkerSupervisor(gate);
    const auth = new DaemonAuth();
    const daemon = createDaemonApp(gate, supervisor, { auth, renderChecker });
    const server = new WycoMcpFrontend({
        daemonUrl: DAEMON_URL,
        agentToken: auth.agentToken,
        fetchImpl: async (url, init) => daemon.request(url as string, init),
    });
    const switchProgram = async (unitId: string, how: "start" | "stop") => {
        const headers = { Authorization: `Bearer ${auth.shellToken}` };
        const answer = await daemon.request(`${DAEMON_URL}/units/${unitId}/${how}`, { method: "POST", headers });
        if (!answer.ok) {
            throw new Error(await answer.text());
        }
    };
    return { gate, supervisor, server, switchProgram };
}
