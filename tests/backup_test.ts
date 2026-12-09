import { assertEquals } from "jsr:@std/assert@1.0.14";
import { runBackup } from "../src/backup.ts";
import type { Config, DeckBackup } from "../src/types.ts";

const deckUrl = "https://tappedout.net/mtg-decks/example-deck/";
const brokenUrl = "https://tappedout.net/mtg-decks/broken-deck/";

const config = (outputDir: string, deckUrls = [deckUrl]): Config => ({
    folderUrl: null,
    deckUrls,
    outputDir,
    cronSchedule: "0 3 * * *",
    timezone: "UTC",
    runOnStart: false,
    requestDelayMs: 0,
    requestTimeoutMs: 1_000,
    maxRetries: 0,
    maxConcurrency: 1,
    cookie: null,
    userAgent: "test-agent",
});

async function withMockedFetch(
    action: (setQuantity: (value: number) => void) => Promise<void>,
): Promise<void> {
    const originalFetch = globalThis.fetch;
    let quantity = 1;
    globalThis.fetch = ((input: RequestInfo | URL) => {
        const url = new URL(input.toString());
        if (url.pathname.includes("broken-deck")) {
            return Promise.resolve(new Response("blocked", { status: 403 }));
        }
        return Promise.resolve(
            new Response(JSON.stringify({
                results: [
                    { name: "Example Commander", b: "main", qty: 1, cmdr: true },
                    { name: "Forest", b: "main", qty: quantity, alteration: "f" },
                ],
                next: null,
            })),
        );
    }) as typeof fetch;

    try {
        await action((value) => quantity = value);
    } finally {
        globalThis.fetch = originalFetch;
    }
}

Deno.test("runBackup writes card changes without rewriting unchanged decks", async () => {
    const outputDir = await Deno.makeTempDir({ dir: "tests", prefix: "backup-test-" });
    try {
        await withMockedFetch(async (setQuantity) => {
            const once = { discovered: 1, changed: 1, unchanged: 0, failed: 0 };
            assertEquals(await runBackup(config(outputDir)), once);
            assertEquals(await runBackup(config(outputDir)), {
                ...once,
                changed: 0,
                unchanged: 1,
            });
            setQuantity(2);
            assertEquals(await runBackup(config(outputDir)), once);

            const document = JSON.parse(
                await Deno.readTextFile(`${outputDir}/decks/example-deck/deck.json`),
            ) as DeckBackup;
            assertEquals(document.schemaVersion, 2);
            assertEquals(document.metadata, {
                title: null,
                description: null,
                commanderNames: ["Example Commander"],
            });
            assertEquals(document.cards[1].quantity, 2);
            assertEquals(document.cards[1].foil, true);
            assertEquals(document.cards[1].proxy, null);
            assertEquals(
                await Deno.readTextFile(`${outputDir}/decks/example-deck/deck.csv`),
                [
                    "Board,Qty,Name,Printing,Foil,Alter,Signed,Condition,Language,Commander,Proxy",
                    "main,1,Example Commander,,,,,,,True,",
                    "main,2,Forest,,True,,,,,,",
                    "",
                ].join("\n"),
            );
        });
    } finally {
        await Deno.remove(outputDir, { recursive: true });
    }
});

Deno.test("runBackup keeps going when one deck fails", async () => {
    const outputDir = await Deno.makeTempDir({ dir: "tests", prefix: "backup-test-" });
    try {
        await withMockedFetch(async () => {
            assertEquals(await runBackup(config(outputDir, [brokenUrl, deckUrl])), {
                discovered: 2,
                changed: 1,
                unchanged: 0,
                failed: 1,
            });
            const catalog = JSON.parse(await Deno.readTextFile(`${outputDir}/catalog.json`));
            assertEquals(catalog.decks.length, 2);
        });
    } finally {
        await Deno.remove(outputDir, { recursive: true });
    }
});
