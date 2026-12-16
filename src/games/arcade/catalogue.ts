/**
 * The 50 arcade games. All original names and art; the mechanics are common casino genres
 * (prize wheels, three-reel slots, pick-a-tile boards and target-multiplier chases).
 * Chips are play money. Each table is scaled to its RTP target and rounded down (see engine.ts).
 */
import type { GameDef, OrbitDef, ReelSymbol, ReelsDef, TilesDef, Theme, WheelDef } from "./engine.js";

const n = (s: string) => s.trim().split(/\s+/).map(Number);
const theme = (hue: number, hue2: number, glyph: string): Theme => ({ hue, hue2, glyph });

const wheel = (id: string, name: string, blurb: string, t: Theme, rtpBps: number, shape: string): WheelDef =>
  ({ id, name, blurb, theme: t, rtpBps, mechanic: "wheel", shape: n(shape) });
const tiles = (id: string, name: string, blurb: string, t: Theme, rtpBps: number, cols: number, shape: string): TilesDef =>
  ({ id, name, blurb, theme: t, rtpBps, mechanic: "tiles", cols, shape: n(shape) });
const orbit = (id: string, name: string, blurb: string, t: Theme, rtpBps: number): OrbitDef =>
  ({ id, name, blurb, theme: t, rtpBps, mechanic: "orbit" });
/** symbols: "glyph:weight:value" */
const reels = (id: string, name: string, blurb: string, t: Theme, rtpBps: number, pairValue: number, syms: string): ReelsDef => ({
  id, name, blurb, theme: t, rtpBps, mechanic: "reels", pairValue,
  symbols: syms.trim().split(/\s+/).map((x): ReelSymbol => { const [glyph, w, v] = x.split(":"); return { glyph: glyph!, weight: Number(w), value: Number(v) }; }),
});

