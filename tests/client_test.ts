import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { RequestPacer, TappedOutClient } from "../src/tappedout.ts";
import type { Config } from "../src/types.ts";

const config: Config = {
    folderUrl: null,
    deckUrls: [],
    outputDir: "./backups",
    cronSchedule: "0 3 * * *",
    timezone: "UTC",
    runOnStart: false,
    requestDelayMs: 0,
    requestTimeoutMs: 1_000,
    maxRetries: 0,
    maxConcurrency: 1,
    cookie: null,
    userAgent: "test-agent",
};

async function withFetch(
    handler: (url: URL) => Response,
    action: () => Promise<void>,
): Promise<void> {
    const originalFetch = globalThis.fetch;
    globalThis.fetch =
        ((input: RequestInfo | URL) =>
            Promise.resolve(handler(new URL(input.toString())))) as typeof fetch;
    try {
        await action();
    } finally {
        globalThis.fetch = originalFetch;
    }
}

Deno.test("discoverDecks follows TappedOut folder API pagination", async () => {
    const requested: string[] = [];
    await withFetch((url) => {
        requested.push(`${url.pathname}${url.search}`);
        if (url.pathname === "/mtg-deck-folders/example/") {
            return new Response("window.django = { folderId: 7 };");
        }
        if (url.pathname === "/api/folder/7/detail/") {
            return new Response(JSON.stringify({
                folder: {
                    decks: [{ url: "/mtg-decks/alpha/", name: "Alpha Deck" }],
                    nextDecksIndex: 25,
                },
            }));
        }
        return new Response(JSON.stringify({
            results: [{ url: "/mtg-decks/beta/" }],
            nextDecksIndex: -1,
        }));
    }, async () => {
        const client = new TappedOutClient(config);
        assertEquals(
            await client.discoverDecks("https://tappedout.net/mtg-deck-folders/example/"),
            [
                { url: "https://tappedout.net/mtg-decks/alpha/", title: "Alpha Deck" },
                { url: "https://tappedout.net/mtg-decks/beta/", title: null },
            ],
        );
    });
    assertEquals(requested, [
        "/mtg-deck-folders/example/",
        "/api/folder/7/detail/",
        "/api/folder/7/decks/?start=25&amount=25",
    ]);
});

Deno.test("downloadDeck reads the board API and follows its pagination", async () => {
    const requested: string[] = [];
    await withFetch((url) => {
        requested.push(`${url.pathname}${url.search}`);
        if (url.searchParams.get("page") === "2") {
            return new Response(JSON.stringify({
                results: [{ name: "Island", b: "main", qty: 30, alteration: "" }],
                next: null,
            }));
        }
        return new Response(JSON.stringify({
            results: [
                { name: "Commander One", b: "main", qty: 1, cmdr: true, alteration: "f" },
                { name: "Commander Two", b: "main", qty: 1, cmdr: true, printings: [{}] },
            ],
            next: "https://tappedout.net/api/collection:deck/partner-deck/board/?page=2",
        }));
    }, async () => {
        const downloaded = await new TappedOutClient(config).downloadDeck(
            "https://tappedout.net/mtg-decks/partner-deck/",
        );
        assertEquals(downloaded.cards.map((card) => [card.name, card.quantity]), [
            ["Commander One", 1],
            ["Commander Two", 1],
            ["Island", 30],
        ]);
        assertEquals(downloaded.cards[0].foil, true);
        assertEquals(downloaded.cards[1].raw.printings, undefined);
        assertEquals(
            downloaded.dataUrl,
            "https://tappedout.net/api/collection:deck/partner-deck/board/",
        );
        assertEquals(downloaded.csv.split("\n")[1], "main,1,Commander One,,True,,,,,True,");
    });
    assertEquals(requested, [
        "/api/collection:deck/partner-deck/board/",
        "/api/collection:deck/partner-deck/board/?page=2",
    ]);
});

Deno.test("a 403 is not retried", async () => {
    let calls = 0;
    await withFetch(() => {
        calls++;
        return new Response("blocked", { status: 403, statusText: "Forbidden" });
    }, async () => {
        await assertRejects(
            () =>
                new TappedOutClient({ ...config, maxRetries: 3 }).downloadDeck(
                    "https://tappedout.net/mtg-decks/blocked/",
                ),
            Error,
            "403 Forbidden",
        );
    });
    assertEquals(calls, 1);
});

Deno.test("RequestPacer spaces concurrent request starts", async () => {
    const pacer = new RequestPacer(25);
    const starts: number[] = [];
    await Promise.all(Array.from({ length: 3 }, async () => {
        await pacer.waitForTurn();
        starts.push(Date.now());
    }));

    assertEquals(starts.length, 3);
    assertEquals(starts[1] - starts[0] >= 15, true);
    assertEquals(starts[2] - starts[1] >= 15, true);
});
