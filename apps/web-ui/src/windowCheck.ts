/**
 * Whether the code of a view could reach the internet from this window, around wyco. The window that
 * `pnpm shell:open` opens reaches wyco only by the name in its address. So a request to the same wyco by its
 * other name fails there, and works in any other window.
 */
export async function isOpenToInternet(): Promise<boolean> {
    const wyco = new URL("/health", window.location.href);
    wyco.hostname = wyco.hostname === "localhost" ? "127.0.0.1" : "localhost";
    try {
        // The answer can't be read, only that there is one
        await fetch(wyco, { mode: "no-cors", cache: "no-store" });
        return true;
    } catch {
        return false;
    }
}
