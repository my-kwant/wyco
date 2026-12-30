import { useId, useLayoutEffect, useRef, type MouseEvent, type ReactNode } from "react";

/**
 * Where wyco asks about something that needs room and attention. It covers the whole shell, which no
 * unit can do from inside its tile.
 *
 * Open it only for something the user clicked, never because a unit or agent did something, and
 * never two at once. Closing it is not an answer. Everything in it is laid out and worded here: the
 * daemon sends facts, and what an agent or source wrote goes through `quoted`.
 */
export function Panel({
    title,
    actions,
    onClose,
    children,
}: {
    title: string;
    /** Always in sight, below what scrolls. */
    actions: ReactNode;
    /** Also called for Escape. */
    onClose: () => void;
    children: ReactNode;
}) {
    const dialog = useRef<HTMLDialogElement>(null);
    const heading = useRef<HTMLHeadingElement>(null);
    const titleId = useId();

    useLayoutEffect(() => {
        const element = dialog.current!;
        element.showModal();
        // Not a button, so that a key pressed too often answers nothing
        heading.current!.focus();
        // Gives the focus back to where it was
        return () => element.close();
    }, []);

    // The second half of a double click can land here, after the first half opened this
    const dropRepeated = (event: MouseEvent) => {
        if (event.detail > 1) {
            event.preventDefault();
            event.stopPropagation();
        }
    };

    return (
        <dialog
            ref={dialog}
            className="panel"
            aria-labelledby={titleId}
            onClickCapture={dropRepeated}
            // Nor should it select text or take the focus from the heading
            onMouseDown={(event) => {
                if (event.target === event.currentTarget) {
                    event.preventDefault();
                }
            }}
            onClose={(event) => {
                if (!event.currentTarget.open) {
                    onClose();
                }
            }}
        >
            <h2 ref={heading} id={titleId} tabIndex={-1}>
                {title}
            </h2>
            <div className="panel-body">{children}</div>
            <div className="panel-foot">{actions}</div>
        </dialog>
    );
}
