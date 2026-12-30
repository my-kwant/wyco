import * as rxjs from "rxjs";
import * as rxjsOperators from "rxjs/operators";
import ts from "typescript";

export interface ProgramRuntimeResult {
    ok: boolean;
    emissions: unknown[];
    notifications: Array<{ level: string; message: string }>;
    error: string | null;
}

export interface ProgramRuntimeOptions {
    code: string;
    mocks: Record<string, Record<string, unknown>>;
    waitMs?: number;
    maxEmissions?: number;
}

/**
 * Transpiles a program and runs the Observable that its default export returns
 * against mock `@wyco/*` capabilities with compressed timer/interval periods.
 */
export async function executeProgram(
    opts: ProgramRuntimeOptions,
): Promise<ProgramRuntimeResult> {
    const waitMs = opts.waitMs ?? 80;
    const maxEmissions = opts.maxEmissions ?? 20;
    const notifications: Array<{ level: string; message: string }> = [];
    const emissions: unknown[] = [];

    const transpiled = ts.transpileModule(opts.code, {
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2023,
            esModuleInterop: true,
        },
    });

    // Compress long poll timers/intervals so `timer(0, 15 * 60 * 1000)` or `interval(900000)`
    // fires cleanly inside the fast eval window without altering operator semantics.
    const fastRxjs = {
        ...rxjs,
        interval: (period = 0) => rxjs.interval(Math.min(period, 25)),
        timer: (dueTime: number | Date, intervalOrScheduler?: number) => {
            const due = typeof dueTime === "number" ? Math.min(dueTime, 10) : 0;
            if (typeof intervalOrScheduler === "number") {
                return rxjs.timer(due, Math.min(intervalOrScheduler, 25));
            }
            return rxjs.timer(due);
        },
        throttleTime: (duration: number, ...rest: unknown[]) =>
            // Compress 10-minute throttles to 35ms while preserving throttle behavior
            (rxjs.throttleTime as (...args: unknown[]) => unknown)(
                Math.min(duration, 35),
                ...rest,
            ),
    };

    const wycoCore = {
        notify: (level: string, message: string) => {
            notifications.push({
                level: String(level),
                message: String(message),
            });
        },
    };

    const sandboxRequire = (specifier: string): unknown => {
        if (specifier === "rxjs") {
            return fastRxjs;
        }
        if (specifier === "rxjs/operators") {
            return rxjsOperators;
        }
        if (specifier === "@wyco/core") {
            return wycoCore;
        }
        if (specifier in opts.mocks) {
            return opts.mocks[specifier];
        }
        throw new Error(`Disallowed runtime import: "${specifier}"`);
    };

    try {
        const mod: { exports: Record<string, unknown> } = { exports: {} };
        const fn = new Function(
            "require",
            "module",
            "exports",
            transpiled.outputText,
        );
        fn(sandboxRequire, mod, mod.exports);

        const start = mod.exports.default;
        const output$: unknown = typeof start === "function" ? start() : undefined;
        if (!rxjs.isObservable(output$)) {
            return {
                ok: false,
                emissions,
                notifications,
                error: "Default export is not a function that returns an RxJS Observable",
            };
        }

        let streamError: string | null = null;
        await new Promise<void>((resolve) => {
            let done = false;
            let sub: rxjs.Subscription | undefined;
            const finish = () => {
                if (!done) {
                    done = true;
                    sub?.unsubscribe();
                    resolve();
                }
            };

            const timer = setTimeout(finish, waitMs);
            sub = output$.subscribe({
                next: (val) => {
                    emissions.push(val);
                    if (emissions.length >= maxEmissions) {
                        clearTimeout(timer);
                        finish();
                    }
                },
                error: (err) => {
                    streamError =
                        err instanceof Error ? err.message : String(err);
                    clearTimeout(timer);
                    finish();
                },
                complete: () => {
                    clearTimeout(timer);
                    finish();
                },
            });
            if (done) {
                sub.unsubscribe();
            }
        });

        return {
            ok: streamError === null,
            emissions,
            notifications,
            error: streamError,
        };
    } catch (err) {
        return {
            ok: false,
            emissions,
            notifications,
            error: err instanceof Error ? err.message : String(err),
        };
    }
}