export const CATALOGUE: readonly GameDef[] = [
  // ---- Prize wheels (12) -------------------------------------------------
  wheel("prism-spin", "Prism Spin", "Twelve glowing wedges. Land on a colour and collect.", theme(300, 190, "◆"), 9700, "0 1 0 2 0 1 0 3 0 1 0 8"),
  wheel("solar-flare", "Solar Flare", "A blazing dial with one huge corona prize.", theme(30, 55, "☀"), 9600, "0 0 1 0 0 2 0 0 1 0 0 0 1 0 0 12"),
  wheel("aurora-wheel", "Aurora Wheel", "Northern lights over sixteen wedges.", theme(160, 270, "✧"), 9700, "0 1 0 1 0 2 0 1 0 1 0 3 0 1 0 6"),
  wheel("candy-carousel", "Candy Carousel", "Sweet, frequent wins and a sugar-rush top prize.", theme(330, 50, "✿"), 9700, "1 0 1 0 2 0 1 0 1 0 4 0"),
  wheel("cyber-spinner", "Cyber Spinner", "Twenty segments of laser-bright odds.", theme(185, 310, "⌬"), 9800, "0 0 1 0 0 1 0 2 0 0 1 0 0 1 0 3 0 0 1 10"),
  wheel("ember-dial", "Ember Dial", "Hot and cold: lots of blanks, big coals.", theme(10, 40, "✹"), 9600, "0 0 0 1 0 0 0 2 0 0 0 1 0 0 0 5 0 0 0 1 0 0 0 20"),
  wheel("lime-lightning", "Lime Lightning", "Fast acid-green wheel with even prizes.", theme(95, 170, "ϟ"), 9700, "1 0 1 0 1 0 2 0 1 0 1 0 3 0"),
  wheel("magenta-merry-go-round", "Magenta Merry-Go-Round", "Round and round, pink and gold.", theme(320, 45, "❖"), 9700, "0 1 0 1 2 0 1 0 1 0 5 0 1 0"),
  wheel("galaxy-gyro", "Galaxy Gyro", "Eight wedges, no filler, steady cosmic returns.", theme(260, 200, "✦"), 9800, "0 1 0 2 0 1 0 5"),
  wheel("pop-the-dial", "Pop the Dial", "Bubble-gum colours and three-way pops.", theme(345, 190, "●"), 9600, "0 1 0 0 2 0 1 0 0 3 0 1"),
  wheel("tropic-twirl", "Tropic Twirl", "Sunset teal and orange, a gentle twirl.", theme(175, 25, "❂"), 9700, "1 0 1 0 1 0 2 0 1 0 1 0 1 0 5 0"),
  wheel("thunder-ring", "Thunder Ring", "A stormy ring: rare, loud, electric.", theme(230, 60, "ϟ"), 9500, "0 0 0 0 1 0 0 0 0 2 0 0 0 0 1 0 0 0 0 15"),

  // ---- Three-reel slots (14) ---------------------------------------------
  reels("neon-fruits", "Neon Fruits", "Glowing fruit on three reels. Pairs pay too.", theme(140, 320, "🍒"), 9700, 1, "🍒:6:2 🍋:5:4 🍇:4:8 🔔:3:15 7:2:40 ◆:1:120"),
  reels("lucky-sevens-glow", "Lucky Sevens Glow", "Chase the triple seven.", theme(0, 50, "7"), 9600, 1, "♣:6:3 ♦:5:5 ♥:4:10 ★:3:25 7:1:150"),
  reels("cosmic-cherries", "Cosmic Cherries", "Cherries from beyond the nebula.", theme(285, 345, "🍒"), 9700, 1, "☄:6:2 ✦:5:4 🍒:4:9 ☾:3:20 ✹:1:100"),
  reels("diamond-disco", "Diamond Disco", "Mirror-ball gems and a diamond jackpot.", theme(190, 300, "◇"), 9700, 1, "○:6:2 □:5:4 △:4:8 ◇:2:30 ◆:1:100"),
  reels("pixel-pirates", "Pixel Pirates", "Eight-bit treasure on the high seas.", theme(215, 45, "☠"), 9600, 1, "⚓:6:3 ☠:5:5 ⚔:4:10 ♛:2:35 ✪:1:130"),
  reels("laser-lemons", "Laser Lemons", "Zesty yellow, very sharp.", theme(65, 195, "🍋"), 9700, 1, "🍋:7:2 🍊:5:4 🍏:4:8 🍓:2:20 ✶:1:90"),
  reels("jelly-jackpot", "Jelly Jackpot", "Wobbly, bouncy and bright.", theme(335, 165, "◉"), 9800, 1, "◌:6:2 ◍:5:3 ◎:4:7 ◉:3:15 ●:1:80"),
  reels("turbo-tropics", "Turbo Tropics", "Palm trees at full throttle.", theme(150, 20, "🌴"), 9700, 1, "🍍:6:2 🥥:5:4 🌴:4:9 🌺:3:18 ☀:1:110"),
  reels("sugar-burst", "Sugar Burst", "Sprinkles, candy and a sweet top line.", theme(315, 85, "✿"), 9700, 1, "✿:6:2 ❀:5:4 ❁:4:8 ✾:2:25 ✺:1:100"),
  reels("hyper-hearts", "Hyper Hearts", "Pulsing hearts on every reel.", theme(350, 280, "♥"), 9600, 1, "♡:6:3 ♥:5:5 ❤:4:9 ❣:2:30 💖:1:120"),
  reels("rocket-reels", "Rocket Reels", "Blast off for a triple rocket.", theme(205, 15, "🚀"), 9700, 1, "☁:6:2 ☄:5:4 🛰:4:8 🌙:3:16 🚀:1:100"),
  reels("glow-gators", "Glow Gators", "A swamp that glows in the dark.", theme(120, 300, "🐊"), 9700, 1, "🐸:6:2 🦎:5:4 🐢:4:8 🐊:2:28 💎:1:100"),
  reels("arcade-angels", "Arcade Angels", "Joystick, coin, halo, jackpot.", theme(255, 140, "🕹"), 9700, 1, "🪙:6:3 🎮:5:4 👾:4:9 😇:2:30 ✨:1:110"),
  reels("volt-vault", "Volt Vault", "Crack the electric safe.", theme(55, 215, "🔋"), 9600, 1, "🔌:6:3 💡:5:4 🔋:4:9 ⚡:2:30 🔐:1:140"),

  // ---- Pick-a-tile boards (14) -------------------------------------------
  tiles("gem-rush", "Gem Rush", "Pick one of nine gems. One is the big one.", theme(165, 280, "💎"), 9700, 3, "0 0 0 0 1 1 2 3 10"),
  tiles("lava-lanterns", "Lava Lanterns", "Choose a lantern, hope it glows.", theme(15, 50, "🏮"), 9600, 4, "0 0 0 0 0 0 1 1 2 3 5 20"),
  tiles("treasure-tiles", "Treasure Tiles", "Flip a tile, reveal the loot.", theme(45, 190, "✪"), 9700, 4, "0 0 0 1 1 1 2 2 3 4 6 12"),
  tiles("starfall", "Starfall", "Catch a falling star. Sixteen to choose from.", theme(240, 320, "★"), 9700, 4, "0 0 0 0 0 0 0 0 1 1 1 2 2 3 5 25"),
  tiles("cherry-bombs", "Cherry Bombs", "Some tiles pay. A few explode.", theme(345, 135, "🍒"), 9600, 3, "0 0 0 0 1 1 2 3 8"),
  tiles("mystery-boxes", "Mystery Boxes", "Six boxes, one pick, quick answers.", theme(285, 55, "▣"), 9800, 3, "0 0 0 1 2 9"),
  tiles("orb-garden", "Orb Garden", "Pluck an orb from the garden.", theme(150, 330, "◉"), 9700, 4, "0 0 0 0 0 1 1 1 2 2 4 8"),
  tiles("rainbow-reveal", "Rainbow Reveal", "Twenty tiles in every colour.", theme(200, 20, "❋"), 9700, 5, "0 0 0 0 0 0 0 0 0 1 1 1 1 2 2 3 4 6 10 30"),
  tiles("candy-crates", "Candy Crates", "Crack a crate of sweets.", theme(325, 100, "▤"), 9700, 3, "0 0 0 1 1 2 2 4 9"),
  tiles("ice-and-fire", "Ice and Fire", "Cold tiles, hot tiles, one blazing prize.", theme(195, 8, "❄"), 9600, 4, "0 0 0 0 0 0 0 1 1 1 2 3 4 5 8 15"),
  tiles("jackpot-jars", "Jackpot Jars", "Pick a jar; fireflies mark the winner.", theme(75, 280, "⚱"), 9700, 3, "0 0 0 0 1 2 2 4 9"),
  tiles("pulse-panels", "Pulse Panels", "Panels pulse; you choose one.", theme(180, 300, "▦"), 9700, 4, "0 0 0 0 1 1 1 2 2 3 4 10"),
  tiles("comet-cards", "Comet Cards", "Five glowing cards, one pick.", theme(260, 40, "☄"), 9800, 5, "0 0 0 2 9"),
  tiles("tiki-torches", "Tiki Torches", "Twelve torches. Light the right one.", theme(25, 160, "🔥"), 9600, 4, "0 0 0 0 0 1 1 1 2 3 5 14"),

  // ---- Target-multiplier chases (10) -------------------------------------
  orbit("comet-chase", "Comet Chase", "Set a target. Beat it and the comet pays.", theme(190, 320, "☄"), 9700),
  orbit("pulsar-pulse", "Pulsar Pulse", "Pick your multiplier, ride the pulse.", theme(280, 170, "◎"), 9700),
  orbit("nova-burst", "Nova Burst", "Higher target, rarer burst, bigger glow.", theme(40, 340, "✺"), 9700),
  orbit("quasar-run", "Quasar Run", "A long run for a long shot.", theme(225, 55, "✧"), 9700),
  orbit("meteor-rain", "Meteor Rain", "Dodge low, chase high.", theme(15, 200, "☄"), 9600),
  orbit("photon-dash", "Photon Dash", "Lightspeed targets with clear odds.", theme(170, 60, "➤"), 9700),
  orbit("ion-storm", "Ion Storm", "Charged particles, charged payouts.", theme(250, 130, "ϟ"), 9700),
  orbit("vortex-drift", "Vortex Drift", "Spin out to your chosen multiplier.", theme(300, 150, "✪"), 9800),
  orbit("laser-lock", "Laser Lock", "Lock a target and fire.", theme(0, 190, "⌖"), 9700),
  orbit("hyperjump", "Hyperjump", "Jump to the multiplier you pick, or miss.", theme(85, 300, "➶"), 9700),
];

const byId = new Map(CATALOGUE.map((g) => [g.id, g]));
export const getGame = (id: unknown): GameDef | undefined => (typeof id === "string" ? byId.get(id) : undefined);
