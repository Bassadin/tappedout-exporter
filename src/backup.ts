import { pooledMap } from "jsr:@std/async@1.5.0/pool";
import { dirname, join } from "jsr:@std/path@1.1.2";
import type { Catalog, Config, DeckBackup, DeckMetadata } from "./types.ts";
import { deckSlug, normalizeDeckUrl, RequestPacer, TappedOutClient } from "./tappedout.ts";

async function readTextIfPresent(path: string): Promise<string | null> {
    try {
        return await Deno.readTextFile(path);
    } catch (error) {
        if (error instanceof Deno.errors.NotFound) return null;
        throw error;
    }
}

async function writeIfChanged(path: string, content: string): Promise<boolean> {
    if (await readTextIfPresent(path) === content) return false;
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.writeTextFile(path, content);
    return true;
}

function documentMatches(
    existingJson: string | null,
    cards: DeckBackup["cards"],
    metadata: DeckMetadata,
): boolean {
    if (existingJson === null) return false;
    try {
        const existing = JSON.parse(existingJson) as Partial<DeckBackup>;
        // Older backups (schema 1) came from the CSV export: replace them once.
        return existing.schemaVersion === 2 &&
            existing.metadata?.title === metadata.title &&
            existing.metadata.description === metadata.description &&
            JSON.stringify(existing.metadata.commanderNames) ===
                JSON.stringify(metadata.commanderNames) &&
            JSON.stringify(existing.cards) === JSON.stringify(cards);
    } catch {
        return false;
    }
}

export interface BackupResult {
    discovered: number;
    changed: number;
    unchanged: number;
    failed: number;
}

export async function runBackup(config: Config): Promise<BackupResult> {
    const requestPacer = new RequestPacer(config.requestDelayMs);
    const titles = new Map<string, string | null>(
        config.deckUrls.map((url) => [normalizeDeckUrl(url), null]),
    );
    if (config.folderUrl) {
        const client = new TappedOutClient(config, requestPacer);
        for (const { url, title } of await client.discoverDecks(config.folderUrl)) {
            titles.set(url, title ?? titles.get(url) ?? null);
        }
    }
    if (titles.size === 0) {
        throw new Error("Configure FOLDER_URL and/or at least one URL in DECK_URLS");
    }

    const processDeck = async (sourceUrl: string) => {
        const slug = deckSlug(sourceUrl);
        console.log(`[backup] Fetching ${slug}`);
        try {
            // Workers can download responses in parallel, while the shared pacer limits
            // request starts across the entire backup run.
            const client = new TappedOutClient(config, requestPacer);
            const downloaded = await client.downloadDeck(sourceUrl);
            const metadata: DeckMetadata = {
                title: titles.get(sourceUrl) ?? null,
                description: null,
                commanderNames: downloaded.cards
                    .filter((card) => card.commander)
                    .map((card) => card.name),
            };
            const directory = join(config.outputDir, "decks", slug);
            const rawPath = join(directory, "deck.csv");
            const jsonPath = join(directory, "deck.json");
            const rawChanged = await writeIfChanged(rawPath, downloaded.csv);
            const existingJson = await readTextIfPresent(jsonPath);

            if (rawChanged || !documentMatches(existingJson, downloaded.cards, metadata)) {
                const document: DeckBackup = {
                    schemaVersion: 2,
                    sourceUrl,
                    dataUrl: downloaded.dataUrl,
                    slug,
                    backedUpAt: new Date().toISOString(),
                    metadata,
                    cards: downloaded.cards,
                };
                await writeIfChanged(
                    jsonPath,
                    `${JSON.stringify(document, null, 2)}\n`,
                );
                console.log(`[backup] Updated ${slug} (${downloaded.cards.length} rows)`);
                return { changed: true, failed: false, slug, sourceUrl };
            }
            console.log(`[backup] Unchanged ${slug}`);
            return { changed: false, failed: false, slug, sourceUrl };
        } catch (error) {
            // One deck failing must not stop the others; its previous backup stays on disk.
            console.error(`[backup] Failed ${slug}: ${error}`);
            return { changed: false, failed: true, slug, sourceUrl };
        }
    };

    const processed = await Array.fromAsync(
        pooledMap(config.maxConcurrency, [...titles.keys()].sort(), processDeck),
    );
    const failed = processed.filter((deck) => deck.failed).length;
    if (failed === processed.length) {
        throw new Error(`All ${failed} decks failed; catalog left unchanged`);
    }
    const changed = processed.filter((deck) => deck.changed).length;
    const unchanged = processed.length - changed - failed;
    const catalogDecks = processed.map(({ slug, sourceUrl }) => ({
        slug,
        sourceUrl,
        path: `decks/${slug}`,
    }));

    const catalogPath = join(config.outputDir, "catalog.json");
    const existingCatalogText = await readTextIfPresent(catalogPath);
    let catalogChanged = true;
    if (existingCatalogText) {
        try {
            const existing = JSON.parse(existingCatalogText) as Catalog;
            catalogChanged = existing.folderUrl !== config.folderUrl ||
                JSON.stringify(existing.decks) !== JSON.stringify(catalogDecks);
        } catch {
            // Replace an invalid catalog.
        }
    }
    if (catalogChanged) {
        const catalog: Catalog = {
            schemaVersion: 1,
            folderUrl: config.folderUrl,
            updatedAt: new Date().toISOString(),
            decks: catalogDecks,
        };
        await writeIfChanged(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);
    }

    return { discovered: titles.size, changed, unchanged, failed };
}
