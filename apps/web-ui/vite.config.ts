import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
    plugins: [react()],
    server: {
        port: 5173,
        headers: {
            // Keep in step with SHELL_CSP in apps/daemon/src/http/shell-page.ts
            "Content-Security-Policy":
                "frame-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        },
        // Same-origin with the daemon, as in production. Start the daemon with
        // WYCO_DEV_ORIGIN=http://localhost:5173 so it accepts this origin.
        proxy: Object.fromEntries(
            ["/health", "/catalogue", "/units", "/sessions", "/invoke", "/requests", "/view", "/events", "/audit", "/shell", "/notifications", "/sources", "/devices"].map(
                (route) => [
                    route,
                    {
                        target: process.env.WYCO_DAEMON_URL ?? "http://127.0.0.1:3000",
                        changeOrigin: true,
                    },
                ],
            ),
        ),
    },
});
