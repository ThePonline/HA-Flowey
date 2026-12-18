/**
 * Turns an existing Home Assistant automation into a Flowey graph (the reverse of compile.ts).
 *
 * - Steps without a matching card become YAML cards, so nothing is lost.
 * - Flowey has no "join" after a branch: steps that follow an if/else (or a wait with a
 *   timeout) are placed in every branch. That runs exactly the same steps in the same order.
 * - Trigger ids are kept as card ids, so `condition: trigger` steps keep working.
 */
import { WEEKDAYS, type ActionData, type ConditionData, type Duration, type FlowEdge, type FlowGraph, type FlowMode, type FlowNode, type TriggerData, type Weekday } from "./types";

export interface DecompileResult {
  graph: FlowGraph;
  mode: FlowMode;
  /** Automation options without a card (variables, max, trace, …). */
  extra: Record<string, unknown>;
  description?: string;
  /** Cards on the canvas, and how many of them are YAML cards. */
  cards: number;
  yamlCards: number;
}

type Step = Record<string, any>;
interface Port {
  node: string;
  handle: string;
}

const COLUMN = 320;
const ROW = 150;
const MODES: FlowMode[] = ["single", "restart", "queued", "parallel"];
/** Keys the automation itself has; everything else is kept as an extra option. */
const AUTOMATION_KEYS = new Set(["id", "alias", "description", "mode", "trigger", "triggers", "condition", "conditions", "action", "actions"]);
/** Trigger kinds a "wait until" card can wait for (see WaitForm). */
const WAIT_KINDS = new Set(["device", "state", "time", "sun", "weather", "presence", "webhook"]);
/** Steps that follow an if/else are copied into each branch; beyond this they stay one YAML card. */
const MAX_COPIED_STEPS = 12;

const TIME_RE = /^\d{1,2}:\d{2}(:\d{2})?$/;
const OFFSET_RE = /^[+-]?\d{1,2}:\d{2}(:\d{2})?$/;
const SERVICE_RE = /^[a-z0-9_]+\.[a-z0-9_]+$/;
const WEBHOOK_ID_RE = /^[A-Za-z0-9_-]+$/;
const WEBHOOK_METHODS = ["POST", "PUT", "GET", "HEAD"];

const isObject = (value: unknown): value is Step => !!value && typeof value === "object" && !Array.isArray(value);
const asList = (value: unknown): unknown[] => (value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]);
const isTemplate = (value: unknown) => typeof value === "string" && (value.includes("{{") || value.includes("{%"));
const plainString = (value: unknown): value is string => typeof value === "string" && value !== "" && !isTemplate(value);
/** True when the step only has the given keys (an `alias`, `enabled` or `continue_on_error` keeps it YAML). */
const onlyKeys = (step: Step, allowed: string[]) => Object.keys(step).every(key => allowed.includes(key));
const isEmptyObject = (value: unknown) => isObject(value) && Object.keys(value).length === 0;

/** "HH:MM:SS", seconds or {hours, minutes, seconds} → Duration with whole numbers; undefined if not possible. */
export function parseDuration(value: unknown): Duration | undefined {
  let hours = 0;
  let minutes = 0;
  let seconds = 0;
  if (typeof value === "number") {
    seconds = value;
  } else if (typeof value === "string" && /^\d+(:\d{1,2}){0,2}$/.test(value.trim())) {
    const parts = value.trim().split(":").map(Number);
    if (parts.length === 1) [seconds] = parts;
    else if (parts.length === 2) [hours, minutes] = parts;
    else [hours, minutes, seconds] = parts;
  } else if (isObject(value) && onlyKeys(value, ["days", "hours", "minutes", "seconds"])) {
    if ([value.days, value.hours, value.minutes, value.seconds].some(part => part !== undefined && typeof part !== "number")) return undefined;
    hours = (value.days ?? 0) * 24 + (value.hours ?? 0);
    minutes = value.minutes ?? 0;
    seconds = value.seconds ?? 0;
  } else {
    return undefined;
  }
  if (![hours, minutes, seconds].every(part => Number.isInteger(part) && part >= 0)) return undefined;
  const total = hours * 3600 + minutes * 60 + seconds;
  return {
    hours: Math.floor(total / 3600) || undefined,
    minutes: Math.floor((total % 3600) / 60) || undefined,
    seconds: total % 60 || undefined,
  };
}

