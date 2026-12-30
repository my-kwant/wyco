/**
 * Changes to the code of a unit: any number of blocks, each with the lines to find and those to put
 * in their place. Models know this form from coding tools. It is one plain text, because a smaller
 * model lost track of the quotes in every third submission that had code nested in an object.
 */
const SEARCH = /^<{5,9} ?SEARCH$/;
const DIVIDER = /^={5,9}$/;
const REPLACE = /^>{5,9} ?REPLACE$/;

const FORM = "<<<<<<< SEARCH\n(lines as they are now)\n=======\n(lines to put there)\n>>>>>>> REPLACE";

interface Edit {
    find: string[];
    put: string[];
}

/** Null if a block is not complete. What stands between blocks is ignored. */
function readEdits(text: string): Edit[] | null {
    const edits: Edit[] = [];
    let open: Edit | null = null;
    let part: string[] | null = null;

    for (const line of linesOf(text)) {
        const mark = line.trimEnd();
        if (SEARCH.test(mark)) {
            if (open) {
                return null;
            }
            open = { find: [], put: [] };
            part = open.find;
        } else if (open && part === open.find && DIVIDER.test(mark)) {
            part = open.put;
        } else if (open && part === open.put && REPLACE.test(mark)) {
            edits.push(open);
            open = part = null;
        } else {
            part?.push(line);
        }
    }
    return open ? null : edits;
}

function linesOf(text: string): string[] {
    return text.split(/\r?\n/);
}

/** The indexes at which these lines start. Spaces at the end of a line can't be seen, so they don't count. */
function placesOf(find: string[], lines: string[], clean = (line: string) => line.trimEnd()): number[] {
    const [wanted, all] = [find.map(clean), lines.map(clean)];
    return all.flatMap((_, at) => (wanted.every((line, i) => all[at + i] === line) ? [at] : []));
}

/** Says what to look at, so that the agent needn't read all of the code again. */
function whyNotFound(find: string[], lines: string[]): string {
    const trimmed = (line: string) => line.trim();
    const [elsewhere] = placesOf(find, lines, trimmed);
    if (elsewhere !== undefined) {
        return `these lines are in the code from line ${elsewhere + 1}, but indented differently.`;
    }

    const known = new Set(lines.map(trimmed));
    const missing = find.map(trimmed).find((line) => !known.has(line));
    if (missing !== undefined) {
        return `this line is not in the code: ${missing.slice(0, 160)}`;
    }
    return "these lines are in the code, but not directly after one another.";
}

/** Either all edits are made, one after the other, or none is. */
export function applyEdits(source: string, text: string): { source: string } | { problems: string[] } {
    const edits = readEdits(text);
    if (!edits?.length) {
        return { problems: [`edits: ${edits ? "there are none" : "one is not complete"}. Write each as:\n${FORM}`] };
    }

    const lines = linesOf(source);
    const problems: string[] = [];
    edits.forEach(({ find, put }, i) => {
        const fail = (why: string) => problems.push(`Edit ${i + 1}: ${why}`);
        if (find.every((line) => line.trim() === "")) {
            fail("it searches for nothing. To add lines, search for one beside them, and repeat it.");
            return;
        }

        const places = placesOf(find, lines);
        if (places.length === 1) {
            lines.splice(places[0], find.length, ...put);
        } else if (places.length === 0) {
            fail(whyNotFound(find, lines));
        } else {
            const at = places.map((place) => place + 1).join(", ");
            fail(`these lines are in the code ${places.length} times, at lines ${at}. Search for more of the lines around them.`);
        }
    });
    return problems.length > 0 ? { problems: [...problems, "None of the edits was made."] } : { source: lines.join("\n") };
}
