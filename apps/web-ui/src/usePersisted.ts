import { useEffect, useState } from "react";

/** State kept in this browser. Only layout and preferences belong here, never private values. */
export function usePersisted<T>(key: string, initial: T) {
    const [value, setValue] = useState<T>(() => {
        try {
            const raw = localStorage.getItem(`wyco.${key}`);
            return raw === null ? initial : (JSON.parse(raw) as T);
        } catch {
            return initial;
        }
    });
    useEffect(() => {
        try {
            localStorage.setItem(`wyco.${key}`, JSON.stringify(value));
        } catch {
            // Storage may be full or blocked; the choice then lasts until reload
        }
    }, [key, value]);
    return [value, setValue] as const;
}