const shortTime = (value: string) => (/^\d{1,2}:\d{2}:00$/.test(value) ? value.slice(0, -3) : value).padStart(5, "0");
const numberValue = (value: unknown) =>
  typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)) ? Number(value) : undefined;

/** A condition step: shorthand template strings ("{{ … }}") become template conditions. */
const conditionStep = (condition: unknown): Step =>
  typeof condition === "string" ? { condition: "template", value_template: condition } : (condition as Step);

// ---------------------------------------------------------------------------
// Triggers, conditions and actions → card data
// ---------------------------------------------------------------------------

export function triggerData(trigger: Step): TriggerData {
  const { id: _id, ...step } = trigger;
  const yaml: TriggerData = { kind: "yaml", step };
  const type = step.trigger ?? step.platform;
  const keys = (...extra: string[]) => onlyKeys(step, ["trigger", "platform", ...extra]);

  switch (type) {
    case "state": {
      if (!keys("entity_id", "from", "to", "for") || !plainString(step.entity_id)) return yaml;
      if ((step.from !== undefined && !plainString(step.from)) || (step.to !== undefined && !plainString(step.to))) return yaml;
      const forDuration = step.for === undefined ? undefined : parseDuration(step.for);
      if (step.for !== undefined && !forDuration) return yaml;
      return clean({ kind: "state", entity_id: step.entity_id, from: step.from, to: step.to, for: forDuration }) as TriggerData;
    }
    case "time":
      if (!keys("at") || typeof step.at !== "string" || !TIME_RE.test(step.at)) return yaml;
      return { kind: "time", at: shortTime(step.at) };
    case "time_pattern": {
      if (!keys("hours", "minutes", "seconds")) return yaml;
      const part = (value: unknown) => (value === undefined ? undefined : String(value));
      return clean({ kind: "time_pattern", hours: part(step.hours), minutes: part(step.minutes), seconds: part(step.seconds) }) as TriggerData;
    }
    case "sun":
      if (!keys("event", "offset") || !["sunrise", "sunset"].includes(step.event)) return yaml;
      if (step.offset !== undefined && (typeof step.offset !== "string" || !OFFSET_RE.test(step.offset))) return yaml;
      return clean({ kind: "sun", event: step.event, offset: step.offset }) as TriggerData;
    case "webhook": {
      if (!keys("webhook_id", "allowed_methods", "local_only") || typeof step.webhook_id !== "string" || !WEBHOOK_ID_RE.test(step.webhook_id)) return yaml;
      const methods = step.allowed_methods === undefined ? ["POST", "PUT"] : asList(step.allowed_methods);
      if (!methods.length || !methods.every(method => typeof method === "string" && WEBHOOK_METHODS.includes(method))) return yaml;
      if (step.local_only !== undefined && typeof step.local_only !== "boolean") return yaml;
      return { kind: "webhook", webhook_id: step.webhook_id, methods: methods as any, local_only: step.local_only ?? true };
    }
    case "event":
      if (keys("event_type", "event_data") && step.event_type === "timer.finished" &&
          isObject(step.event_data) && onlyKeys(step.event_data, ["entity_id"]) && plainString(step.event_data.entity_id)) {
        return { kind: "timer_finished", entity_id: step.event_data.entity_id };
      }
      return yaml;
    case "device": {
      if (!plainString(step.device_id) || !plainString(step.domain) || !plainString(step.type)) return yaml;
      const { trigger: _trigger, platform: _platform, ...card } = step;
      return { kind: "device", device_id: step.device_id, card: { platform: "device", ...card } as any };
    }
  }
  return yaml;
}

