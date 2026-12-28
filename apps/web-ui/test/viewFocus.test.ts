import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ViewFocus } from "../src/viewFocus.ts";

/** A page with one field and two views. Real browsers were tried by hand, see F6 in docs/current-state.md. */
class Page extends EventTarget {
    readonly document: { activeElement: unknown } = { activeElement: null };
    readonly navigator = { userActivation: { isActive: true } };
    readonly location = { origin: "http://wyco" };
    readonly performance = performance;
    readonly field = this.element("INPUT");
    readonly notes = this.element("IFRAME");
    readonly thief = this.element("IFRAME");
    readonly asked: string[] = [];
    private readonly ports = new Map<unknown, { onmessage?: (event: { data: object }) => void }>();

    constructor() {
        super();
        const focus = new ViewFocus(this as unknown as Window);
        for (const view of [this.notes, this.thief]) {
            const port = { postMessage: (message: string) => this.asked.push(message) };
            this.ports.set(view, port);
            focus.watch(view as unknown as HTMLIFrameElement, port as unknown as MessagePort);
        }
    }

    private element(tagName: string) {
        const element = {
            tagName,
            contains: (other: unknown) => other === element,
            focus: () => {
                this.document.activeElement = element;
            },
            blur: () => {
                this.document.activeElement = null;
            },
        };
        return element;
    }

    /** Uses up the activation, as Chrome does for a message that hands over a right. */
    postMessage(_message: unknown, options: { delegate?: string }) {
        assert.ok(options.delegate);
        this.navigator.userActivation.isActive = false;
    }

    get isActive() {
        return this.navigator.userActivation.isActive;
    }

    send(type: string, more: object = {}) {
        const event = new Event(type);
        for (const [name, value] of Object.entries(more)) {
            Object.defineProperty(event, name, { value });
        }
        this.dispatchEvent(event);
    }

    report(view: unknown, type: string, late = 0) {
        this.ports.get(view)!.onmessage!({ data: { type, late } });
    }

    pressField() {
        const hadFocus = this.focused === this.field;
        this.send("pointerdown", { target: this.field });
        this.field.focus();
        if (!hadFocus) {
            this.send("focusin", { target: this.field });
        }
    }

    press(view: { focus: () => void }) {
        this.report(view, "pointerdown");
        view.focus();
        this.report(view, "focus");
        this.report(view, "pointerup");
    }

    get focused() {
        return this.document.activeElement;
    }
}

describe("Focus of views", () => {
    let page: Page;
    beforeEach(() => {
        page = new Page();
    });

    it("gives the focus back to a field of the shell", async () => {
        page.press(page.thief);
        page.pressField();

        // As in Chrome, which has named the view by now
        page.thief.focus();
        page.send("blur");
        assert.equal(page.focused, page.thief, "not while the browser is still moving the focus");
        await sleep(5);
        assert.equal(page.focused, page.field);

        // As in Firefox, which names it afterwards
        page.document.activeElement = null;
        page.send("blur");
        page.thief.focus();
        await Promise.resolve();
        assert.equal(page.focused, page.field);
    });

    it("still knows the field after a second press in it", () => {
        page.pressField();
        page.pressField();
        page.thief.focus();
        page.report(page.thief, "focus");
        assert.equal(page.focused, page.field);
    });

    it("gives the focus back to another view, and has it find its field again", () => {
        page.press(page.thief);
        page.press(page.notes);
        page.thief.focus();
        page.report(page.thief, "focus");
        assert.equal(page.focused, page.notes);
        assert.deepEqual(page.asked, ["refocus"]);
    });

    it("notices a view that does not report, and one that the browser names late", async () => {
        page.press(page.notes);
        page.report(page.notes, "blur");
        page.thief.focus();
        await sleep(80);
        assert.equal(page.focused, page.notes);
    });

    it("lets no view have the focus after a press on nothing", () => {
        page.press(page.thief);
        page.send("pointerdown");
        page.thief.focus();
        page.report(page.thief, "focus");
        assert.equal(page.focused, null);
    });

    it("follows the Tab key into a view, but no other key", async () => {
        for (const [key, expected] of [["Tab", page.notes], ["a", page.field]] as const) {
            page.pressField();
            page.send("keydown", { key, target: page.field });
            page.notes.focus();
            page.send("blur");
            await sleep(5);
            assert.equal(page.focused, expected, key);
        }
    });

    it("ignores a press that a frozen view handles after the user has gone elsewhere", async () => {
        page.pressField();
        page.report(page.thief, "pointerdown", 500);
        page.thief.focus();
        page.report(page.thief, "focus");
        assert.equal(page.focused, page.field);

        // A slow view that the user is still waiting for does get the focus
        await sleep(20);
        page.report(page.notes, "pointerdown", 10);
        page.notes.focus();
        page.report(page.notes, "focus");
        assert.equal(page.focused, page.notes);
    });

    it("ends a view's activation once the user has left it", () => {
        page.press(page.thief);
        assert.ok(page.isActive);
        page.pressField();
        assert.ok(!page.isActive);

        page.navigator.userActivation.isActive = true;
        page.press(page.thief);
        assert.ok(page.isActive, "coming from the shell, there is nothing to end");
        page.report(page.notes, "pointerdown");
        page.report(page.notes, "pointerdown"); // a second finger
        assert.ok(page.isActive, "the press may still need it");
        page.report(page.notes, "pointerup");
        assert.ok(!page.isActive);
    });

    it("does not mistake a move for a theft while the browser still names the old view", async () => {
        page.press(page.thief);
        page.report(page.notes, "pointerdown");
        page.report(page.thief, "blur");
        page.report(page.notes, "focus");
        assert.ok(page.isActive);
        page.notes.focus();
        await sleep(80);
        assert.equal(page.focused, page.notes);
        assert.deepEqual(page.asked, []);
    });
});
