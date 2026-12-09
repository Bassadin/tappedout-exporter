import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.14";
import {
    boardUrl,
    cardFromBoardEntry,
    deckSlug,
    extractDeckUrls,
    extractFolderId,
    normalizeDeckUrl,
} from "../src/tappedout.ts";

Deno.test("normalizeDeckUrl drops query strings and adds a trailing slash", () => {
    assertEquals(
        normalizeDeckUrl("https://tappedout.net/mtg-decks/example/?fmt=csv"),
        "https://tappedout.net/mtg-decks/example/",
    );
    assertEquals(deckSlug("https://tappedout.net/mtg-decks/example"), "example");
});

Deno.test("URLs on other origins are rejected", () => {
    assertThrows(
        () => normalizeDeckUrl("https://example.com/mtg-decks/example/"),
        Error,
        "Only https://tappedout.net",
    );
});

Deno.test("extractDeckUrls finds and deduplicates folder deck links", () => {
    const html = `
    <a href="/mtg-decks/alpha/">Alpha</a>
    <a href="https://tappedout.net/mtg-decks/beta/?foo=bar">Beta</a>
    <a href="/mtg-decks/alpha/?fmt=txt">Alpha again</a>
  `;
    assertEquals(extractDeckUrls(html), [
        "https://tappedout.net/mtg-decks/alpha/",
        "https://tappedout.net/mtg-decks/beta/",
    ]);
});

Deno.test("extractFolderId reads the ID used by TappedOut's folder API", () => {
    assertEquals(extractFolderId("window.django = { folderId: 237742, pageURL: '/' };"), 237742);
});

Deno.test("boardUrl points at TappedOut's deck board API", () => {
    assertEquals(
        boardUrl("https://tappedout.net/mtg-decks/example/?fmt=csv"),
        "https://tappedout.net/api/collection:deck/example/board/",
    );
});

Deno.test("cardFromBoardEntry maps a real board API entry", () => {
    const card = cardFromBoardEntry({
        name: "Hapatra, Vizier of Poisons",
        slug: "hapatra-vizier-of-poisons",
        tla: "AKH",
        fixed_tla: true,
        b: "main",
        qty: 1,
        cmdr: true,
        language: "EN",
        alteration: "f",
        signed: false,
        tcg_avg_price: 0.5,
        printings: [{ tla: "AKH" }],
    }, 0);
    assertEquals(card.printing, "AKH");
    assertEquals(card.foil, true);
    assertEquals(card.commander, true);
    assertEquals(card.language, "EN");
    assertEquals(card.proxy, null);
    assertEquals(card.alter, null);
    assertEquals(card.raw.slug, "hapatra-vizier-of-poisons");
    assertEquals("tcg_avg_price" in card.raw, false);
    assertEquals("printings" in card.raw, false);
});

Deno.test("cardFromBoardEntry rejects entries without a usable quantity", () => {
    assertThrows(
        () => cardFromBoardEntry({ name: "Island", b: "main", qty: 0 }, 4),
        Error,
        "Board entry 5 (Island) has an invalid quantity",
    );
});

Deno.test("cardFromBoardEntry leaves TappedOut's default printing out", () => {
    const card = cardFromBoardEntry({ name: "Island", b: "main", qty: 5, tla: "UNF" }, 0);
    assertEquals(card.printing, null);
});