export function conditionData(condition: unknown): ConditionData {
  const step = conditionStep(condition);
  const yaml: ConditionData = { kind: "yaml", step };
  if (!isObject(step)) return yaml;
  const keys = (...extra: string[]) => onlyKeys(step, ["condition", ...extra]);

  switch (step.condition) {
    case "state":
      if (!keys("entity_id", "state") || !plainString(step.entity_id) || !plainString(step.state)) return yaml;
      return { kind: "state", entity_id: step.entity_id, state: step.state };
    case "numeric_state": {
      const above = numberValue(step.above);
      const below = numberValue(step.below);
      if (!keys("entity_id", "above", "below") || !plainString(step.entity_id)) return yaml;
      if ((step.above !== undefined && above === undefined) || (step.below !== undefined && below === undefined)) return yaml;
      if (above === undefined && below === undefined) return yaml;
      return clean({ kind: "numeric_state", entity_id: step.entity_id, above, below }) as ConditionData;
    }
    case "time": {
      if (!keys("after", "before", "weekday")) return yaml;
      const valid = (value: unknown) => value === undefined || (typeof value === "string" && TIME_RE.test(value));
      if (!valid(step.after) || !valid(step.before)) return yaml;
      const weekdays = asList(step.weekday);
      if (!weekdays.every(day => WEEKDAYS.includes(day as Weekday))) return yaml;
      if (!step.after && !step.before && !weekdays.length) return yaml;
      return clean({
        kind: "time",
        after: step.after ? shortTime(step.after) : undefined,
        before: step.before ? shortTime(step.before) : undefined,
        weekdays: weekdays.length && weekdays.length < 7 ? WEEKDAYS.filter(day => weekdays.includes(day)) : undefined,
      }) as ConditionData;
    }
    case "sun": {
      if (!keys("after", "after_offset", "before", "before_offset")) return yaml;
      const event = (value: unknown) => value === undefined || value === "sunrise" || value === "sunset";
      const offset = (value: unknown) => value === undefined || (typeof value === "string" && OFFSET_RE.test(value));
      if (!event(step.after) || !event(step.before) || !offset(step.after_offset) || !offset(step.before_offset)) return yaml;
      if (!step.after && !step.before) return yaml;
      return clean({
        kind: "sun", after: step.after, after_offset: step.after_offset, before: step.before, before_offset: step.before_offset,
      }) as ConditionData;
    }
    case "device":
      if (!plainString(step.device_id) || !plainString(step.domain) || !plainString(step.type)) return yaml;
      return { kind: "device", device_id: step.device_id, card: { ...step } as any };
  }
  return yaml;
}

