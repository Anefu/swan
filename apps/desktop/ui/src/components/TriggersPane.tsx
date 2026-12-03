import { useState } from "react";
import type { WatcherTestResult } from "@ph/shared";
import { api } from "../api";
import { useSelectedPersona, useStore } from "../store";
import { errorMessage, relTime, useNow } from "../util";
import { PaneHead } from "./Cards";
import { IconWarning } from "./icons";
import { useLoad } from "./MemoryUsagePane";
import { Empty, Fold, Spinner } from "./ui";

/** The persona's schedules and watchers: when each runs, and what went wrong. */
export function TriggersPane({ onBack }: { onBack: () => void }) {
  const persona = useSelectedPersona();
  const { state, actions } = useStore();
  const id = persona?.id ?? "";
  const rev = state.triggersRev[id] ?? 0;
  const { data, error, setData } = useLoad(() => api.triggers(id), [id, rev]);
  const [busy, setBusy] = useState<string | null>(null);
  const [test, setTest] = useState<{ name: string; r?: WatcherTestResult; error?: string } | null>(null);
  const now = useNow();

  const run = async (name: string) => {
    setBusy(name);
    try {
      setData(await api.runTrigger(id, name));
    } catch (e) {
      actions.reportError(e, `Could not run ${name}`);
    } finally {
      setBusy(null);
    }
  };
  const doTest = async (name: string) => {
    setBusy(name);
    setTest({ name });
    try {
      setTest({ name, r: await api.testWatcher(id, name) });
    } catch (e) {
      setTest({ name, error: errorMessage(e) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="pane">
      <PaneHead title="Schedules" sub={persona?.name} onBack={onBack} backLabel="Back to overview" />
      <div className="pane-body">
        {error && <p className="foot-error">{error}</p>}
        {!data && !error && <Spinner />}
        {data && data.triggers.length === 0 && (
          <Empty
            title="No schedules or watchers"
            action={
              <button type="button" className="btn" onClick={() => actions.openSettings({ section: "triggers" })}>
                Add one in Settings
              </button>
            }
          />
        )}
        {data && data.triggers.length > 0 && (
          <>
            <label className="check-row">
              <input type="checkbox" checked={!data.paused} onChange={(e) => void api.pauseTriggers(id, !e.target.checked).then(setData)} />
              <span>Run schedules and watchers</span>
            </label>
            <p className="hint">
              {data.turnsToday} of {data.maxTurnsPerDay} triggered turns used today. Triggered turns run unattended: anything that would ask you is refused.
            </p>
            <ul className="plain-list">
              {data.triggers.map((t) => (
                <li key={t.name} className="conn-card">
                  <div className="row gap">
                    <span className="grow">
                      <span className="mono strong">{t.name}</span> <span className="muted small">· {t.summary}</span>
                    </span>
                    {t.lastError ? (
                      <span className="small tone-attention">
                        <IconWarning size={12} /> {t.failures > 0 ? "failing" : "note"}
                      </span>
                    ) : (
                      t.nextRun && !data.paused && <span className="small muted">next {new Date(t.nextRun).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
                    )}
                  </div>
                  <Fold summary="Details" defaultOpen={test?.name === t.name}>
                  <div className="row gap">
                    <span className="grow small muted">
                      {t.type}
                      {t.lastRun && ` · last ${relTime(t.lastRun, now)}`}
                      {t.firedToday > 0 && ` · ${t.firedToday} today`}
                    </span>
                    {t.type === "watcher" && (
                      <button type="button" className="link-btn" disabled={busy === t.name} onClick={() => void doTest(t.name)}>
                        Test
                      </button>
                    )}
                    <button type="button" className="link-btn" disabled={busy === t.name} onClick={() => void run(t.name)}>
                      {t.type === "watcher" ? "Check now" : "Run now"}
                    </button>
                  </div>
                  {t.lastError && (
                    <p className="small tone-attention">
                      <IconWarning size={12} /> {t.lastError}
                    </p>
                  )}
                  {test?.name === t.name && (
                    <div className="inline-form" role="status">
                      {!test.r && !test.error && <Spinner />}
                      {test.error && <p className="small tone-attention">{test.error}</p>}
                      {test.r && (
                        <>
                          <p className="small">
                            {test.r.checked} {test.r.checked === 1 ? "request" : "requests"}, {test.r.items} items. A real check would send{" "}
                            {test.r.matching.length ? "these, if they were new:" : "nothing."}
                          </p>
                          {test.r.matching.map((m) => (
                            <p key={m.label} className="small muted mono">
                              {m.text}
                            </p>
                          ))}
                          {test.r.errors.map((e) => (
                            <p key={e} className="small tone-attention">
                              {e}
                            </p>
                          ))}
                          <p className="hint">The first real check only records what's there.</p>
                        </>
                      )}
                    </div>
                  )}
                  </Fold>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}
