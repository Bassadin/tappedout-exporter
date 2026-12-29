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

// Shortened from real board API responses.
const snippet = (after: string, price = "0.51") =>
    `\n<span class="card"><a class="card-link" data-name="Access Tunnel" ` +
    `data-tcg-price="${price}" data-tla="TDC"\n    >Access Tunnel</a>${after}</span>\n`;
const foilIcon = '<img alt="foil" class="card-icon" src="//s.tappedout.net/foil-icon.jpg" />';
const gameChanger = '<span class="gamechanger-badge badge alert-info">GC</span>';

Deno.test("cardFromBoardEntry reads the proxy mark from the card's HTML snippet", () => {
    const proxy = (value: unknown) =>
        cardFromBoardEntry({ name: "Access Tunnel", b: "main", qty: 1, snippet: value }, 0).proxy;
    assertEquals(proxy(snippet("<strong>&nbsp;P</strong>")), true);
    assertEquals(proxy(snippet(`${foilIcon}<strong>&nbsp;P</strong>${gameChanger}`)), true);
    // Double-faced cards have a second link, to the back face, after the mark.
    const flip = '</span><span class="card">&nbsp;<a href="/mtg-card/x/"><sup>Flip</sup></a>';
    assertEquals(proxy(snippet(`<strong>&nbsp;P</strong>${flip}`)), true);
    assertEquals(proxy(snippet(flip)), false);
    assertEquals(proxy(snippet("")), false);
    assertEquals(proxy(snippet(foilIcon + gameChanger)), false);
    assertEquals(proxy(snippet("<strong>&nbsp;*f-pre*</strong>")), false);
    // Unknown, not "no proxy", when TappedOut sends no usable snippet.
    assertEquals(proxy(undefined), null);
    assertEquals(proxy("<b>Access Tunnel</b>"), null);
});

Deno.test("cardFromBoardEntry ignores price and default printing changes", () => {
    const card = (price: string, set: string, fixed: boolean) =>
        cardFromBoardEntry({
            name: "Access Tunnel",
            slug: "access-tunnel",
            b: "main",
            qty: 1,
            tla: fixed ? "TDC" : set,
            fixed_tla: fixed,
            image: fixed ? "TDC.png" : `${set}.png`,
            rarity: fixed || set === "TDC" ? "uncommon" : "rare",
            cannonical_set: set,
            tcg_avg_price: Number(price),
            snippet: snippet("", price),
        }, 0);
    assertEquals(card("0.51", "TDC", false), card("0.62", "MSC", false));
    assertEquals(card("0.51", "TDC", true), card("0.62", "MSC", true));
    assertEquals(JSON.stringify(card("0.51", "TDC", true)).includes("0.51"), false);
    // A printing the owner picked is kept.
    assertEquals(card("0.51", "TDC", true).raw.tla, "TDC");
    assertEquals(card("0.51", "TDC", true).raw.image, "TDC.png");
});
