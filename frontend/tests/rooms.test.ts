import { describe, expect, it } from "vitest";
import type { FlowNode, FlowRecord } from "../src/compiler/types";
import { deriveArea, flowArea, groupByRoom, NO_AREA, withChosenArea, type RoomRegistry } from "../src/overview/rooms";

const reg: RoomRegistry = {
  areas: {
    bijkeuken: { area_id: "bijkeuken", name: "Bijkeuken" },
    achtertuin: { area_id: "achtertuin", name: "Achtertuin" },
    hal: { area_id: "hal", name: "Hal" },
  },
  devices: {
    sensor: { id: "sensor", name: "Sensor", name_by_user: null, area_id: "bijkeuken" },
    links: { id: "links", name: "Links", name_by_user: null, area_id: "bijkeuken" },
    buiten: { id: "buiten", name: "Buiten", name_by_user: null, area_id: "achtertuin" },
    zwevend: { id: "zwevend", name: "Zwevend", name_by_user: null, area_id: null },
  },
  entities: {
    "light.links": { entity_id: "light.links", device_id: "links" },
    "light.hal_los": { entity_id: "light.hal_los", area_id: "hal" },
    "light.zonder": { entity_id: "light.zonder" },
  },
};

const node = (id: string, type: FlowNode["type"], data: Record<string, unknown>): FlowNode =>
  ({ id, type, position: { x: 0, y: 0 }, data }) as FlowNode;

const flow = (id: string, nodes: FlowNode[]): FlowRecord => ({
  id,
  name: id,
  enabled: true,
  mode: "restart",
  graph: { nodes, edges: [] },
  config_hash: null,
});

describe("deriveArea", () => {
  it("takes the room of the device on a device card", () => {
    const f = flow("a", [node("t", "trigger", { kind: "device", device_id: "sensor" })]);
    expect(deriveArea(reg, f)).toBe("bijkeuken");
  });

  it("uses the room most cards point at", () => {
    const f = flow("a", [
      node("t", "trigger", { kind: "device", device_id: "buiten" }),
      node("a1", "action", { kind: "device", device_id: "links" }),
      node("a2", "action", { kind: "light", entities: ["light.links"] }),
    ]);
    expect(deriveArea(reg, f)).toBe("bijkeuken");
  });

  it("lets the trigger win a tie", () => {
    const f = flow("a", [
      node("a1", "action", { kind: "device", device_id: "links" }),
      node("t", "trigger", { kind: "device", device_id: "buiten" }),
    ]);
    expect(deriveArea(reg, f)).toBe("achtertuin");
  });

  it("reads an entity's own area before its device's, and service targets", () => {
    expect(deriveArea(reg, flow("a", [node("a", "action", { kind: "light", entities: ["light.hal_los"] })]))).toBe("hal");
    expect(
      deriveArea(reg, flow("b", [node("a", "action", { kind: "service", target: { entity_id: "light.links" } })])),
    ).toBe("bijkeuken");
    expect(
      deriveArea(reg, flow("c", [node("a", "action", { kind: "service", target: { area_id: "hal" } })])),
    ).toBe("hal");
  });

  it("is NO_AREA when nothing has a room", () => {
    const f = flow("a", [
      node("t", "trigger", { kind: "time", at: "07:00" }),
      node("a", "action", { kind: "device", device_id: "zwevend" }),
      node("b", "action", { kind: "light", entities: ["light.zonder", "light.onbekend"] }),
    ]);
    expect(deriveArea(reg, f)).toBe(NO_AREA);
  });
});

describe("flowArea and withChosenArea", () => {
  const f = flow("a", [node("t", "trigger", { kind: "device", device_id: "sensor" })]);

  it("prefers the chosen room, also 'no room'", () => {
    expect(flowArea(reg, f, { a: "hal" })).toBe("hal");
    expect(flowArea(reg, f, { a: NO_AREA })).toBe(NO_AREA);
  });

  it("falls back to the derived room when the chosen room was deleted", () => {
    expect(flowArea(reg, f, { a: "verwijderd" })).toBe("bijkeuken");
  });

  it("does not store a choice equal to the derived room", () => {
    expect(withChosenArea(reg, f, { a: "hal", b: "hal" }, "bijkeuken")).toEqual({ b: "hal" });
    expect(withChosenArea(reg, f, undefined, "hal")).toEqual({ a: "hal" });
    expect(withChosenArea(reg, f, undefined, NO_AREA)).toEqual({ a: NO_AREA });
  });
});

describe("groupByRoom", () => {
  const flows = [
    flow("z", [node("t", "trigger", { kind: "device", device_id: "sensor" })]),
    flow("b", [node("t", "trigger", { kind: "device", device_id: "buiten" })]),
    flow("n", [node("t", "trigger", { kind: "time", at: "07:00" })]),
  ];

  it("sorts rooms by name with 'no room' last", () => {
    const groups = groupByRoom(reg, flows, undefined, "Overig", false);
    expect(groups.map(g => g.name)).toEqual(["Achtertuin", "Bijkeuken", "Overig"]);
    expect(groups[2].flows.map(f => f.id)).toEqual(["n"]);
  });

  it("adds empty rooms while dragging", () => {
    const groups = groupByRoom(reg, flows, undefined, "Overig", true);
    expect(groups.map(g => g.name)).toEqual(["Achtertuin", "Bijkeuken", "Hal", "Overig"]);
    expect(groups.find(g => g.area === "hal")?.flows).toEqual([]);
  });

  it("follows a dragged flow to its new room", () => {
    const groups = groupByRoom(reg, flows, { z: "hal" }, "Overig", false);
    expect(groups.find(g => g.area === "hal")?.flows.map(f => f.id)).toEqual(["z"]);
    expect(groups.find(g => g.area === "bijkeuken")).toBeUndefined();
  });
});
