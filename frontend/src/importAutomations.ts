/** Scanning existing automations and scripts, converting automations into flows and restoring them. */
import {
  deleteFlowRecord,
  entityName,
  findAutomationEntity,
  getAutomationConfig,
  saveFlow,
  writeAutomationConfig,
  type Hass,
  type HassEntityState,
} from "./api/ha";
import { newFlow } from "./canvas/graph";
import { compileFlow, flowAutomationId } from "./compiler/compile";
import { decompileAutomation } from "./compiler/decompile";
import type { AutomationConfig, FlowRecord } from "./compiler/types";
import { PublishBlocked, publishFlow } from "./flowActions";

/** full = only cards; partial = some steps stay YAML cards; readonly = can only be shown. */
export type ScanStatus = "full" | "partial" | "readonly";
/** no_id / not_editable: not in automations.yaml; invalid: the converted flow would not compile. */
export type ReadonlyReason = "no_id" | "not_editable" | "invalid" | "script";

export interface ScanItem {
  entity_id: string;
  kind: "automation" | "script";
  name: string;
  /** Automation config id. */
  id?: string;
  status: ScanStatus;
  cards?: number;
  yamlCards?: number;
  reason?: ReadonlyReason;
  detail?: string;
}

/** Automation entities that no flow publishes. */
export function unmanagedAutomations(hass: Hass, flows: FlowRecord[]): HassEntityState[] {
  const managed = new Set(flows.map(flowAutomationId));
  return Object.values(hass.states).filter(state =>
    state.entity_id.startsWith("automation.") && !(state.attributes.id !== undefined && managed.has(String(state.attributes.id))));
}

export const scriptEntities = (hass: Hass): HassEntityState[] =>
  Object.values(hass.states).filter(state => state.entity_id.startsWith("script."));

/** A flow for an existing automation; it keeps the automation's id, name, mode and options. */
export function importedFlow(config: Record<string, any>, enabled: boolean): FlowRecord {
  const result = decompileAutomation(config);
  return {
    ...newFlow(typeof config.alias === "string" && config.alias.trim() ? config.alias.trim() : String(config.id)),
    enabled,
    mode: result.mode,
    graph: result.graph,
    automation_id: String(config.id),
    description: result.description,
    ha_extra: Object.keys(result.extra).length ? result.extra : undefined,
    imported: { config, at: new Date().toISOString() },
  };
}

export async function scanEntities(hass: Hass, flows: FlowRecord[]): Promise<ScanItem[]> {
  const automations = await Promise.all(unmanagedAutomations(hass, flows).map(async (state): Promise<ScanItem> => {
    const id = state.attributes.id !== undefined ? String(state.attributes.id) : undefined;
    const base = { entity_id: state.entity_id, kind: "automation" as const, name: entityName(hass, state.entity_id), id };
    if (!id) return { ...base, status: "readonly", reason: "no_id" };
    const config = await getAutomationConfig(hass, id).catch(() => null);
    if (!config) return { ...base, status: "readonly", reason: "not_editable" };
    const flow = importedFlow(config, true);
    const { errors } = compileFlow(flow);
    if (errors.length) return { ...base, status: "readonly", reason: "invalid", detail: errors[0].message };
    const yamlCards = flow.graph.nodes.filter(node => node.data.kind === "yaml").length;
    return { ...base, status: yamlCards ? "partial" : "full", cards: flow.graph.nodes.length, yamlCards };
  }));
  const scripts = scriptEntities(hass).map((state): ScanItem => ({
    entity_id: state.entity_id, kind: "script", name: entityName(hass, state.entity_id), status: "readonly", reason: "script",
  }));
  const byName = (a: ScanItem, b: ScanItem) => a.name.localeCompare(b.name);
  return [...automations.sort(byName), ...scripts.sort(byName)];
}

/**
 * Replaces an automation in automations.yaml by its Flowey version (same id, so the same
 * entity_id). The original config is stored in the flow, so it can be restored.
 */
export async function convertAutomation(getHass: () => Hass, automationId: string): Promise<FlowRecord> {
  const hass = getHass();
  // Read it again: it may have changed since the scan.
  const config = await getAutomationConfig(hass, automationId);
  if (!config) throw new Error("De automation staat niet (meer) in automations.yaml.");
  const flow = importedFlow(config, findAutomationEntity(hass, automationId)?.state !== "off");
  const { errors } = compileFlow(flow);
  if (errors.length) throw new PublishBlocked(errors);
  const saved = await saveFlow(hass, flow);
  try {
    return await publishFlow(getHass, saved);
  } catch (error) {
    // Nothing was replaced, or HA rejected it: do not leave a half-converted flow behind.
    await deleteFlowRecord(hass, saved.id).catch(() => undefined);
    throw error;
  }
}

/** Writes the automation back as it was before converting and removes the flow. */
export async function restoreOriginal(hass: Hass, flow: FlowRecord): Promise<void> {
  if (!flow.imported) throw new Error("Deze flow is niet omgezet uit een bestaande automation.");
  await writeAutomationConfig(hass, flow.imported.config as AutomationConfig);
  await deleteFlowRecord(hass, flow.id);
}
