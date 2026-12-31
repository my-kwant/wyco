import { useRef, type MouseEvent, type ReactNode } from "react";

/** One can appear just where the user is clicking, such as after the answer to another one. */
const READING_MS = 500;

/** A question that shows while the inbox is closed. Give each its own key, so that the next one is new. */
export function PopUp({ children }: { children: ReactNode }) {
    const shownAt = useRef(performance.now());
    const ignoreEarly = (event: MouseEvent) => {
        if (performance.now() - shownAt.current < READING_MS) {
            event.stopPropagation();
        }
    };
    return (
        <div className="pop-up" role="status" onClickCapture={ignoreEarly}>
            {children}
        </div>
    );
}
