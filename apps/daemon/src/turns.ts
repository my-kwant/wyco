/** Runs tasks with the same key one after another, and tasks with different keys side by side. */
export class TurnQueue {
    private readonly last = new Map<string, Promise<unknown>>();

    run<T>(key: string, task: () => Promise<T>): Promise<T> {
        const previous = this.last.get(key) ?? Promise.resolve();
        const run = previous.then(task, task);
        this.last.set(key, run);

        const forget = () => {
            if (this.last.get(key) === run) {
                this.last.delete(key);
            }
        };
        run.then(forget, forget);
        return run;
    }
}
