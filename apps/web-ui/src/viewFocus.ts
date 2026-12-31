/** Where the user is. */
type State =
    | "shell"
    /** In the shell, and the last key was Tab, which may lead into a view. */
    | "tabbing"
    /** Pressing in a view, straight from another view that may still take the focus. */
    | "arriving"
    | "view";

/** What can happen. */
type Input =
    /** The user pressed something in the shell, or it got the focus. */
    | "shellEntered"
    /** These two keys were pressed in the shell. It can't see keys pressed in a view. */
    | "tabPressed"
    | "otherKeyPressed"
    /** The user pressed in another view than the one they are in. */
    | "viewPressed"
    /** The press in the user's view ended. */
    | "pressEnded"
    /** Another view than the user's has the focus, and nobody pressed it. */
    | "viewFocused";

interface Move {
    to: State;
    /** Ends what is left of a view's right to take the focus. */
    endActivation?: true;
}

/** All that can happen in each state. The compiler refuses a table with a case missing. */
const MOVES: Record<State, Record<Input, Move | "stay" | "giveBack">> = {
    shell: {
        shellEntered: { to: "shell" },
        tabPressed: { to: "tabbing" },
        otherKeyPressed: "stay",
        viewPressed: { to: "view" },
        pressEnded: "stay",
        viewFocused: "giveBack",
    },
    tabbing: {
        shellEntered: { to: "shell" },
        tabPressed: "stay",
        otherKeyPressed: { to: "shell" },
        viewPressed: { to: "view" },
        pressEnded: "stay",
        viewFocused: { to: "view" },
    },
    arriving: {
        shellEntered: { to: "shell", endActivation: true },
        tabPressed: { to: "tabbing", endActivation: true },
        otherKeyPressed: "stay",
        viewPressed: { to: "arriving" },
        // Not sooner, because the click itself may need the right, for example to choose a file
        pressEnded: { to: "view", endActivation: true },
        viewFocused: "giveBack",
    },
    view: {
        shellEntered: { to: "shell", endActivation: true },
        tabPressed: { to: "tabbing", endActivation: true },
        otherKeyPressed: "stay",
        viewPressed: { to: "arriving" },
        pressEnded: "stay",
        viewFocused: "giveBack",
    },
};

/** What the user did in a view, or what happened to its focus. */
export interface ViewReport {
    type: "pointerdown" | "pointerup" | "keydown" | "focus" | "blur";
    /** Milliseconds between the event and the report. A view that is busy handles a press late. */
    late: number;
}

const isView = (element: unknown): element is HTMLIFrameElement =>
    (element as Element | null)?.tagName === "IFRAME";

/**
 * Keeps the keyboard where the user put it. A view's code can ask for the focus at any time, and
 * would then receive what the user types into another view or into the shell. Only a press or the
 * Tab key may move the focus into a view. Hiding a view, `inert` and a modal dialog don't stop it.
 *
 * `MOVES` has the rules. The rest of this class turns browser events into inputs for it.
 */
export class ViewFocus {
    private readonly shell: Window;
    private state: State = "shell";
    /** The view or the field of the shell the user is in. Null if nothing there takes the focus. */
    private place: HTMLElement | null = null;
    /** When the user went there, or last pressed there. */
    private since = 0;
    private readonly ports = new WeakMap<HTMLElement, MessagePort>();

    constructor(shell: Window) {
        this.shell = shell;
        shell.addEventListener("pointerdown", ({ target }) => {
            // A press in the field that already has the focus causes no focusin
            const focused = shell.document.activeElement as HTMLElement | null;
            this.handle("shellEntered", focused?.contains(target as Node) ? focused : null);
        }, true);
        shell.addEventListener("focusin", ({ target }) => {
            if (!isView(target)) {
                this.handle("shellEntered", target as HTMLElement);
            }
        }, true);
        shell.addEventListener("keydown", ({ key, target }) => {
            this.handle(key === "Tab" ? "tabPressed" : "otherKeyPressed", target as HTMLElement);
        }, true);
        shell.addEventListener("blur", () => {
            // Chrome names the view here, but gets confused if the focus moves again right now.
            // Firefox names it in a moment if a script moved the focus, and later if the user did.
            if (isView(shell.document.activeElement)) {
                setTimeout(() => this.check());
            } else {
                queueMicrotask(() => this.check());
            }
        }, true);
    }

    /** The view's own page reports on this port. The unit's code can't reach it. */
    watch(view: HTMLIFrameElement, port: MessagePort): void {
        this.ports.set(view, port);
        port.onmessage = ({ data: { type, late } }: MessageEvent<ViewReport>) => {
            const isHere = view === this.place;
            if (type === "pointerdown") {
                this.press(view, this.shell.performance.now() - late);
            } else if (type === "pointerup" && isHere) {
                this.handle("pressEnded", view, this.since);
            } else if (type === (isHere ? "blur" : "focus")) {
                // Not by a press: the view the user is in lost the focus, or another one got it.
                // Again later, because Chrome may name the focused view only after these reports.
                this.check();
                setTimeout(() => this.check(), 50);
            }
        };
    }

    private press(view: HTMLIFrameElement, at: number): void {
        if (at < this.since) {
            // The view was frozen, and the user has gone elsewhere since
            return;
        }
        if (view === this.place) {
            this.since = at;
        } else {
            this.handle("viewPressed", view, at);
        }
    }

    private check(): void {
        const focused = this.shell.document.activeElement;
        if (isView(focused) && focused !== this.place) {
            this.handle("viewFocused", focused);
        }
    }

    /** The only code that changes the state. */
    private handle(input: Input, place: HTMLElement | null, at = this.shell.performance.now()): void {
        const move = MOVES[this.state][input];
        if (move === "stay") {
            return;
        }
        if (move === "giveBack") {
            this.giveBack();
            return;
        }
        if (move.endActivation) {
            this.endActivation();
        }
        this.state = move.to;
        this.place = place;
        this.since = at;
    }

    /** Takes the focus from the view that has it, back to where the user is. */
    private giveBack(): void {
        const { document } = this.shell;
        const thief = document.activeElement as HTMLElement;
        this.endActivation();
        this.place?.focus({ preventScroll: true });
        if (document.activeElement === thief) {
            thief.blur();
        } else if (this.place) {
            // A view gets the focus as a whole, so its page has to find the field again
            this.ports.get(this.place)?.postMessage("refocus");
        }
    }

    /**
     * Chrome lets a view take the focus for 5 seconds after the user pressed or typed in it. Handing
     * a right to another page ends that at once, for all views. Here the shell hands one to itself.
     */
    private endActivation(): void {
        if (this.shell.navigator.userActivation?.isActive) {
            const options = { targetOrigin: this.shell.location.origin, delegate: "fullscreen" };
            this.shell.postMessage(null, options);
        }
    }
}
