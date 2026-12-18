/** "Bestaande automations omzetten": scan existing automations and scripts, then choose per item what Flowey does. */
import { useEffect, useRef, useState } from "react";
import { errorMessage, getSettings, saveSettings } from "../api/ha";
import type { FlowRecord } from "../compiler/types";
import { useHass } from "../context";
import { PublishBlocked } from "../flowActions";
import { useT } from "../i18n";
import { convertAutomation, scanEntities, type ReadonlyReason, type ScanItem, type ScanStatus } from "../importAutomations";

type Choice = "convert" | "show" | "hide";

const STATUS_TEXT: Record<ScanStatus, string> = {
  full: "Volledig om te zetten",
  partial: "Gedeeltelijk om te zetten",
  readonly: "Alleen tonen",
};

const REASONS: Record<ReadonlyReason, string> = {
  no_id: "Staat in een eigen YAML-bestand zonder id; Flowey kan hem alleen tonen.",
  not_editable: "Staat niet in automations.yaml (bijv. in een package); Flowey kan hem alleen tonen.",
  invalid: "Kan (nog) niet worden omgezet: {detail}",
  script: "Script: tonen en starten vanuit het overzicht.",
};

interface Outcome {
  ok: boolean;
  text: string;
}

export function ImportPage({ flows, narrow, onBack }: { flows: FlowRecord[]; narrow: boolean; onBack: () => void }) {
  const hass = useHass();
  const hassRef = useRef(hass);
  hassRef.current = hass;
  const t = useT();
  const [items, setItems] = useState<ScanItem[] | null>(null);
  const [error, setError] = useState("");
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState(false);
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});

  useEffect(() => {
    (async () => {
      try {
        const [scanned, settings] = await Promise.all([scanEntities(hass, flows), getSettings(hass)]);
        const shown = new Set(settings.shown_entities ?? []);
        const seen = new Set(settings.scanned_entities ?? []);
        // Suggestion only: fully convertible automations are converted, the rest is shown.
        // What was hidden in an earlier scan stays hidden.
        setChoices(Object.fromEntries(scanned.map(item => [item.entity_id,
          seen.has(item.entity_id) && !shown.has(item.entity_id) ? "hide"
            : shown.has(item.entity_id) || item.status !== "full" ? "show" : "convert"])));
        setItems(scanned);
      } catch (err) {
        setError(t("Scannen mislukt: {error}", { error: errorMessage(err) }));
      }
    })();
  }, []);

  const setAll = (choice: Choice, filter: (item: ScanItem) => boolean) =>
    setChoices(current => ({ ...current, ...Object.fromEntries((items ?? []).filter(filter).map(item => [item.entity_id, choice])) }));

  const automations = items?.filter(item => item.kind === "automation") ?? [];
  const scripts = items?.filter(item => item.kind === "script") ?? [];
  const toConvert = automations.filter(item => choices[item.entity_id] === "convert");
  const toShow = (items ?? []).filter(item => choices[item.entity_id] === "show");
  const count = (status: ScanStatus) => automations.filter(item => item.status === status).length;

  const apply = async () => {
    if (!items) return;
    if (toConvert.length && !window.confirm(t("{count} automatisering(en) omzetten naar Flowey? Ze houden hun naam, id en entity_id, zodat dashboards en scripts blijven werken. Commentaar en opmaak in de YAML verdwijnen; het origineel wordt bewaard en kun je per flow terugzetten (↩).", { count: toConvert.length }))) {
      return;
    }
    setRunning(true);
    const failed = new Set<string>();
    for (const item of toConvert) {
      try {
        await convertAutomation(() => hassRef.current, item.id!);
        setOutcomes(current => ({ ...current, [item.entity_id]: { ok: true, text: t("Omgezet") } }));
      } catch (err) {
        failed.add(item.entity_id);
        const text = err instanceof PublishBlocked ? t(err.issues[0]?.message ?? err.message) : errorMessage(err);
        setOutcomes(current => ({ ...current, [item.entity_id]: { ok: false, text } }));
      }
    }
    try {
      const settings = await getSettings(hass);
      // Automations that could not be converted are shown, so they do not disappear from view.
      const shown = new Set([...(settings.shown_entities ?? []), ...toShow.map(item => item.entity_id), ...failed]);
      for (const item of items) if (choices[item.entity_id] !== "show" && !failed.has(item.entity_id)) shown.delete(item.entity_id);
      await saveSettings(hass, {
        shown_entities: [...shown],
        scanned_entities: [...new Set([...(settings.scanned_entities ?? []), ...items.map(item => item.entity_id)])],
      });
    } catch (err) {
      setError(t("Opslaan van je keuzes mislukt: {error}", { error: errorMessage(err) }));
    }
    setRunning(false);
    setDone(true);
  };

  const row = (item: ScanItem) => {
    const outcome = outcomes[item.entity_id];
    const choice = choices[item.entity_id];
    return (
      <div key={item.entity_id} className="scan-row">
        <div className="scan-name">
          <span>{item.kind === "script" ? "📜" : "⚙️"} {item.name}</span>
          <span className="muted small">{item.entity_id}</span>
        </div>
        <div className="scan-status">
          {item.kind === "automation" && <span className={`badge scan-${item.status}`}>{t(STATUS_TEXT[item.status])}</span>}
          <span className="muted small">
            {item.status === "readonly"
              ? t(REASONS[item.reason ?? "no_id"], { detail: t(item.detail ?? "") })
              : item.yamlCards
                ? t("{cards} kaarten, waarvan {yaml} als YAML-kaart (onderdelen zonder eigen kaart).", { cards: item.cards ?? 0, yaml: item.yamlCards })
                : t("{cards} kaarten.", { cards: item.cards ?? 0 })}
          </span>
        </div>
        <select className="input scan-choice" value={choice} disabled={running || done}
          onChange={event => setChoices({ ...choices, [item.entity_id]: event.target.value as Choice })}>
          {item.status !== "readonly" && <option value="convert">{t("Omzetten naar Flowey")}</option>}
          <option value="show">{t("Tonen in overzicht")}</option>
          <option value="hide">{t("Niet tonen")}</option>
        </select>
        {outcome && <div className={`scan-outcome ${outcome.ok ? "success" : "issue"}`}>{outcome.ok ? "✔" : "✘"} {outcome.text}</div>}
      </div>
    );
  };

  return (
    <div className="page">
      <header className="page-head">
        {narrow && (
          <button type="button" className="icon-btn" title={t("Menu")}
            onClick={event => event.currentTarget.dispatchEvent(new Event("hass-toggle-menu", { bubbles: true, composed: true }))}>
            ☰
          </button>
        )}
        <button type="button" className="icon-btn" title={t("Terug naar overzicht")} onClick={onBack} disabled={running}>←</button>
        <div>
          <h1>📥 {t("Bestaande automations omzetten")}</h1>
          <div className="muted">{t("Kies per automatisering of Flowey hem omzet naar een bewerkbare flow, alleen toont, of negeert.")}</div>
        </div>
      </header>

      {error && <div className="banner">{error}</div>}
      {!items && !error && <div className="muted">{t("Scannen…")}</div>}

      {items && (
        <>
          <div className="scan-summary">
            <strong>{t("Gevonden: {automations} automatiseringen en {scripts} scripts.", { automations: automations.length, scripts: scripts.length })}</strong>
            {automations.length > 0 && (
              <span className="muted">
                {" "}{t("{full} volledig om te zetten, {partial} gedeeltelijk, {readonly} alleen te tonen.", {
                  full: count("full"), partial: count("partial"), readonly: count("readonly"),
                })}
              </span>
            )}
            <p className="muted small">
              {t("Omzetten vervangt de automatisering in automations.yaml door de Flowey-versie. Naam, id en entity_id blijven gelijk. Onderdelen waarvoor Flowey geen kaart heeft, worden een YAML-kaart, zodat er niets verloren gaat.")}
            </p>
          </div>

          {!done && items.length > 0 && (
            <div className="scan-bulk">
              <button type="button" className="btn secondary small-btn" disabled={running}
                onClick={() => setAll("convert", item => item.status === "full")}>{t("Alles wat volledig kan: omzetten")}</button>
              <button type="button" className="btn secondary small-btn" disabled={running}
                onClick={() => setAll("show", () => true)}>{t("Alles tonen")}</button>
              <button type="button" className="btn secondary small-btn" disabled={running}
                onClick={() => setAll("hide", () => true)}>{t("Niets tonen")}</button>
            </div>
          )}

          {automations.length > 0 && <section className="remote-card scan-list"><h2>{t("Automatiseringen")}</h2>{automations.map(row)}</section>}
          {scripts.length > 0 && <section className="remote-card scan-list"><h2>{t("Scripts")}</h2>{scripts.map(row)}</section>}
          {items.length === 0 && <div className="empty"><p>{t("Er zijn geen automatiseringen of scripts buiten Flowey gevonden.")}</p></div>}

          <div className="scan-actions">
            {done ? (
              <button type="button" className="btn" onClick={onBack}>{t("Klaar, naar het overzicht")}</button>
            ) : (
              <button type="button" className="btn" disabled={running || items.length === 0} onClick={() => void apply()}>
                {running
                  ? t("Bezig met omzetten…")
                  : t("Toepassen: {convert} omzetten, {show} tonen", { convert: toConvert.length, show: toShow.length })}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