/** A service call or device action as a card; null when it has to stay YAML. */
export function actionData(step: Step): ActionData {
  const yaml: ActionData = { kind: "yaml", step };
  if (isObject(step) && plainString(step.device_id) && plainString(step.domain) && plainString(step.type) &&
      step.action === undefined && step.service === undefined) {
    return { kind: "device", device_id: step.device_id, card: { ...step } as any };
  }
  if (step.delay !== undefined) {
    const delay = onlyKeys(step, ["delay"]) ? parseDuration(step.delay) : undefined;
    return delay && Object.values(delay).some(Boolean) ? { kind: "delay", ...delay } : yaml;
  }

  const service = step.action ?? step.service;
  if (typeof service !== "string" || !SERVICE_RE.test(service)) return yaml;
  if (!onlyKeys(step, ["action", "service", "target", "data", "entity_id", "metadata"])) return yaml;
  if (step.metadata !== undefined && !isEmptyObject(step.metadata)) return yaml;
  if (step.target !== undefined && !isObject(step.target)) return yaml;
  if (step.data !== undefined && !isObject(step.data)) return yaml;

  // Legacy `entity_id` next to the action means the same as target.entity_id.
  const target: Step = { ...(step.target ?? {}) };
  if (step.entity_id !== undefined) {
    if (target.entity_id !== undefined) return yaml;
    target.entity_id = step.entity_id;
  }
  const data: Step = step.data ?? {};
  const [domain, name] = service.split(".");
  const onlyEntities = onlyKeys(target, ["entity_id"]);
  const entities = asList(target.entity_id);
  const plainEntities = entities.length > 0 && entities.every(plainString);
  const single = entities.length === 1 && plainString(entities[0]) ? entities[0] : undefined;
  const dataKeys = Object.keys(data);

  if (domain === "light" && ["turn_on", "turn_off", "toggle"].includes(name) && onlyEntities && plainEntities) {
    const numbers = (keys: string[]) => dataKeys.every(key => keys.includes(key) && typeof data[key] === "number");
    if (name === "toggle" && dataKeys.length === 0) return { kind: "light", entities: entities as string[], action: "toggle" };
    if (name === "turn_off" && numbers(["transition"])) {
      return clean({ kind: "light", entities, action: "off", transition: data.transition }) as ActionData;
    }
    if (name === "turn_on" && "brightness_step_pct" in data && numbers(["brightness_step_pct", "transition"])) {
      return clean({ kind: "light", entities, action: "step", step: data.brightness_step_pct, transition: data.transition }) as ActionData;
    }
    if (name === "turn_on" && numbers(["brightness_pct", "transition", "color_temp_kelvin"]) &&
        (data.brightness_pct === undefined || (data.brightness_pct >= 1 && data.brightness_pct <= 100))) {
      return clean({
        kind: "light", entities, action: "on", brightness: data.brightness_pct, transition: data.transition, color_temp: data.color_temp_kelvin,
      }) as ActionData;
    }
  }

  const message = (keys: string[]) => onlyKeys(data, keys) && typeof data.message === "string" && data.message.trim() !== "" &&
    (data.title === undefined || typeof data.title === "string");
  if (service === "persistent_notification.create" && Object.keys(target).length === 0 && message(["message", "title"])) {
    return clean({ kind: "notify", target: "persistent", title: data.title, message: data.message }) as ActionData;
  }
  if (domain === "notify" && name !== "send_message" && name !== "persistent_notification" &&
      Object.keys(target).length === 0 && message(["message", "title"])) {
    return clean({ kind: "notify", target: `service:${service}`, title: data.title, message: data.message }) as ActionData;
  }
  if (service === "notify.send_message" && onlyEntities && single?.startsWith("notify.") && message(["message", "title"])) {
    return clean({ kind: "notify", target: `entity:${single}`, title: data.title, message: data.message }) as ActionData;
  }

  if (domain === "timer" && ["start", "cancel", "pause", "finish"].includes(name) && onlyEntities && single) {
    if (dataKeys.length === 0) return { kind: "timer", entity_id: single, action: name as any };
    const length = name === "start" && onlyKeys(data, ["duration"]) ? parseDuration(data.duration) : undefined;
    if (length && Object.values(length).some(Boolean)) return { kind: "timer", entity_id: single, action: "start", duration: length };
  }

  if (service === "remote.send_command" && onlyEntities && single && onlyKeys(data, ["device", "command", "num_repeats"]) &&
      plainString(data.device) && plainString(data.command) &&
      (data.num_repeats === undefined || (Number.isInteger(data.num_repeats) && data.num_repeats >= 1 && data.num_repeats <= 20))) {
    return clean({ kind: "remote", entity_id: single, device: data.device, command: data.command, repeats: data.num_repeats }) as ActionData;
  }

  return clean({
    kind: "service",
    service,
    target: Object.keys(target).length ? target : undefined,
    data: dataKeys.length ? data : undefined,
  }) as ActionData;
}

// ---------------------------------------------------------------------------
// Automation → graph
// ---------------------------------------------------------------------------

/** Number of steps including nested ones, to limit copying steps into branches. */
function weight(steps: unknown[]): number {
  return steps.reduce<number>((total, step) => total + 1 + (isObject(step)
    ? ["then", "else", "default", "sequence"].reduce((sum, key) => sum + (Array.isArray(step[key]) ? weight(step[key]) : 0), 0) +
      (Array.isArray(step.choose) ? step.choose.reduce((sum: number, option: Step) => sum + weight(asList(option?.sequence)), 0) : 0)
    : 0), 0);
}

