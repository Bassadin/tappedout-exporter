import { stringify } from "jsr:@std/csv@1.0.6/stringify";
import { type Card, type Config, EXPECTED_COLUMNS } from "./types.ts";

const TAPPEDOUT_HOST = "tappedout.net";
const DECK_PATH = /^\/mtg-decks\/([^/]+)\/?$/;

function sleep(milliseconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Serializes request starts across all workers while allowing their responses to
 * download concurrently. This keeps request rate independent of deck concurrency.
 */
export class RequestPacer {
    #nextRequestAt = 0;
    #tail: Promise<void> = Promise.resolve();

    constructor(private readonly minimumDelayMs: number) {}

    async waitForTurn(): Promise<void> {
        let release: () => void;
        const previous = this.#tail;
        this.#tail = new Promise<void>((resolve) => release = resolve);
        await previous;

        const scheduledAt = Math.max(Date.now(), this.#nextRequestAt);
        this.#nextRequestAt = scheduledAt + this.minimumDelayMs;
        release!();
        await sleep(Math.max(0, scheduledAt - Date.now()));
    }
}

/** An HTTP error that retrying will not fix (any 4xx except 429). */
class PermanentHttpError extends Error {}

export function assertTappedOutUrl(input: string): URL {
    const url = new URL(input);
    if (url.protocol !== "https:" || url.hostname !== TAPPEDOUT_HOST) {
        throw new Error(`Only https://${TAPPEDOUT_HOST} URLs are accepted: ${input}`);
    }
    url.hash = "";
    return url;
}

export function normalizeDeckUrl(input: string): string {
    const url = assertTappedOutUrl(input);
    const match = url.pathname.match(DECK_PATH);
    if (!match) {
        throw new Error(`Not a TappedOut deck URL: ${input}`);
    }
    return `https://${TAPPEDOUT_HOST}/mtg-decks/${match[1]}/`;
}

export function deckSlug(input: string): string {
    const url = new URL(normalizeDeckUrl(input));
    const match = url.pathname.match(DECK_PATH);
    if (!match) throw new Error(`Could not determine deck slug: ${input}`);
    return match[1];
}

/**
 * TappedOut's own JSON endpoint for a deck's card list. Unlike the deck page and its
 * `?fmt=csv` export, it is not behind Cloudflare's bot challenge. It has no
 * altered-art state, though.
 */
export function boardUrl(input: string): string {
    return `https://${TAPPEDOUT_HOST}/api/collection:deck/${deckSlug(input)}/board/`;
}

export function extractDeckUrls(html: string): string[] {
    const decoded = html.replaceAll("&amp;", "&");
    const urls = new Set<string>();
    const pattern = /href\s*=\s*["']([^"']*\/mtg-decks\/[^"'?#/]+\/?(?:[?#][^"']*)?)["']/gi;

    for (const match of decoded.matchAll(pattern)) {
        try {
            urls.add(normalizeDeckUrl(new URL(match[1], `https://${TAPPEDOUT_HOST}`).toString()));
        } catch {
            // Ignore unrelated or malformed anchors.
        }
    }

    return [...urls].sort();
}

/** One card row as returned by `/api/collection:deck/<slug>/board/`. */
export type BoardEntry = Record<string, unknown>;

/**
 * TappedOut has no proxy field in its API, but the HTML it sends for each card shows a
 * proxy as `<strong>&nbsp;P</strong>` after the card name. Returns `null` (unknown) when
 * there is no such HTML to read.
 */
function proxyFromSnippet(snippet: unknown): boolean | null {
    if (typeof snippet !== "string" || !snippet.includes("</a>")) return null;
    return /<strong>(?:&nbsp;|\s)*P(?:&nbsp;|\s)*<\/strong>/.test(snippet);
}

/**
 * Whether a field says nothing about the owner's deck and is left out of `raw`: these
 * change on TappedOut's side and would make decks look changed on almost every run.
 */
function isVolatileField(key: string, printingPicked: boolean): boolean {
    // `printings` lists every printing and makes up most of the ~2 MB per deck. `snippet`
    // is HTML that repeats the other fields and the market prices.
    if (key === "printings" || key === "snippet" || /price|_tix$/.test(key)) return true;
    // TappedOut's default printing moves when a card is reprinted.
    if (key === "cannonical_set") return true;
    return !printingPicked && ["tla", "image", "rarity"].includes(key);
}

/**
 * Turn one board API entry into a card. Altered-art state is not in the API, so it is
 * `null` (unknown) rather than `false`.
 */
export function cardFromBoardEntry(entry: BoardEntry, index: number): Card {
    const name = entry.name;
    const board = entry.b;
    const quantity = entry.qty;
    if (typeof name !== "string" || name === "") {
        throw new Error(`Board entry ${index + 1} has no card name`);
    }
    if (typeof board !== "string" || board === "") {
        throw new Error(`Board entry ${index + 1} (${name}) has no board`);
    }
    if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 1) {
        throw new Error(`Board entry ${index + 1} (${name}) has an invalid quantity: ${quantity}`);
    }

    const text = (value: unknown): string | null =>
        typeof value === "string" && value !== "" ? value : null;
    const alteration = typeof entry.alteration === "string" ? entry.alteration : "";

    const printingPicked = entry.fixed_tla === true;

    const raw: Record<string, string> = {};
    for (const [key, value] of Object.entries(entry)) {
        if (value === undefined || isVolatileField(key, printingPicked)) continue;
        raw[key] = typeof value === "string" ? value : JSON.stringify(value);
    }

    return {
        board,
        quantity,
        name,
        // `tla` is always filled (TappedOut's default printing); `fixed_tla` marks a
        // printing the deck owner picked, which is what the CSV export's column held.
        printing: printingPicked ? text(entry.tla) : null,
        foil: alteration.includes("f"),
        alter: null,
        signed: entry.signed === true,
        condition: null,
        language: text(entry.language),
        commander: entry.cmdr === true,
        proxy: proxyFromSnippet(entry.snippet),
        raw,
    };
}

/** Write cards in the column layout of TappedOut's own CSV export. */
export function cardsToCsv(cards: Card[]): string {
    const flag = (value: boolean | null): string => value ? "True" : "";
    const rows = cards.map((card): Record<string, string> => ({
        Board: card.board,
        Qty: card.quantity.toString(),
        Name: card.name,
        Printing: card.printing ?? "",
        Foil: flag(card.foil),
        Alter: flag(card.alter),
        Signed: flag(card.signed),
        Condition: card.condition ?? "",
        Language: card.language ?? "",
        Commander: flag(card.commander),
        Proxy: flag(card.proxy),
    }));
    // The old exporter stored TappedOut's CSV with LF line endings; keep files comparable.
    return stringify(rows, { columns: [...EXPECTED_COLUMNS] }).replaceAll("\r\n", "\n");
}

export function extractFolderId(html: string): number {
    const match = html.match(/\bfolderId\s*:\s*(\d+)/);
    const folderId = Number(match?.[1]);
    if (!Number.isInteger(folderId) || folderId < 1) {
        throw new Error("Could not find the folder ID in TappedOut's folder page");
    }
    return folderId;
}

interface FolderDeck {
    url: string;
    name?: string;
}

interface FolderDetailResponse {
    folder?: {
        decks?: FolderDeck[];
        nextDecksIndex?: number;
    };
}

interface FolderPageResponse {
    results?: FolderDeck[];
    nextDecksIndex?: number;
}

interface BoardResponse {
    results?: BoardEntry[];
    next?: string | null;
}

/** A deck found in a folder, with the name the folder lists for it. */
export interface FolderEntry {
    url: string;
    title: string | null;
}

function parseJson<T>(source: string, label: string): T {
    try {
        return JSON.parse(source) as T;
    } catch (error) {
        throw new Error(`TappedOut returned invalid JSON for ${label}`, { cause: error });
    }
}

export class TappedOutClient {
    constructor(
        private readonly config: Config,
        private readonly pacer = new RequestPacer(config.requestDelayMs),
    ) {}

    async #fetch(url: string, accept: string): Promise<string> {
        const target = assertTappedOutUrl(url);
        let lastError: unknown;

        for (let attempt = 0; attempt <= this.config.maxRetries; attempt++) {
            await this.pacer.waitForTurn();

            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
            try {
                const headers = new Headers({
                    "Accept": accept,
                    "Accept-Language": "en-US,en;q=0.8",
                    "Cache-Control": "no-cache",
                    "Referer": `https://${TAPPEDOUT_HOST}/`,
                    "User-Agent": this.config.userAgent,
                });
                if (this.config.cookie) headers.set("Cookie", this.config.cookie);

                const response = await fetch(target, {
                    headers,
                    redirect: "follow",
                    signal: controller.signal,
                });
                const body = await response.text();

                if (response.ok) return body;
                const message = `TappedOut returned ${response.status} ${response.statusText} ` +
                    `for ${target}`;
                if (response.status < 500 && response.status !== 429) {
                    throw new PermanentHttpError(message);
                }
                lastError = new Error(message);

                const retryAfterHeader = response.headers.get("retry-after");
                const retryAfter = retryAfterHeader === null
                    ? Number.NaN
                    : Number(retryAfterHeader);
                const backoff = Number.isFinite(retryAfter) && retryAfter > 0
                    ? retryAfter * 1000
                    : 2 ** attempt * 1000;
                if (attempt < this.config.maxRetries) {
                    console.warn(
                        `[http] ${response.status} from TappedOut; retrying in ${backoff} ms ` +
                            `(${attempt + 1}/${this.config.maxRetries})`,
                    );
                    await sleep(backoff);
                }
            } catch (error) {
                if (error instanceof PermanentHttpError) throw error;
                lastError = error;
                if (attempt < this.config.maxRetries) {
                    const backoff = 2 ** attempt * 1000;
                    console.warn(
                        `[http] Request failed; retrying in ${backoff} ms ` +
                            `(${attempt + 1}/${this.config.maxRetries}): ${error}`,
                    );
                    await sleep(backoff);
                }
            } finally {
                clearTimeout(timeout);
            }
        }

        throw lastError instanceof Error ? lastError : new Error(String(lastError));
    }

    async discoverDecks(folderUrl: string): Promise<FolderEntry[]> {
        const first = assertTappedOutUrl(folderUrl);
        if (!first.pathname.startsWith("/mtg-deck-folders/")) {
            throw new Error(`Not a TappedOut deck folder URL: ${folderUrl}`);
        }

        const html = await this.#fetch(first.toString(), "text/html");
        const folderId = extractFolderId(html);
        const detailUrl = new URL(`/api/folder/${folderId}/detail/`, first);
        const detail = parseJson<FolderDetailResponse>(
            await this.#fetch(detailUrl.toString(), "application/json"),
            "folder detail",
        );
        if (!Array.isArray(detail.folder?.decks)) {
            throw new Error("TappedOut's folder detail response did not contain a deck list");
        }

        const decks = new Map<string, string | null>();
        const add = (deck: FolderDeck) => {
            if (typeof deck.url !== "string") return;
            const url = normalizeDeckUrl(new URL(deck.url, first).toString());
            const title = typeof deck.name === "string" && deck.name.trim() !== ""
                ? deck.name.trim()
                : null;
            decks.set(url, title ?? decks.get(url) ?? null);
        };
        detail.folder.decks.forEach(add);

        let nextIndex = detail.folder.nextDecksIndex ?? -1;
        let pages = 0;
        while (nextIndex >= 0) {
            if (pages++ >= 50) {
                throw new Error("Folder API pagination exceeded the 50-page safety limit");
            }
            const pageUrl = new URL(`/api/folder/${folderId}/decks/`, first);
            pageUrl.searchParams.set("start", nextIndex.toString());
            pageUrl.searchParams.set("amount", "25");
            const page = parseJson<FolderPageResponse>(
                await this.#fetch(pageUrl.toString(), "application/json"),
                "folder deck page",
            );
            if (!Array.isArray(page.results) || typeof page.nextDecksIndex !== "number") {
                throw new Error("TappedOut's folder page response had an unexpected shape");
            }
            page.results.forEach(add);
            if (page.nextDecksIndex === nextIndex && page.nextDecksIndex >= 0) {
                throw new Error("TappedOut's folder pagination did not advance");
            }
            nextIndex = page.nextDecksIndex;
        }

        if (decks.size === 0) {
            throw new Error(
                "No decks found in the folder. If it is private, set TAPPEDOUT_COOKIE to your browser Cookie header.",
            );
        }
        return [...decks.entries()]
            .map(([url, title]) => ({ url, title }))
            .sort((a, b) => a.url < b.url ? -1 : a.url > b.url ? 1 : 0);
    }

    async downloadDeck(
        deckUrl: string,
    ): Promise<{ csv: string; cards: Card[]; dataUrl: string }> {
        const dataUrl = boardUrl(deckUrl);
        const entries: BoardEntry[] = [];
        let next: string | null = dataUrl;
        let pages = 0;
        while (next !== null) {
            if (pages++ >= 50) {
                throw new Error(`Board API pagination exceeded the 50-page limit for ${deckUrl}`);
            }
            const page: BoardResponse = parseJson<BoardResponse>(
                await this.#fetch(next, "application/json"),
                `deck board ${deckUrl}`,
            );
            if (!Array.isArray(page.results)) {
                throw new Error(`TappedOut's board response for ${deckUrl} had no card list`);
            }
            entries.push(...page.results);
            next = typeof page.next === "string" && page.next !== ""
                ? new URL(page.next, dataUrl).toString()
                : null;
        }

        if (entries.length === 0) {
            throw new Error(`TappedOut returned an empty card list for ${deckUrl}`);
        }
        try {
            const cards = entries.map(cardFromBoardEntry);
            return { csv: cardsToCsv(cards), cards, dataUrl };
        } catch (error) {
            throw new Error(`Invalid board data for ${deckUrl}: ${error}`, { cause: error });
        }
    }
}
