import { useCallback, useEffect, useRef, useState } from "react";

/** Whether the user is in the view right now, which its own page cannot be asked. */
function isViewFocused(unitId: string): boolean {
    const focused = document.activeElement;
    return focused?.tagName === "IFRAME" && focused.closest(`#tile-${CSS.escape(unitId)}`) !== null;
}

export interface ViewUpdatesOptions {
    unitId: string;
    /** The open view, or null while it loads for the first time. */
    open: { key: string | null } | null;
    /** The view in use, or null if an update removed it, or the unit is paused. */
    currentKey: string | null;
    isPaused: boolean;
    /** Replaces the open view with the one in use. */
    onReload: () => Promise<void>;
    onRemoved: () => void;
}

/**
 * Keeps an open view on the version in use. A view that the user is in, or has entered something
 * in, is left alone until they choose to reload it. The view of a paused unit is closed, and starts
 * afresh when the unit goes on.
 */
export function useViewUpdates(options: ViewUpdatesOptions) {
    const { unitId, open, currentKey, isPaused } = options;
    const [isWaitingForUser, setIsWaitingForUser] = useState(false);
    const [failed, setFailed] = useState(false);
    const hasInput = useRef(false);
    const wasPaused = useRef(isPaused);
    const latest = useRef(options);
    latest.current = options;

    const openKey = open?.key ?? null;
    const isLoaded = open !== null;
    const isOutdated = isLoaded && currentKey !== null && openKey !== currentKey;

    const reload = useCallback(async () => {
        try {
            await latest.current.onReload();
            setFailed(false);
        } catch {
            setFailed(true);
            setIsWaitingForUser(true);
        }
    }, []);

    useEffect(() => {
        hasInput.current = false;
    }, [openKey]);

    useEffect(() => {
        if (!isOutdated) {
            setIsWaitingForUser(false);
            return;
        }

        if (hasInput.current || isViewFocused(unitId)) {
            setIsWaitingForUser(true);
        } else {
            void reload();
        }
    }, [unitId, currentKey, isOutdated, openKey, reload]);

    useEffect(() => {
        if (isLoaded && currentKey === null && !isPaused) {
            latest.current.onRemoved();
        }
    }, [currentKey, isLoaded, isPaused]);

    useEffect(() => {
        if (wasPaused.current && !isPaused) {
            if (currentKey === null) {
                latest.current.onRemoved();
            } else {
                void reload();
            }
        }
        wasPaused.current = isPaused;
    }, [currentKey, isPaused, reload]);

    const noteInput = useCallback(() => {
        hasInput.current = true;
    }, []);

    return { isWaitingForUser, failed, reload, noteInput };
}