/** True when a sequence has a step that ends it early (a condition or stop). */
const halts = (steps: unknown[]) =>
  steps.some(step => isObject(step) && ((step.condition !== undefined && !("if" in step)) || step.stop !== undefined));

/** choose → nested if/else: the first option whose conditions hold runs, otherwise the default. */
function chooseAsIf(options: Step[], fallback: unknown[]): Step {
  const [first, ...others] = options;
  const otherwise = others.length ? [chooseAsIf(others, fallback)] : fallback;
  return clean({ if: asList(first.conditions), then: asList(first.sequence), else: otherwise.length ? otherwise : undefined });
}

export function decompileAutomation(config: Record<string, any>): DecompileResult {
  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];
  const used = new Set<string>();
  let counter = 0;
  let yamlCards = 0;

  const freshId = () => {
    let id: string;
    do id = `n${++counter}`; while (used.has(id));
    used.add(id);
    return id;
  };

  const add = (type: FlowNode["type"], data: Record<string, any>, column: number, row: number, id = freshId()): string => {
    if (data.kind === "yaml") yamlCards++;
    nodes.push({ id, type, position: { x: column * COLUMN, y: row * ROW }, data } as FlowNode);
    return id;
  };

  const connect = (from: Port[], to: string) => {
    for (const port of from) edges.push({ id: `e${edges.length + 1}`, source: port.node, target: to, sourceHandle: port.handle });
  };

  /** Places `steps` from `from` onwards; returns the number of rows used. */
  const sequence = (steps: unknown[], from: Port[], column: number, row: number): number => {
    if (!steps.length) return 0;
    const [raw, ...rest] = steps;
    const step: Step = isObject(raw) ? raw : { yaml: raw };
    const next = (node: string, handle = "out") => Math.max(1, sequence(rest, [{ node, handle }], column + 1, row));
    const canCopyRest = weight(rest) <= MAX_COPIED_STEPS;
    /**
     * Copying the rest into a branch is only safe when nothing in that branch can stop it
     * (a condition or stop step would then also skip the copied steps).
     */
    const canCopyInto = (...branches: unknown[][]) => !rest.length || (canCopyRest && !branches.some(halts));

    // A condition in the sequence: the rest only runs when it holds.
    if (step.condition !== undefined && !("if" in step)) {
      const node = add("condition", conditionData(step), column, row);
      connect(from, node);
      return next(node, "yes");
    }

    if (Array.isArray(step.choose) && onlyKeys(step, ["choose", "default"]) && step.choose.length &&
        step.choose.every((option: unknown) => isObject(option) && onlyKeys(option, ["conditions", "sequence"])) &&
        canCopyInto(asList(step.default), ...step.choose.map((option: Step) => asList(option.sequence)))) {
      return sequence([chooseAsIf(step.choose, asList(step.default)), ...rest], from, column, row);
    }

    if (step.if !== undefined && onlyKeys(step, ["if", "then", "else"]) && canCopyInto(asList(step.then), asList(step.else))) {
      const conditions = asList(step.if).map(conditionStep);
      const node = add("condition", conditions.length === 1
        ? conditionData(conditions[0])
        : { kind: "yaml", step: { condition: "and", conditions } }, column, row);
      connect(from, node);
      const yes = Math.max(1, sequence([...asList(step.then), ...rest], [{ node, handle: "yes" }], column + 1, row));
      const no = sequence([...asList(step.else), ...rest], [{ node, handle: "no" }], column + 1, row + yes);
      return yes + no;
    }

    const wait = waitData(step);
    if (wait && (!wait.continues || canCopyInto())) {
      const node = add("action", wait.data, column, row);
      connect(from, node);
      const done = Math.max(1, sequence(rest, [{ node, handle: "done" }], column + 1, row));
      const timedOut = wait.continues ? sequence(rest, [{ node, handle: "timeout" }], column + 1, row + done) : 0;
      return done + timedOut;
    }

    const repeat = isObject(step.repeat) && onlyKeys(step, ["repeat"]) && onlyKeys(step.repeat, ["count", "sequence"])
      ? numberValue(step.repeat.count) : undefined;
    if (repeat !== undefined && Number.isInteger(repeat) && repeat >= 1 && repeat <= 1000 && asList(step.repeat.sequence).length) {
      const node = add("action", { kind: "repeat", mode: "count", count: repeat }, column, row);
      connect(from, node);
      const loop = Math.max(1, sequence(asList(step.repeat.sequence), [{ node, handle: "loop" }], column + 1, row));
      return loop + sequence(rest, [{ node, handle: "done" }], column + 1, row + loop);
    }

    // Parallel branches start from the same output; there is nothing to join afterwards.
    if (Array.isArray(step.parallel) && onlyKeys(step, ["parallel"]) && step.parallel.length > 1 && !rest.length) {
      let rows = 0;
      for (const branch of step.parallel) {
        const branchSteps = isObject(branch) && onlyKeys(branch, ["sequence"]) ? asList(branch.sequence) : [branch];
        rows += Math.max(1, sequence(branchSteps, from, column, row + rows));
      }
      return rows;
    }

    const node = add("action", actionData(step), column, row);
    connect(from, node);
    return next(node);
  };

  // Triggers: one card each; a state trigger on several entities becomes a card per entity.
  const triggerPorts: Port[] = [];
  let triggerRow = 0;
  for (const raw of asList(config.triggers ?? config.trigger)) {
    if (!isObject(raw)) continue;
    const type = raw.trigger ?? raw.platform;
    const entities = asList(raw.entity_id);
    const split: Step[] = type === "state" && raw.id === undefined && entities.length > 1 ? entities.map(entity_id => ({ ...raw, entity_id })) : [raw];
    for (const trigger of split) {
      // The card id becomes the trigger id. HA allows several triggers with the same id;
      // a repeated id stays part of a YAML card instead.
      const idText = trigger.id === undefined || trigger.id === null || trigger.id === "" ? undefined : String(trigger.id);
      const ownId = idText !== undefined && !used.has(idText) ? idText : undefined;
      if (ownId) used.add(ownId);
      const data: TriggerData = idText !== undefined && !ownId ? { kind: "yaml", step: { ...trigger } } : triggerData(trigger);
      const node = add("trigger", data, 0, triggerRow++, ownId);
      triggerPorts.push({ node, handle: "out" });
    }
  }

  const conditions = asList(config.conditions ?? config.condition).map(conditionStep);
  const actions = asList(config.actions ?? config.action);
  sequence([...conditions, ...actions], triggerPorts, 1, 0);

  const extra = Object.fromEntries(Object.entries(config).filter(([key]) => !AUTOMATION_KEYS.has(key)));
  return {
    graph: { nodes, edges },
    mode: MODES.includes(config.mode) ? config.mode : "single",
    extra,
    description: typeof config.description === "string" && config.description.trim() ? config.description.trim() : undefined,
    cards: nodes.length,
    yamlCards,
  };
}

/** A wait_for_trigger with one trigger a "wait until" card supports; `continues` = also after the timeout. */
function waitData(step: Step): { data: ActionData; continues: boolean } | null {
  if (step.wait_for_trigger === undefined || !onlyKeys(step, ["wait_for_trigger", "timeout", "continue_on_timeout"])) return null;
  const triggers = asList(step.wait_for_trigger);
  if (triggers.length !== 1 || !isObject(triggers[0])) return null;
  const trigger = triggerData(triggers[0]);
  if (!WAIT_KINDS.has(trigger.kind)) return null;
  const timeout = step.timeout === undefined ? undefined : parseDuration(step.timeout);
  if (step.timeout !== undefined && !timeout) return null;
  if (step.continue_on_timeout !== undefined && typeof step.continue_on_timeout !== "boolean") return null;
  return {
    data: clean({ kind: "wait", trigger, timeout }) as ActionData,
    continues: !!timeout && step.continue_on_timeout !== false,
  };
}

function clean<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}
