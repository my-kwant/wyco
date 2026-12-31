import { useState } from "react";

/** Sends what the user decided, and says so if that didn't work. */
export function useDecision(onDecided: () => void) {
    const [isBusy, setIsBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const decide = async (send: () => Promise<void>) => {
        setIsBusy(true);
        setError(null);
        try {
            await send();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        setIsBusy(false);
        onDecided();
    };
    return { isBusy, error, decide };
}
