import { describe, expect, it } from "vitest";
import { compileFlow, MANAGED_MARKER } from "../src/compiler/compile";
import { decompileAutomation, parseDuration } from "../src/compiler/decompile";
import type { FlowRecord } from "../src/compiler/types";

/** Decompiles an automation and compiles the resulting flow again, like a conversion does. */
function roundTrip(config: Record<string, any>) {
  const result = decompileAutomation(config);
  const flow: FlowRecord = {
    id: "x", name: config.alias ?? "Test", enabled: true, mode: result.mode, config_hash: null, graph: result.graph,
    automation_id: config.id, description: result.description, ha_extra: result.extra,
  };
  return { result, compiled: compileFlow(flow) };
}

describe("decompileAutomation", () => {
  it("turns a UI-made motion light into cards that compile to the same steps", () => {
    const { result, compiled } = roundTrip({
      id: "1700000000000",
      alias: "Bijkeuken licht",
      description: "Lamp aan bij beweging",
      mode: "restart",
      triggers: [{ trigger: "state", entity_id: "binary_sensor.bijkeuken", to: "on" }],
      conditions: [{ condition: "sun", after: "sunset" }],
      actions: [
        { action: "light.turn_on", metadata: {}, data: { brightness_pct: 80 }, target: { entity_id: "light.bijkeuken" } },
        { delay: { hours: 0, minutes: 2, seconds: 0, milliseconds: 0 } },
        { delay: "00:01:30" },
        { action: "light.turn_off", metadata: {}, data: {}, target: { entity_id: "light.bijkeuken" } },
      ],
    });

    expect(result.graph.nodes.map(node => `${node.type}:${node.data.kind}`)).toEqual([
      "trigger:state", "condition:sun", "action:light", "action:yaml", "action:delay", "action:light",
    ]);
    expect(result.yamlCards).toBe(1);
    expect(compiled.errors).toEqual([]);
    expect(compiled.config).toEqual({
      id: "1700000000000",
      alias: "Bijkeuken licht",
      description: `${MANAGED_MARKER}\n\nLamp aan bij beweging`,
      mode: "restart",
      triggers: [{ trigger: "state", entity_id: "binary_sensor.bijkeuken", to: "on", id: "n1" }],
      conditions: [],
      actions: [
        { condition: "sun", after: "sunset" },
        { action: "light.turn_on", target: { entity_id: ["light.bijkeuken"] }, data: { brightness_pct: 80 } },
        // milliseconds has no card field, so this delay stays YAML.
        { delay: { hours: 0, minutes: 2, seconds: 0, milliseconds: 0 } },
        { delay: { minutes: 1, seconds: 30 } },
        { action: "light.turn_off", target: { entity_id: ["light.bijkeuken"] } },
      ],
    });
  });

  it("keeps trigger ids and places the steps after a choose in every branch", () => {
    const { result, compiled } = roundTrip({
      id: "deur",
      alias: "Deur",
      trigger: [
        { platform: "state", entity_id: "binary_sensor.deur", to: "on", id: "open" },
        { platform: "state", entity_id: "binary_sensor.deur", to: "off", id: "dicht" },
      ],
      action: [
        {
          choose: [{ conditions: [{ condition: "trigger", id: "open" }], sequence: [{ service: "light.turn_on", entity_id: "light.hal" }] }],
          default: [{ service: "light.turn_off", entity_id: "light.hal" }],
        },
        { service: "notify.mobile_app_telefoon", data: { message: "Deur" } },
      ],
    });

    const notify = { action: "notify.mobile_app_telefoon", data: { message: "Deur" } };
    expect(result.mode).toBe("single");
    expect(compiled.errors).toEqual([]);
    expect(compiled.config.triggers).toEqual([
      { trigger: "state", entity_id: "binary_sensor.deur", to: "on", id: "open" },
      { trigger: "state", entity_id: "binary_sensor.deur", to: "off", id: "dicht" },
    ]);
    expect(compiled.config.actions).toEqual([{
      if: [{ condition: "trigger", id: "open" }],
      then: [{ action: "light.turn_on", target: { entity_id: ["light.hal"] } }, notify],
      else: [{ action: "light.turn_off", target: { entity_id: ["light.hal"] } }, notify],
    }]);
  });

  it("converts waits, repeats and extra options, and keeps unknown steps as YAML", () => {
    const { result, compiled } = roundTrip({
      id: "avond",
      alias: "Avond",
      mode: "queued",
      max: 5,
      variables: { kamer: "woonkamer" },
      triggers: [{ trigger: "time", at: "07:30:00" }, { trigger: "event", event_type: "custom_event" }],
      actions: [
        {
          wait_for_trigger: [{ trigger: "state", entity_id: "binary_sensor.beweging", to: "off", for: "00:02:00" }],
          timeout: { minutes: 10 },
        },
        { repeat: { count: 2, sequence: [{ action: "remote.send_command", target: { entity_id: "remote.rm4" }, data: { device: "tv", command: "aan" } }] } },
        { scene: "scene.avond" },
      ],
    });

    const done = [
      { repeat: { count: 2, sequence: [{ action: "remote.send_command", target: { entity_id: "remote.rm4" }, data: { device: "tv", command: "aan" } }] } },
      { scene: "scene.avond" },
    ];
    expect(result.yamlCards).toBe(3); // the event trigger and the scene step (placed after both wait outputs)
    expect(compiled.errors).toEqual([]);
    expect(compiled.config).toMatchObject({ mode: "queued", max: 5, variables: { kamer: "woonkamer" } });
    expect(compiled.config.triggers).toEqual([
      { trigger: "time", at: "07:30:00", id: "n1" },
      { trigger: "event", event_type: "custom_event", id: "n2" },
    ]);
    expect(compiled.config.actions).toEqual([
      {
        wait_for_trigger: [{ trigger: "state", entity_id: "binary_sensor.beweging", to: "off", for: { minutes: 2 } }],
        timeout: { minutes: 10 },
        continue_on_timeout: true,
      },
      // Same steps whether the wait ended by the trigger or by the timeout.
      { if: [{ condition: "template", value_template: "{{ wait.trigger is none }}" }], then: done, else: done },
    ]);
  });

  it("keeps an if as YAML when a condition inside it would also stop the steps after it", () => {
    const step = { if: [{ condition: "state", entity_id: "input_boolean.x", state: "on" }], then: [{ condition: "state", entity_id: "sun.sun", state: "below_horizon" }, { action: "light.turn_on", target: { entity_id: "light.a" } }] };
    const { compiled } = roundTrip({
      id: "a", triggers: [{ trigger: "sun", event: "sunset" }],
      actions: [step, { action: "light.turn_on", target: { entity_id: "light.b" } }],
    });
    expect(compiled.errors).toEqual([]);
    expect(compiled.config.actions).toEqual([step, { action: "light.turn_on", target: { entity_id: ["light.b"] } }]);
  });

  it("splits a state trigger on several entities and keeps repeated trigger ids in YAML", () => {
    const { result, compiled } = roundTrip({
      id: "b",
      triggers: [
        { trigger: "state", entity_id: ["light.a", "light.b"], to: "on" },
        { trigger: "state", entity_id: "switch.c", to: "on", id: "aan" },
        { trigger: "state", entity_id: "switch.d", to: "on", id: "aan" },
      ],
      actions: [{ action: "script.turn_on", target: { entity_id: "script.x" } }],
    });
    expect(result.graph.nodes.filter(node => node.type === "trigger").map(node => node.data.kind)).toEqual(["state", "state", "state", "yaml"]);
    expect(compiled.errors).toEqual([]);
    expect(compiled.config.triggers).toEqual([
      { trigger: "state", entity_id: "light.a", to: "on", id: "n1" },
      { trigger: "state", entity_id: "light.b", to: "on", id: "n2" },
      { trigger: "state", entity_id: "switch.c", to: "on", id: "aan" },
      { trigger: "state", entity_id: "switch.d", to: "on", id: "aan" },
    ]);
    expect(compiled.config.actions).toEqual([{ action: "script.turn_on", target: { entity_id: "script.x" } }]);
  });

  it("turns parallel branches at the end into parallel paths", () => {
    const { compiled } = roundTrip({
      id: "c",
      triggers: [{ trigger: "time_pattern", minutes: "/5" }],
      actions: [{ parallel: [{ action: "light.toggle", target: { entity_id: "light.a" } }, { sequence: [{ delay: 5 }, { action: "light.toggle", target: { entity_id: "light.b" } }] }] }],
    });
    expect(compiled.errors).toEqual([]);
    expect(compiled.config.actions).toEqual([{
      parallel: [
        { sequence: [{ action: "light.toggle", target: { entity_id: ["light.a"] } }] },
        { sequence: [{ delay: { seconds: 5 } }, { action: "light.toggle", target: { entity_id: ["light.b"] } }] },
      ],
    }]);
  });
});

describe("parseDuration", () => {
  it("reads strings, seconds and mappings", () => {
    expect(parseDuration("00:05:00")).toEqual({ minutes: 5 });
    expect(parseDuration("01:30")).toEqual({ hours: 1, minutes: 30 });
    expect(parseDuration(90)).toEqual({ minutes: 1, seconds: 30 });
    expect(parseDuration({ days: 1, minutes: 5 })).toEqual({ hours: 24, minutes: 5 });
    expect(parseDuration("{{ states('input_number.x') }}")).toBeUndefined();
    expect(parseDuration(0.5)).toBeUndefined();
  });
});
