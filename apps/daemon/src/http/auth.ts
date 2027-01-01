import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Requester } from "@wyco/core";
import { USER } from "../gate/audit.js";
import { writePrivate } from "../sources/secrets.js";

export type CallerRole = "shell" | "agent";

const MAX_NAME_LENGTH = 200;

/**
 * Who to write down as the caller. Only the credential tells the user from an agent. The name is
 * what the agent calls itself, and is left out if it cannot be used.
 */
export function requesterOf(role: CallerRole, name: unknown): Requester {
    if (role === "shell") {
        return USER;
    }

    const isUsable = typeof name === "string" && name !== "" && name.length <= MAX_NAME_LENGTH;
    return { actor: "agent", actor_id: isUsable ? name : "agent" };
}

export const SHELL_COOKIE = "wyco_shell";
const PAIR_CODE_TTL_MS = 5 * 60 * 1000;
export const SHELL_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const newSecret = () => crypto.randomBytes(32).toString("base64url");
const sha256 = (v: string) => crypto.createHash("sha256").update(v).digest("hex");

function sameSecret(a: string, b: string): boolean {
    return crypto.timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)));
}

/**
 * Separates the Trusted Shell from agents.
 * - Agents present a bearer token kept in `<stateDir>/agent-token`.
 * - A browser becomes the shell by exchanging a one-time pairing code for an HttpOnly cookie.
 * - `<stateDir>/shell-token` changes on every start and lets the local `pair` command mint codes.
 *
 * Files are private to the OS user. A process running as that user can still read them.
 */
export class DaemonAuth {
    readonly agentToken: string;
    readonly shellToken: string = newSecret();
    private readonly pairCodes = new Map<string, number>();
    private readonly sessions = new Map<string, number>();
    private readonly sessionsFile?: string;
    private readonly now: () => number;

    constructor(opts: { stateDir?: string; now?: () => number } = {}) {
        this.now = opts.now ?? Date.now;
        if (!opts.stateDir) {
            this.agentToken = newSecret();
            return;
        }

        fs.mkdirSync(opts.stateDir, { recursive: true, mode: 0o700 });
        const agentFile = path.join(opts.stateDir, "agent-token");
        const existing = fs.existsSync(agentFile) ? fs.readFileSync(agentFile, "utf8").trim() : "";
        this.agentToken = existing.length >= 32 ? existing : newSecret();
        writePrivate(agentFile, `${this.agentToken}\n`);
        writePrivate(path.join(opts.stateDir, "shell-token"), `${this.shellToken}\n`);

        this.sessionsFile = path.join(opts.stateDir, "shell-sessions.json");
        try {
            const saved = JSON.parse(fs.readFileSync(this.sessionsFile, "utf8")) as Record<string, unknown>;
            for (const [hash, expiresAt] of Object.entries(saved)) {
                if (typeof expiresAt === "number" && expiresAt > this.now()) {
                    this.sessions.set(hash, expiresAt);
                }
            }
        } catch {
            // No saved browser sessions: the user pairs again
        }
    }

    createPairCode(): string {
        const code = newSecret();
        this.pairCodes.set(sha256(code), this.now() + PAIR_CODE_TTL_MS);
        return code;
    }

    /** Exchanges a one-time code for a browser session token. */
    redeemPairCode(code: string): string | null {
        const key = sha256(code);
        const expiresAt = this.pairCodes.get(key);
        this.pairCodes.delete(key);
        if (expiresAt === undefined || this.now() >= expiresAt) {
            return null;
        }

        const token = newSecret();
        this.sessions.set(sha256(token), this.now() + SHELL_SESSION_TTL_MS);
        // Only hashes are stored, so the file alone cannot be replayed as a cookie
        if (this.sessionsFile) {
            writePrivate(this.sessionsFile, JSON.stringify(Object.fromEntries(this.sessions)));
        }
        return token;
    }

    identify(authorization: string | undefined, shellCookie: string | undefined): CallerRole | null {
        if (authorization !== undefined) {
            // An explicit credential decides alone; never fall back to an ambient cookie
            const token = /^Bearer (\S+)$/.exec(authorization)?.[1];
            if (!token) {
                return null;
            }
            if (sameSecret(token, this.shellToken)) {
                return "shell";
            }
            return sameSecret(token, this.agentToken) ? "agent" : null;
        }
        if (!shellCookie) {
            return null;
        }
        const expiresAt = this.sessions.get(sha256(shellCookie));
        return expiresAt !== undefined && this.now() < expiresAt ? "shell" : null;
    }
}

/** The only routes an agent credential may use. Anything not listed needs the shell role. */
const AGENT_ROUTES: ReadonlyArray<readonly [method: string, pattern: RegExp]> = [
    ["GET", /^\/catalogue$/],
    ["GET", /^\/units$/],
    ["GET", /^\/units\/[^/]+$/],
    ["POST", /^\/units\/plan$/],
    ["POST", /^\/units\/submit$/],
    ["POST", /^\/units\/[^/]+\/open$/],
    ["POST", /^\/units\/[^/]+\/try$/],
    ["POST", /^\/invoke\/agent$/],
    ["POST", /^\/units\/[^/]+\/switch$/],
    ["POST", /^\/requests\/[^/]+\/collect$/],
];

/** Reachable before pairing: liveness, the static shell page, and the pairing exchange. */
const PUBLIC_ROUTES: ReadonlyArray<readonly [method: string, pattern: RegExp]> = [
    ["GET", /^\/health$/],
    ["GET", /^\/$/],
    ["GET", /^\/assets\/.+$/],
    ["POST", /^\/shell\/pair$/],
];

const matches = (
    routes: ReadonlyArray<readonly [string, RegExp]>,
    method: string,
    pathname: string,
) => routes.some(([m, re]) => m === method && re.test(pathname));

export function isPublicRoute(method: string, pathname: string): boolean {
    return matches(PUBLIC_ROUTES, method, pathname);
}

export function isAgentRoute(method: string, pathname: string): boolean {
    return matches(AGENT_ROUTES, method, pathname);
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Rejects DNS rebinding (unexpected Host) and cross-origin browser requests. */
export function isTrustedOrigin(
    host: string,
    origin: string | undefined,
    devOrigins: readonly string[] = [],
): boolean {
    let hostname: string;
    try {
        hostname = new URL(`http://${host}`).hostname;
    } catch {
        return false;
    }
    if (!LOOPBACK_HOSTS.has(hostname)) {
        return false;
    }
    return origin === undefined || origin === `http://${host}` || devOrigins.includes(origin);
}
