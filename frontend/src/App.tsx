/** Language setup, flow overview and routing into the canvas editor. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  errorMessage,
  findAutomationEntity,
  getAutomationConfig,
  hasBroadlinkRemote,
  getSettings,
  latestRuns,
  listFlows,
  navigate,
  loadServiceNames,
  saveFlow,
  saveSettings,
  setAutomationEnabled,
  triggerAutomation,
  type TraceSummary,
} from "./api/ha";
import { flowAutomationId } from "./compiler/compile";
import type { AutomationConfig, FlowNode, FlowRecord } from "./compiler/types";
import { Editor } from "./canvas/Editor";
import { duplicateFlow, newFlow } from "./canvas/graph";
import { toast, useHass } from "./context";
import { flowStatus, hasOutdatedMarker, publishFlow, removeFlow, runOutcome, STATUS_LABELS } from "./flowActions";
import { LangContext, makeT, resolveLang, timeAgo, useLang, useT, type LangSetting, type LangState } from "./i18n";
import { compileFlow } from "./compiler/compile";
import { catalogItem, describeNodeLine } from "./nodes/catalog";
import { useCardLabel } from "./nodes/useCardLabel";
import { RemotesPage } from "./remotes/RemotesPage";
import { ImportPage } from "./import/ImportPage";
import { ExternalSections } from "./overview/ExternalSections";
import { restoreOriginal, scriptEntities, unmanagedAutomations } from "./importAutomations";
import { flowArea, groupByRoom, NO_AREA, withChosenArea } from "./overview/rooms";

export function App({ narrow }: { narrow: boolean }) {
  const hass = useHass();
  const [setting, setSetting] = useState<LangSetting | null>(null);
  const [namesLoaded, setNamesLoaded] = useState(0);

  useEffect(() => {
    getSettings(hass).then(settings => setSetting(settings.language)).catch(() => setSetting("auto"));
  }, []);

  const lang = resolveLang(setting ?? "auto", hass.language);
  useEffect(() => {
    // Localized action names ("Licht aanzetten") in the app language.
    loadServiceNames(hass, lang).then(() => setNamesLoaded(count => count + 1));
  }, [lang]);

  const state = useMemo<LangState>(() => ({
    lang,
    setting: setting ?? "auto",
    // A new t() after service names load re-renders everything that shows them.
    t: makeT(lang),
    setSetting: next => {
      setSetting(next);
      saveSettings(hass, { language: next }).catch(() => undefined);
    },
  }), [lang, setting, namesLoaded]);

  if (setting === null) return <div className="page muted">…</div>;
  return (
    <LangContext.Provider value={state}>
      <FlowsPage narrow={narrow} />
    </LangContext.Provider>
  );
}

function FlowsPage({ narrow }: { narrow: boolean }) {
  const hass = useHass();
  // hass is replaced on every state change; async work must look at the newest one.
  const hassRef = useRef(hass);
  hassRef.current = hass;
  const { t, lang, setting, setSetting } = useLang();
  const root = useRef<HTMLDivElement>(null);
  const [flows, setFlows] = useState<FlowRecord[] | null>(null);
  const [remote, setRemote] = useState<Record<string, AutomationConfig | null>>({});
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<FlowRecord | null>(null);
  const [remotesOpen, setRemotesOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  /** Automations and scripts from HA shown in the overview, and those seen in the last scan. */
  const [shown, setShown] = useState<string[]>([]);
  const [scanned, setScanned] = useState<string[] | null>(null);
  const [runs, setRuns] = useState<Record<string, TraceSummary>>({});
  /** Rooms chosen by dragging; flows without an entry follow the rooms of their devices. */
  const [flowAreas, setFlowAreas] = useState<Record<string, string>>({});
  /** Flow being dragged and the room it is held over. */
  const [dragging, setDragging] = useState<string | null>(null);
  const [dropArea, setDropArea] = useState<string | null>(null);

  // Last run per flow; refreshed regularly while the overview is open.
  useEffect(() => {
    if (editing) return;
    const refresh = () => latestRuns(hass).then(setRuns).catch(() => undefined);
    refresh();
    const timer = setInterval(refresh, 30_000);
    return () => clearInterval(timer);
  }, [editing]);

  const load = useCallback(async () => {
    try {
      const [list, settings] = await Promise.all([listFlows(hass), getSettings(hass)]);
      setFlows(list.sort((a, b) => a.name.localeCompare(b.name)));
      setShown(settings.shown_entities ?? []);
      setScanned(settings.scanned_entities ?? []);
      setFlowAreas(settings.flow_areas ?? {});
      setError("");
      const configs = await Promise.all(
        list.map(async flow => [flow.id, flow.config_hash === null ? null : await getAutomationConfig(hass, flowAutomationId(flow))] as const),
      );
      const remoteById: Record<string, AutomationConfig | null> = Object.fromEntries(configs);
      setRemote(remoteById);

      const outdated = list.filter(flow => hasOutdatedMarker(flow, remoteById[flow.id]));
      if (outdated.length) {
        const republished = await Promise.all(outdated.map(flow => publishFlow(() => hassRef.current, flow)));
        const byId = new Map(republished.map(flow => [flow.id, flow]));
        setFlows(current => current && current.map(flow => byId.get(flow.id) ?? flow));
        setRemote(current => ({
          ...current,
          ...Object.fromEntries(republished.map(flow => [flow.id, compileFlow(flow).config])),
        }));
      }
    } catch (err) {
      setError(t("Kan flows niet laden: {error}", { error: errorMessage(err) }));
    }
    // Only load on mount; hass changes on every state update.
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (remotesOpen) return <RemotesPage narrow={narrow} onBack={() => setRemotesOpen(false)} />;

  if (importOpen) {
    return (
      <ImportPage flows={flows ?? []} narrow={narrow} onBack={() => {
        setImportOpen(false);
        load();
      }} />
    );
  }

  if (editing) {
    return (
      <Editor
        flow={editing}
        narrow={narrow}
        onBack={() => {
          setEditing(null);
          load();
        }}
        onSaved={saved => setFlows(current => current?.some(f => f.id === saved.id)
          ? current.map(f => (f.id === saved.id ? saved : f))
          : [...(current ?? []), saved])}
      />
    );
  }

  const toggle = async (flow: FlowRecord) => {
    const entity = findAutomationEntity(hass, flowAutomationId(flow));
    const enabled = !flow.enabled;
    try {
      if (entity) await setAutomationEnabled(hass, entity.entity_id, enabled);
      const saved = await saveFlow(hass, { ...flow, enabled });
      setFlows(current => current!.map(f => (f.id === saved.id ? saved : f)));
    } catch (err) {
      toast(root.current, t("Wijzigen mislukt: {error}", { error: errorMessage(err) }));
    }
  };

  const run = async (flow: FlowRecord) => {
    const entity = findAutomationEntity(hass, flowAutomationId(flow));
    if (!entity) return toast(root.current, t("Deze flow is nog niet actief in Home Assistant."));
    try {
      await triggerAutomation(hass, entity.entity_id);
      toast(root.current, t("\"{name}\" gestart", { name: flow.name }));
    } catch (err) {
      toast(root.current, t("Testen mislukt: {error}", { error: errorMessage(err) }));
    }
  };

  /** Copies a flow (switched off, so it does not run twice) and opens it. */
  const copy = async (flow: FlowRecord) => {
    try {
      let copied = await saveFlow(hass, duplicateFlow(flow, t("{name} (kopie)", { name: flow.name })));
      if (!compileFlow(copied).errors.length) copied = await publishFlow(() => hassRef.current, copied);
      setFlows(current => [...(current ?? []), copied]);
      toast(root.current, t("Kopie gemaakt; hij staat uit tot je hem aanzet."));
      setEditing(copied);
    } catch (err) {
      toast(root.current, t("Dupliceren mislukt: {error}", { error: errorMessage(err) }));
    }
  };

  /** Puts back the automation as it was before it was converted, and removes the flow. */
  const restore = async (flow: FlowRecord) => {
    if (!window.confirm(t("\"{name}\" terugzetten naar de oorspronkelijke automation? Wijzigingen die je in Flowey hebt gemaakt gaan verloren.", { name: flow.name }))) return;
    try {
      await restoreOriginal(hass, flow);
      const entityId = Object.values(hass.states).find(state => state.entity_id.startsWith("automation.") && String(state.attributes.id) === flowAutomationId(flow))?.entity_id;
      if (entityId) await showEntities([...shown, entityId]);
      setFlows(current => current!.filter(f => f.id !== flow.id));
      toast(root.current, t("\"{name}\" is teruggezet.", { name: flow.name }));
    } catch (err) {
      toast(root.current, t("Terugzetten mislukt: {error}", { error: errorMessage(err) }));
    }
  };

  const showEntities = async (entityIds: string[]) => {
    const next = [...new Set(entityIds)];
    setShown(next);
    await saveSettings(hass, { shown_entities: next }).catch(err =>
      toast(root.current, t("Wijzigen mislukt: {error}", { error: errorMessage(err) })));
  };

  /** Moves a flow to a room (dragged onto it, or picked in the list on touch screens). */
  const moveToRoom = async (flowId: string, area: string) => {
    const flow = flows?.find(f => f.id === flowId);
    if (!flow) return;
    const previous = flowAreas;
    const next = withChosenArea(hass, flow, previous, area);
    setFlowAreas(next);
    try {
      await saveSettings(hass, { flow_areas: next });
    } catch (err) {
      setFlowAreas(previous);
      toast(root.current, t("Wijzigen mislukt: {error}", { error: errorMessage(err) }));
    }
  };

  const rooms = groupByRoom(hass, flows ?? [], flowAreas, t("Overig"), dragging !== null);
  const roomOptions = groupByRoom(hass, [], flowAreas, t("Overig"), true);

  // Automations and scripts in HA that the last scan did not see yet.
  const newExternal = flows && scanned
    ? [...unmanagedAutomations(hass, flows), ...scriptEntities(hass)].filter(state => !scanned.includes(state.entity_id)).length
    : 0;
  const importButton = (
    <button type="button" className="btn secondary" onClick={() => setImportOpen(true)}>
      📥 {t("Bestaande automations omzetten naar Flowey")}
      {scanned?.length && newExternal ? ` (${t("{count} nieuw", { count: newExternal })})` : ""}
    </button>
  );

  const remove = async (flow: FlowRecord) => {
    if (!window.confirm(t("\"{name}\" verwijderen? De bijbehorende automation wordt ook verwijderd.", { name: flow.name }))) return;
    try {
      await removeFlow(hass, flow);
      setFlows(current => current!.filter(f => f.id !== flow.id));
    } catch (err) {
      toast(root.current, t("Verwijderen mislukt: {error}", { error: errorMessage(err) }));
    }
  };

  return (
    <div className="page" ref={root}>
      <header className="page-head">
        {narrow && (
          <button type="button" className="icon-btn" title={t("Menu")}
            onClick={event => event.currentTarget.dispatchEvent(new Event("hass-toggle-menu", { bubbles: true, composed: true }))}>
            ☰
          </button>
        )}
        <div>
          <h1>⚡ Flowey</h1>
          <div className="muted">{t("Automatiseren zoals op Homey, uitgevoerd door Home Assistant zelf.")}</div>
        </div>
        <select className="input language" value={setting} title={t("Taal")}
          onChange={event => setSetting(event.target.value as LangSetting)}>
          <option value="auto">{t("Taal: zoals Home Assistant")}</option>
          <option value="nl">Nederlands</option>
          <option value="en">English</option>
        </select>
        {importButton}
        {hasBroadlinkRemote(hass) && (
          <button type="button" className="btn secondary" onClick={() => setRemotesOpen(true)}>📡 {t("Afstandsbediening")}</button>
        )}
        <button type="button" className="btn" onClick={() => setEditing(newFlow(t("Nieuwe flow")))}>＋ {t("Nieuwe flow")}</button>
      </header>

      {error && <div className="banner">{error}</div>}
      {!flows && !error && <div className="muted">{t("Laden…")}</div>}
      {flows?.length === 0 && (
        <div className="empty">
          <div className="big">⚡</div>
          <h2>{t("Maak je eerste flow")}</h2>
          <p>{t("Kies wat de flow start (ALS), voeg eventueel voorwaarden toe (EN) en bepaal wat er gebeurt (DAN).")}</p>
          <div className="empty-actions">
            <button type="button" className="btn" onClick={() => setEditing(newFlow(t("Nieuwe flow")))}>＋ {t("Nieuwe flow")}</button>
            {importButton}
          </div>
        </div>
      )}

      {rooms.map(room => (
      <section key={room.area || "none"} className={`room-section${dropArea === room.area ? " drop-target" : ""}`}
        onDragOver={event => {
          if (dragging === null) return;
          event.preventDefault();
          if (dropArea !== room.area) setDropArea(room.area);
        }}
        onDrop={event => {
          event.preventDefault();
          const id = dragging;
          setDragging(null);
          setDropArea(null);
          if (id !== null) void moveToRoom(id, room.area);
        }}>
      <h2 className="room-head">
        {room.area === NO_AREA ? "📦" : "📍"} {room.name}
        <span className="muted small"> · {t("{count} flows", { count: room.flows.length })}</span>
      </h2>
      {room.flows.length === 0 && <div className="room-empty muted">{t("Sleep een flow hierheen")}</div>}
      <div className="flow-grid">
        {room.flows.map(flow => {
          const status = flowStatus(hass, flow, flow.config_hash === null ? null : remote[flow.id]);
          const triggers = flow.graph.nodes.filter(node => node.type === "trigger");
          return (
            <article key={flow.id} className={`flow-tile${dragging === flow.id ? " dragging" : ""}`}
              draggable
              onDragStart={event => {
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("text/plain", flow.id);
                // Changing the page inside dragstart can cancel the drag in Chrome; do it a tick later.
                setTimeout(() => setDragging(flow.id), 0);
              }}
              onDragEnd={() => {
                setDragging(null);
                setDropArea(null);
              }}
              onClick={() => setEditing(flow)}>
              <div className="flow-tile-head">
                <h2>{flow.name}</h2>
                <span className={`badge status-${status}`}>{t(STATUS_LABELS[status])}</span>
              </div>
              <ul className="flow-tile-triggers">
                {triggers.slice(0, 3).map(node => <TriggerLine key={node.id} node={node} />)}
                {triggers.length === 0 && <li className="muted">{t("Nog geen trigger")}</li>}
                {triggers.length > 3 && <li className="muted">{t("+ {count} meer", { count: triggers.length - 3 })}</li>}
              </ul>
              <div className="muted small">
                {t("{count} kaarten", { count: flow.graph.nodes.length })}
                {" · "}
                <LastRun run={runs[flowAutomationId(flow)]} lang={lang} />
              </div>
              <div className="flow-tile-actions" onClick={event => event.stopPropagation()}>
                <label className="switch">
                  <input type="checkbox" checked={flow.enabled} onChange={() => toggle(flow)} />
                  <span>{flow.enabled ? t("Aan") : t("Uit")}</span>
                </label>
                <button type="button" className="btn secondary" onClick={() => run(flow)}
                  disabled={status === "draft" || status === "missing"}>▶ {t("Test")}</button>
                {flow.config_hash !== null && (
                  <button type="button" className="icon-btn" title={t("Traces")}
                    onClick={() => navigate(`/config/automation/trace/${flowAutomationId(flow)}`)}>🔍</button>
                )}
                <button type="button" className="icon-btn" title={t("Dupliceren")} onClick={() => void copy(flow)}>⧉</button>
                {flow.imported && (
                  <button type="button" className="icon-btn" title={t("Oorspronkelijke automation terugzetten")} onClick={() => void restore(flow)}>↩</button>
                )}
                <button type="button" className="icon-btn danger" title={t("Verwijderen")} onClick={() => remove(flow)}>🗑</button>
                {/* Dragging does not work on touch screens: pick the room from a list instead. */}
                <select className="input room-select" title={t("Ruimte")} value={flowArea(hass, flow, flowAreas)}
                  onChange={event => void moveToRoom(flow.id, event.target.value)}>
                  {roomOptions.map(option => <option key={option.area || "none"} value={option.area}>{option.name}</option>)}
                </select>
              </div>
            </article>
          );
        })}
      </div>
      </section>
      ))}

      {flows && (
        <ExternalSections flows={flows} shown={shown} runs={runs}
          onHide={entityId => void showEntities(shown.filter(id => id !== entityId))}
          onConverted={flow => setFlows(current => [...(current ?? []), flow].sort((a, b) => a.name.localeCompare(b.name)))} />
      )}
    </div>
  );
}

function LastRun({ run, lang }: { run?: TraceSummary; lang: "nl" | "en" }) {
  const t = useT();
  if (!run) return <span>{t("nog niet gestart")}</span>;
  const { icon, text, failed } = runOutcome(run);
  return (
    <span className={failed ? "run-error" : ""} title={run.error}>
      {t("laatst {when}", { when: timeAgo(run.timestamp.start, lang) })}: {icon} {t(text)}
    </span>
  );
}

function TriggerLine({ node }: { node: FlowNode }) {
  const hass = useHass();
  const t = useT();
  const label = useCardLabel(node.type, node.data.kind === "device" ? node.data.card : undefined);
  return <li>{catalogItem(node.type, node.data.kind)?.icon} {describeNodeLine(hass, node, t, label)}</li>;
}
