import fs from "node:fs/promises";
import path from "node:path";
import { createServer, request } from "@wyco/sdk";
import { z } from "zod";

/** The songs in the folder `MUSIC_DIR`, and in the folders inside it. An app plays them, not this source. */
const music = createServer("music", { description: "The songs in a folder on this computer" });

/** What browsers can play. */
const IS_SONG = /\.(mp3|m4a|aac|flac|ogg|opus|wav)$/i;

/** A song is sent in one piece. */
const MAX_MB = 50;

const folder = () => {
    if (!process.env.MUSIC_DIR) {
        throw new Error("MUSIC_DIR is not set");
    }
    return path.resolve(process.env.MUSIC_DIR);
};

async function findSongs(): Promise<string[]> {
    const files = await fs.readdir(folder(), { recursive: true });
    return files.filter((file) => IS_SONG.test(file)).sort();
}

/** Reads names such as "Artist - Title.mp3". */
function describeSong(file: string) {
    const { name } = path.parse(file);
    const [, artist, title] = /^(.+?) - (.+)$/.exec(name) ?? [];
    return { id: file, title: title ?? name, artist: artist ?? null };
}

music.register(
    request("songs", {
        description: "All songs, by the name of their file",
        output: z.array(
            z.object({
                id: z.string().describe("For music.song"),
                title: z.string(),
                artist: z.string().nullable(),
            }),
        ),
        handler: async () => (await findSongs()).map(describeSong),
    }),
);

music.register(
    request("song", {
        description: "The audio file of a song, for a view that plays it",
        input: z.object({ id: z.string().describe("From music.songs") }),
        output: z.object({ base64: z.string().describe("The whole file") }),
        handler: async (_ctx, { id }) => {
            // Only what is in the list, or "../" would lead to every other file
            if (!(await findSongs()).includes(id)) {
                throw new Error(`There is no song "${id}"`);
            }
            const file = path.join(folder(), id);
            const { size } = await fs.stat(file);
            if (size > MAX_MB * 1024 * 1024) {
                throw new Error(`"${id}" is larger than ${MAX_MB} MB`);
            }
            return { base64: await fs.readFile(file, "base64") };
        },
    }),
);

await music.serve();
