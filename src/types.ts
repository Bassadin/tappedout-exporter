export const EXPECTED_COLUMNS = [
    "Board",
    "Qty",
    "Name",
    "Printing",
    "Foil",
    "Alter",
    "Signed",
    "Condition",
    "Language",
    "Commander",
    "Proxy",
] as const;

export type ExpectedColumn = (typeof EXPECTED_COLUMNS)[number];

export interface Card {
    board: string;
    quantity: number;
    name: string;
    printing: string | null;
    foil: boolean;
    /** Not available from TappedOut's API: always null since schema version 2. */
    alter: boolean | null;
    signed: boolean;
    condition: string | null;
    language: string | null;
    commander: boolean;
    /** Read from the card's HTML in TappedOut's API; null when that HTML is missing. */
    proxy: boolean | null;
    /** The card's fields as returned by TappedOut, minus prices and other volatile ones. */
    raw: Record<string, string>;
}

export interface DeckBackup {
    schemaVersion: 2;
    sourceUrl: string;
    /** TappedOut API URL the cards were read from. */
    dataUrl: string;
    slug: string;
    backedUpAt: string;
    metadata: DeckMetadata;
    cards: Card[];
}

export interface DeckMetadata {
    /** Deck name as listed in its folder; description is not available from the API. */
    title: string | null;
    description: string | null;
    /** Card names marked as commanders by TappedOut; empty when the deck has none. */
    commanderNames: string[];
}

export interface CatalogDeck {
    slug: string;
    sourceUrl: string;
    path: string;
}

export interface Catalog {
    schemaVersion: 1;
    folderUrl: string | null;
    updatedAt: string;
    decks: CatalogDeck[];
}

export interface Config {
    folderUrl: string | null;
    deckUrls: string[];
    outputDir: string;
    cronSchedule: string;
    timezone: string;
    runOnStart: boolean;
    requestDelayMs: number;
    requestTimeoutMs: number;
    maxRetries: number;
    maxConcurrency: number;
    cookie: string | null;
    userAgent: string;
}
