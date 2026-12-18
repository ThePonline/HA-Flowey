/** Overview sections for automations and scripts that live in Home Assistant itself (not in Flowey). */
import { useRef } from "react";
import {
  entityName,
  errorMessage,
  navigate,
  runScript,
  setAutomationEnabled,
  triggerAutomation,
  type HassEntityState,
  type TraceSummary,
} from "../api/ha";
import type { FlowRecord } from "../compiler/types";
import { toast, useHass } from "../context";
import { PublishBlocked, runOutcome } from "../flowActions";
import { timeAgo, useLang } from "../i18n";
import { convertAutomation, scriptEntities, unmanagedAutomations } from "../importAutomations";

export function ExternalSections({ flows, shown, runs, onHide, onConverted }: {
  flows: FlowRecord[];
  /** entity_ids chosen to be shown in the overview. */
  shown: string[];
  runs: Record<string, TraceSummary>;
  onHide: (entityId: string) => void;
  onConverted: (flow: FlowRecord) => void;
}) {
  const hass = useHass();
  const hassRef = useRef(hass);
  hassRef.current = hass;
  const { t, lang } = useLang();
  const root = useRef<HTMLDivElement>(null);
  const visible = new Set(shown);
  const byName = (a: HassEntityState, b: HassEntityState) => entityName(hass, a.entity_id).localeCompare(entityName(hass, b.entity_id));
  const automations = unmanagedAutomations(hass, flows).filter(state => visible.has(state.entity_id)).sort(byName);
  const scripts = scriptEntities(hass).filter(state => visible.has(state.entity_id)).sort(byName);
  if (!automations.length && !scripts.length) return null;

  const report = (promise: Promise<unknown>, done: string) =>
    promise.then(() => toast(root.current, done), err => toast(root.current, t("Mislukt: {error}", { error: errorMessage(err) })));

  const convert = async (state: HassEntityState) => {
    const name = entityName(hass, state.entity_id);
    if (!window.confirm(t("\"{name}\" omzetten naar Flowey? Naam, id en entity_id blijven gelijk; het origineel wordt bewaard en kun je terugzetten (↩).", { name }))) return;
    try {
      const flow = await convertAutomation(() => hassRef.current, String(state.attributes.id));
      toast(root.current, t("\"{name}\" is omgezet naar Flowey.", { name }));
      onConverted(flow);
    } catch (err) {
      const text = err instanceof PublishBlocked ? t(err.issues[0]?.message ?? err.message) : errorMessage(err);
      toast(root.current, t("Omzetten mislukt: {error}", { error: text }));
    }
  };

  const lastRun = (id: string | undefined) => {
    const run = id ? runs[id] : undefined;
    if (!run) return t("nog niet gestart");
    const { icon, text } = runOutcome(run);
    return `${t("laatst {when}", { when: timeAgo(run.timestamp.start, lang) })}: ${icon} ${t(text)}`;
  };

  return (
    <div ref={root}>
      {automations.length > 0 && (
        <section className="external-section">
          <h2>{t("Andere automatiseringen in Home Assistant")}</h2>
          <div className="flow-grid">
            {automations.map(state => {
              const id = state.attributes.id !== undefined ? String(state.attributes.id) : undefined;
              const on = state.state !== "off";
              return (
                <article key={state.entity_id} className="flow-tile external">
                  <div className="flow-tile-head">
                    <h2>{entityName(hass, state.entity_id)}</h2>
                    <span className={`badge status-${on ? "enabled" : "disabled"}`}>{on ? t("Actief") : t("Uit")}</span>
                  </div>
                  <div className="muted small">{t("Niet in Flowey")} · {lastRun(id)}</div>
                  <div className="flow-tile-actions">
                    <label className="switch">
                      <input type="checkbox" checked={on}
                        onChange={() => report(setAutomationEnabled(hass, state.entity_id, !on), on ? t("Uitgezet") : t("Aangezet"))} />
                      <span>{on ? t("Aan") : t("Uit")}</span>
                    </label>
                    <button type="button" className="btn secondary"
                      onClick={() => report(triggerAutomation(hass, state.entity_id), t("\"{name}\" gestart", { name: entityName(hass, state.entity_id) }))}>
                      ▶ {t("Test")}
                    </button>
                    {id && (
                      <>
                        <button type="button" className="icon-btn" title={t("Omzetten naar Flowey")} onClick={() => void convert(state)}>⇄</button>
                        <button type="button" className="icon-btn" title={t("Traces")} onClick={() => navigate(`/config/automation/trace/${id}`)}>🔍</button>
                        <button type="button" className="icon-btn" title={t("Openen in Home Assistant")}
                          onClick={() => navigate(`/config/automation/edit/${id}`)}>✏️</button>
                      </>
                    )}
                    <button type="button" className="icon-btn" title={t("Niet meer tonen")} onClick={() => onHide(state.entity_id)}>🙈</button>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}

      {scripts.length > 0 && (
        <section className="external-section">
          <h2>{t("Scripts")}</h2>
          <div className="flow-grid">
            {scripts.map(state => {
              const key = state.entity_id.slice("script.".length);
              const running = state.state === "on";
              return (
                <article key={state.entity_id} className="flow-tile external script">
                  <div className="flow-tile-head">
                    <h2>{entityName(hass, state.entity_id)}</h2>
                    {running && <span className="badge status-enabled">{t("Loopt")}</span>}
                  </div>
                  <div className="muted small">{state.entity_id}</div>
                  <div className="flow-tile-actions">
                    <button type="button" className="btn secondary"
                      onClick={() => report(runScript(hass, state.entity_id), t("\"{name}\" gestart", { name: entityName(hass, state.entity_id) }))}>
                      ▶ {t("Starten")}
                    </button>
                    <span className="spacer" />
                    <button type="button" className="icon-btn" title={t("Traces")} onClick={() => navigate(`/config/script/trace/${key}`)}>🔍</button>
                    <button type="button" className="icon-btn" title={t("Openen in Home Assistant")} onClick={() => navigate(`/config/script/edit/${key}`)}>✏️</button>
                    <button type="button" className="icon-btn" title={t("Niet meer tonen")} onClick={() => onHide(state.entity_id)}>🙈</button>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
