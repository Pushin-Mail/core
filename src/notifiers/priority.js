const CORE_PRIORITY_LEVELS = ["none", "normal", "important", "critical"];

const CHANNEL_PRIORITY_MAPS = {
  ntfy: ["min", "low", "default", "urgent"],
  pushover: [-2, -1, 0, 1],
  gotify: [0, 2, 5, 8],
  bark: ["passive", "passive", "active", "timeSensitive"],
  pushbullet: ["min", "low", "normal", "high"],
  webhook: [0, 1, 2, 3]
};

export function clampCorePriority(value) {
  const num = Number(value);
  return Number.isFinite(num) ? Math.max(0, Math.min(3, Math.round(num))) : 1;
}

export function corePriorityToLevel(value) {
  return CORE_PRIORITY_LEVELS[clampCorePriority(value)] || "normal";
}

export function mapCorePriorityForChannel(channel, value) {
  const index = clampCorePriority(value);
  if (typeof channel === "string" && Object.prototype.hasOwnProperty.call(CHANNEL_PRIORITY_MAPS, channel)) {
    return CHANNEL_PRIORITY_MAPS[channel][index];
  }
  return index;
}

export function hasExplicitPriority(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim() !== "";
  return true;
}

export function isCorePriorityPayload(payload) {
  return Boolean(payload && payload.priorityScale === "core");
}
