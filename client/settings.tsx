import { useEffect, useState } from "react";
import { usePaseo, useSettings, useTranslation, type SettingsState } from "@getpaseo/plugin/client";
import {
  SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { preferences, type Preferences } from "../shared/preferences";
import { messages } from "./commands";

type Ready = Extract<SettingsState<typeof preferences.schema>, { status: "ready" }>;
type Choice = { label: string; value: string };

export function Settings() {
  const state = useSettings(preferences);
  const { t } = useTranslation(messages);
  const [confirm, setConfirm] = useState(false);
  const [epoch, setEpoch] = useState(0);
  if (state.status === "ready") {
    return <Form key={state.revision + "/" + epoch} state={state} discard={() => setEpoch(epoch + 1)} />;
  }
  return <SettingsSection title={t("host")}>
    <SettingsCard>
      {state.status === "loading" ? <SettingsRow label={t("loading")} /> :
        <SettingsAction label={state.status === "invalid" ? t("invalid") : t("error")}
          actionLabel={t("retry")} onPress={() => void state.reload()} />}
      {state.status === "invalid" && <SettingsAction label={t("invalid")} disabled={state.saving}
        actionLabel={confirm ? t("confirm") : t("reset")} error={state.saveError ? t("failure") : null}
        onPress={() => { if (confirm) void state.reset(); else setConfirm(true); }} />}
    </SettingsCard>
  </SettingsSection>;
}

function Form({ state, discard }: { state: Ready; discard: () => void }) {
  const api = usePaseo();
  const { t } = useTranslation(messages);
  const [draft, setDraft] = useState(state.values);
  const [projects, setProjects] = useState<Choice[] | null>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let live = true;
    setProjects(undefined);
    void api.projects.list().then(page => {
      if (!live) return;
      const rows = page.projects.map(p => ({
        label: p.projectCustomName || p.projectDisplayName || p.projectId, value: p.projectId,
        root: p.projectRootPath,
      }));
      const names = new Map<string, number>();
      for (const p of rows) names.set(p.label, (names.get(p.label) ?? 0) + 1);
      setProjects(rows.map(p => ({
        label: names.get(p.label)! > 1 ? p.label + " · " + p.root : p.label,
        value: p.value,
      })).sort((a, b) => a.label.localeCompare(b.label)));
    }).catch(() => { if (live) setProjects(null); });
    return () => { live = false; };
  }, [api, retry]);

  const change = (patch: Partial<Preferences>) => setDraft(old => ({ ...old, ...patch }));
  const excluded = draft.excludedProjects;
  const eligible = (projects ?? []).filter(p => !excluded.includes(p.value));
  const parsed = preferences.schema.safeParse(draft);
  const dirty = JSON.stringify(draft) !== JSON.stringify(state.values);
  const locked = state.saving;
  return <>
    <SettingsSection title={t("monitorGroup")}>
      <SettingsCard>
        <SettingsSwitch label={t("monitor")} hint={t("monitorHint")} disabled={locked}
          value={draft.monitor} onValueChange={monitor => change({ monitor })} />
        <SettingsSwitch label={t("auth")} hint={t("authHint")} disabled={locked || !draft.monitor}
          value={draft.codexIdentity} onValueChange={codexIdentity => change({ codexIdentity })} />
        <SettingsSelect<Preferences["language"]> label={t("language")} value={draft.language}
          options={[{ label: "English", value: "en" }, { label: "简体中文", value: "zh-CN" }]}
          disabled={locked} onValueChange={language => change({ language })} />
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title={t("resumeGroup")}>
      <SettingsCard>
        <SettingsSwitch label={t("resume")} hint={t("resumeHint")} disabled={locked || !draft.monitor}
          value={draft.autoResume} onValueChange={autoResume => change({ autoResume })} />
        <SettingsInput label={t("prompt")} hint={t("promptHint")} initialValue={state.values.prompt}
          disabled={locked || (!draft.autoResume && parsed.success)} error={parsed.success ? null : t("invalidPrompt")}
          onChangeText={prompt => change({ prompt })} />
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title={t("exclusions")}>
      <SettingsCard>
        {projects === null ?
          <SettingsAction label={t("unavailable")} actionLabel={t("retry")} onPress={() => setRetry(retry + 1)} /> :
          <SettingsSelect label={t("project")} hint={t("projectHint")} disabled={locked || !eligible.length}
            value="" options={[{ label: !projects ? t("loading") : eligible.length ? t("choose") : t("none"), value: "" }, ...eligible]}
            onValueChange={id => { if (id && !excluded.includes(id)) change({ excludedProjects: [...excluded, id] }); }} />}
        {excluded.map(id => <SettingsAction key={id} disabled={locked}
          label={projects?.find(p => p.value === id)?.label ?? t("unknown") + " · " + id.slice(-8)}
          actionLabel={t("restore")} onPress={() => change({ excludedProjects: excluded.filter(p => p !== id) })} />)}
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title={t("host")}>
      <SettingsCard>
        <SettingsAction label={dirty ? t("dirty") : t("saved")} actionLabel={t("save")}
          disabled={locked || !dirty || !parsed.success} error={state.saveError ? t("failure") : null}
          onPress={() => { if (parsed.success) void state.save(parsed.data, state.revision); }} />
        {dirty && <SettingsAction label={t("cancel")} actionLabel={t("retry")} disabled={locked}
          onPress={() => { discard(); void state.reload(); }} />}
      </SettingsCard>
    </SettingsSection>
  </>;
}
