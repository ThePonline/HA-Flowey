/** Which room (area) a flow belongs to: derived from its devices, or chosen by dragging. */
import type { Hass } from "../api/ha";
import type { FlowNode, FlowRecord } from "../compiler/types";

/** The part of `hass` needed to look up rooms; also makes this easy to test. */
export type RoomRegistry = Pick<Hass, "devices" | "entities" | "areas">;

/** Group key for flows without a room. */
export const NO_AREA = "";

const asList = (value: unknown): string[] =>
  (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]).filter(
    (item): item is string => typeof item === "string" && item !== "",
  );

/** Area of a device, or of an entity (its own area first, then that of its device). */
function entityArea(reg: RoomRegistry, entityId: string): string | null {
  const entry = reg.entities?.[entityId];
  if (!entry) return null;
  if (entry.area_id) return entry.area_id;
  return (entry.device_id && reg.devices?.[entry.device_id]?.area_id) || null;
}

const deviceArea = (reg: RoomRegistry, deviceId: string): string | null => reg.devices?.[deviceId]?.area_id ?? null;

/** Areas a single card points at (a card can point at several devices or entities). */
function nodeAreas(reg: RoomRegistry, node: FlowNode): string[] {
  const data = node.data as unknown as Record<string, unknown>;
  const found: (string | null)[] = [];
  if (typeof data.device_id === "string") found.push(deviceArea(reg, data.device_id));
  const card = data.card as { device_id?: string; entity_id?: string } | undefined;
  if (card?.device_id) found.push(deviceArea(reg, card.device_id));
  if (card?.entity_id) found.push(entityArea(reg, card.entity_id));
  for (const id of [...asList(data.entities), ...asList(data.entity_id)]) found.push(entityArea(reg, id));
  const target = data.target as { entity_id?: unknown; device_id?: unknown; area_id?: unknown } | undefined;
  if (target && typeof target === "object") {
    for (const id of asList(target.entity_id)) found.push(entityArea(reg, id));
    for (const id of asList(target.device_id)) found.push(deviceArea(reg, id));
    found.push(...asList(target.area_id));
  }
  return found.filter((area): area is string => !!area && !!reg.areas?.[area]);
}

/**
 * The room a flow takes automatically: the area most of its cards point at. With a tie the
 * trigger wins, then conditions, then actions. Returns NO_AREA when no card has a room.
 */
export function deriveArea(reg: RoomRegistry, flow: FlowRecord): string {
  const rank = { trigger: 0, condition: 1, action: 2 } as const;
  const nodes = [...flow.graph.nodes].sort((a, b) => rank[a.type] - rank[b.type]);
  const counts = new Map<string, number>();
  for (const node of nodes) {
    for (const area of nodeAreas(reg, node)) counts.set(area, (counts.get(area) ?? 0) + 1);
  }
  let best = NO_AREA;
  let bestCount = 0;
  for (const [area, count] of counts) {
    if (count > bestCount) {
      best = area;
      bestCount = count;
    }
  }
  return best;
}

/** The room a flow is shown under: the dragged choice if it still exists, otherwise the derived one. */
export function flowArea(reg: RoomRegistry, flow: FlowRecord, chosen: Record<string, string> | undefined): string {
  const pick = chosen?.[flow.id];
  if (pick !== undefined && (pick === NO_AREA || reg.areas?.[pick])) return pick;
  return deriveArea(reg, flow);
}

export interface RoomGroup {
  /** Area id, or NO_AREA. */
  area: string;
  name: string;
  flows: FlowRecord[];
}

/**
 * Flows grouped by room, rooms alphabetically and "no room" last. `extraAreas` adds empty rooms
 * (e.g. while dragging, so a flow can be dropped in a room without flows yet).
 */
export function groupByRoom(
  reg: RoomRegistry,
  flows: FlowRecord[],
  chosen: Record<string, string> | undefined,
  noAreaName: string,
  extraAreas: boolean,
): RoomGroup[] {
  const groups = new Map<string, FlowRecord[]>();
  for (const flow of flows) {
    const area = flowArea(reg, flow, chosen);
    groups.set(area, [...(groups.get(area) ?? []), flow]);
  }
  if (extraAreas) {
    for (const id of Object.keys(reg.areas ?? {})) if (!groups.has(id)) groups.set(id, []);
    if (!groups.has(NO_AREA)) groups.set(NO_AREA, []);
  }
  return [...groups.entries()]
    .map(([area, list]) => ({
      area,
      name: area === NO_AREA ? noAreaName : (reg.areas?.[area]?.name ?? area),
      flows: list,
    }))
    .sort((a, b) =>
      a.area === NO_AREA ? 1 : b.area === NO_AREA ? -1 : a.name.localeCompare(b.name),
    );
}

/**
 * The settings entry after dropping a flow on a room: a choice equal to the automatic room is
 * not stored, so the flow keeps following its devices.
 */
export function withChosenArea(
  reg: RoomRegistry,
  flow: FlowRecord,
  chosen: Record<string, string> | undefined,
  area: string,
): Record<string, string> {
  const next = { ...(chosen ?? {}) };
  if (area === deriveArea(reg, flow)) delete next[flow.id];
  else next[flow.id] = area;
  return next;
}
