import { describe, it, expect } from "vitest";
import {
  CUBE_DIRECTIONS,
  LAYOUTS,
  PLAYER_COLORS,
  cubeAdd,
  cubeKey,
  generateBoard,
  hexVertexIds,
} from "../index.js";

// Every registered layout is checked, so a new layout is covered automatically.
describe.each(Object.values(LAYOUTS))("layout: $label", (layout) => {
  const land = new Set(layout.landHexes.map(cubeKey));

  it("has valid, unique hexes and matching distributions", () => {
    expect(land.size).toBe(layout.landHexes.length);
    for (const { q, r, s } of layout.landHexes) expect(q + r + s).toBe(0);
    expect(layout.terrainDistribution).toHaveLength(layout.landHexes.length);
    const deserts = layout.terrainDistribution.filter((t) => t === "desert").length;
    expect(layout.numberDistribution).toHaveLength(layout.landHexes.length - deserts);
    expect(layout.players.max).toBeLessThanOrEqual(PLAYER_COLORS.length);
  });

  it("puts every port on the coast, with no shared vertices", () => {
    const seen = new Set<string>();
    for (const port of layout.ports) {
      const [a, b] = port.vertexIndices;
      expect(land.has(cubeKey(port.hex))).toBe(true);
      expect(b).toBe((a + 1) % 6);
      const across = cubeKey(cubeAdd(port.hex, CUBE_DIRECTIONS[a]));
      expect(land.has(across), `port on ${cubeKey(port.hex)} faces land`).toBe(false);
      const ids = hexVertexIds(port.hex);
      for (const v of [ids[a], ids[b]]) {
        expect(seen.has(v)).toBe(false);
        seen.add(v);
      }
    }
  });

  it("always generates a full, fair board with one robber", () => {
    for (let i = 0; i < 300; i++) {
      const { tiles } = generateBoard(layout);
      expect(tiles).toHaveLength(layout.landHexes.length);
      expect(tiles.filter((t) => t.hasRobber).map((t) => t.terrain)).toEqual(["desert"]);
      expect(tiles.flatMap((t) => t.number ?? []).sort()).toEqual([...layout.numberDistribution].sort());

      const numbers = new Map(tiles.map((t) => [cubeKey(t.coord), t.number]));
      for (const group of [[6, 8], [2, 12]]) {
        for (const t of tiles.filter((t) => group.includes(t.number!))) {
          for (const d of CUBE_DIRECTIONS) {
            expect(group).not.toContain(numbers.get(cubeKey(cubeAdd(t.coord, d))));
          }
        }
      }
    }
  });
});
