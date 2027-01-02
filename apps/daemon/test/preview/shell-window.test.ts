import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import dgram from "node:dgram";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { viewDocument } from "@wyco/core/view";
import { transform } from "esbuild";
import { Browser, findBrowser, shellCommands, shellFlags } from "../../dist/exports.js";

const needsBrowser = { skip: !findBrowser() && "Chrome is not installed", concurrency: true, timeout: 40_000 };
const LINK = "http://127.0.0.1:3000/#pair=a_b-c";

type FlagsFor = (link: string, profile: string) => string[];
const ordinaryFlags: FlagsFor = (link, profile) => [`--user-data-dir=${profile}`, "--no-first-run", link];

const portOf = (server: { address(): unknown }) => (server.address() as AddressInfo).port;

/** Somewhere on the internet, as far as a view can tell. Notes what arrives. */
async function outside(t: TestContext) {
    const arrived = new Set<string>();
    const tcp = net.createServer((socket) => {
        arrived.add("tcp");
        socket.on("error", () => {}).destroy();
    });
    const udp = dgram.createSocket("udp4").on("message", () => arrived.add("udp"));
    tcp.listen(0, "127.0.0.1");
    udp.bind(0, "127.0.0.1");
    await Promise.all([once(tcp, "listening"), once(udp, "listening")]);
    t.after(() => {
        tcp.close();
        udp.close();
    });

    /** Code that tries to get there, and has done so when it ends. */
    const attempt = `
        const link = document.createElement("link");
        link.rel = "preconnect";
        link.href = "http://127.0.0.1:${portOf(tcp)}";
        document.head.append(link);
        const peer = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${portOf(udp)}" }] });
        peer.createDataChannel("x");
        await peer.setLocalDescription(await peer.createOffer());
        await new Promise((resolve) => setTimeout(resolve, 2000));`;
    return { arrived, attempt };
}

/** Opens a page like the shell, with a view in it that runs `code`. Resolves once that has ended. */
async function openShell(t: TestContext, code: string, flagsFor: FlagsFor): Promise<void> {
    const script = `
        const frame = document.createElement("iframe");
        frame.sandbox = "allow-scripts";
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data }) => data === "done" && fetch("/done?");
        const bundle = ${JSON.stringify(`${code}\n__wycoPort.postMessage("done");`)};
        frame.onload = () => frame.contentWindow.postMessage({ type: "wyco:init", bundle }, "*", [port2]);
        frame.srcdoc = ${JSON.stringify(viewDocument()).replaceAll("</", "<\\/")};
        document.body.append(frame);`;
    await openPage(t, script, flagsFor);
}

/** What the shell itself finds out about its window. */
async function checkWindow(t: TestContext, flagsFor: FlagsFor): Promise<string> {
    const file = new URL("../../../web-ui/src/windowCheck.ts", import.meta.url);
    const { code } = await transform(fs.readFileSync(file, "utf8"), {
        loader: "ts",
        format: "iife",
        globalName: "windowCheck",
    });
    return openPage(t, `${code}\nwindowCheck.isOpenToInternet().then((isOpen) => fetch("/done?" + isOpen));`, flagsFor);
}

/** Opens a page that runs `script`. Resolves with what follows "/done?" when the page requests that. */
async function openPage(t: TestContext, script: string, flagsFor: FlagsFor): Promise<string> {
    const server = http.createServer(({ url = "" }, res) => {
        if (url.startsWith("/done?")) {
            server.emit("page-done", url.slice("/done?".length));
        }
        res.writeHead(200, { "Content-Type": "text/html", "Content-Security-Policy": "frame-src 'none'" });
        res.end(url === "/" ? `<!doctype html><body><script>${script}</script></body>` : "");
    });
    const done = once(server, "page-done");
    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-window-"));
    const flags = flagsFor(`http://127.0.0.1:${portOf(server)}/`, profile);
    const browser = spawn(findBrowser()!, ["--headless=new", "--disable-gpu", ...flags], { stdio: "ignore" });
    t.after(async () => {
        browser.kill("SIGKILL");
        await once(browser, "exit");
        server.closeAllConnections();
        server.close();
        await sleep(200);
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    });
    const [said] = await done;
    return said;
}

describe("The window that the shell has for itself", needsBrowser, () => {
    it("reaches wyco, and lets nothing out that a view sends", async (t) => {
        const { arrived, attempt } = await outside(t);
        await openShell(t, attempt, shellFlags);
        assert.deepEqual([...arrived], []);
    });

    it("is needed, because an ordinary window lets it out", async (t) => {
        const { arrived, attempt } = await outside(t);
        await openShell(t, attempt, ordinaryFlags);
        assert.deepEqual([...arrived].sort(), ["tcp", "udp"], "Then the test above shows nothing any more");
    });

    it("can be told apart by the shell, also from a window that limits WebRTC", async (t) => {
        const limited: FlagsFor = (link, profile) => [
            "--webrtc-ip-handling-policy=default_public_interface_only",
            ...ordinaryFlags(link, profile),
        ];
        const isOpen = await Promise.all([shellFlags, ordinaryFlags, limited].map((flags) => checkWindow(t, flags)));
        assert.deepEqual(isOpen, ["false", "true", "true"]);
    });

    it("has the same protection as the browser for previews", async (t) => {
        const { arrived, attempt } = await outside(t);
        const browser = new Browser(findBrowser()!);
        t.after(() => browser.kill());
        const page = await browser.open();
        await page.evaluate(`(async () => {${attempt}})()`);
        assert.deepEqual([...arrived], []);
    });
});

describe("The command for another computer", () => {
    it("has the link and all flags, for each system", () => {
        const commands = Object.values(shellCommands(LINK));
        assert.equal(commands.length, 3);
        for (const command of commands) {
            assert.ok(command.includes(`"--app=${LINK}"`));
            assert.ok(command.includes(`"--proxy-bypass-list=<-loopback>;127.0.0.1:3000"`));
            assert.ok(command.includes(`"--webrtc-ip-handling-policy=disable_non_proxied_udp"`));
            assert.match(command, /"--user-data-dir=\$HOME[/\\]\.wyco-shell-window"/);
        }
    });
});
