import { useEffect, useState } from "react";
import { isOpenToInternet } from "../windowCheck.js";

/** Says so if wyco can't hold back the views in this window, and how to open one where it can. */
export function WindowNote({ isOffline }: { isOffline: boolean }) {
    const [isOpen, setIsOpen] = useState(false);
    useEffect(() => {
        // The check needs an answer from wyco
        if (!isOffline) {
            void isOpenToInternet().then(setIsOpen);
        }
    }, [isOffline]);

    if (!isOpen) {
        return null;
    }
    return (
        <details className="window-note">
            <summary>Apps can get around wyco in this window</summary>
            <p>An app's view could send what it shows to the internet, without asking you.</p>
            <p>
                To prevent that, run <code>pnpm shell:open</code> in the wyco folder. It opens wyco in a window
                of its own. For another computer, add <code>--print</code>.
            </p>
        </details>
    );
}
