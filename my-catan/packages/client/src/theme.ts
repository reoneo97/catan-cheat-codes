/** Display constants shared by all components. */

import type { PlayerColor, ResourceType } from "@hexlands/shared";

export const PLAYER_COLOR: Record<PlayerColor, string> = {
  red: "#e74c3c",
  blue: "#2980b9",
  green: "#27ae60",
  orange: "#e67e22",
  purple: "#9b59b6",
  pink: "#f78fb3",
};

export const RESOURCE_EMOJI: Record<ResourceType, string> = {
  wood: "🌲", brick: "🧱", wheat: "🌾", ore: "⛰️", sheep: "🐑",
};
