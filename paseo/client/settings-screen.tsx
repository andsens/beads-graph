import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { type BridgeSettings, bridgeSettings, rulesStatusRpc } from "../shared/contracts";

const RULES_HINT =
  "A text file (~/ for your home) with arranging preferences for the layout, in your own words: groupings, neighbours, schemes per project, spacing. Every placer gets it, for new nodes and rearrangements alike, and ranks it above its own layout habits; a rule it can't apply, it names in its report. Read anew at each placer start, so edits apply without a reload; a file in a repo syncs. Empty: no rules.";

/** Whether the standing rules file reads (aim-fal.59), for the path being edited. */
function useRulesStatus(path: string | null) {
  const call = useRpc(rulesStatusRpc);
  return useQuery({
    queryKey: ["beads-graph", "rules-status", path],
    queryFn: () => call({ path: path! }),
    enabled: path !== null,
    retry: false,
  });
}

/** The bridge's settings: how new sessions start and how the plugin serves the view. */
export function SettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(bridgeSettings);
  const [draft, setDraft] = useState<Partial<BridgeSettings>>({});

  const values = settings.status === "ready" ? settings.values : null;
  const rules = useRulesStatus(values ? (draft.rulesFile ?? values.rulesFile) : null);
  const save = useCallback(async () => {
    if (settings.status !== "ready") return;
    if (await settings.save({ ...settings.values, ...draft }, settings.revision)) setDraft({});
  }, [settings, draft]);

  if (settings.status !== "ready" || !values) {
    const message = settings.status === "loading" ? "Loading…" : settings.status === "ready" ? "" : settings.error;
    return <Text style={{ color: theme.colors.foregroundMuted }}>{message}</Text>;
  }

  type TextKey = Exclude<keyof BridgeSettings, "autoPlace" | "filingSkill">;
  const input = (key: TextKey, label: string, hint: string) => (
    <SettingsInput
      label={label}
      hint={hint}
      initialValue={values[key]}
      onChangeText={(value) => setDraft((d) => ({ ...d, [key]: value }))}
    />
  );

  return (
    <View style={{ gap: 24 }}>
      <SettingsSection title="New sessions">
        <SettingsCard>
          {input("provider", "Provider", "provider/model, for example claude/opus. Starting from the view needs it.")}
          {input("modeId", "Mode", "The provider's session mode for sessions and placers, which run unattended: auto by default (a classifier reviews permission prompts). Empty: the provider's own default.")}
          <SettingsSwitch
            label="Automatic placement"
            hint="On: new issues land beside their parent and a placer agent places them. Off: they wait in an area beside the graph until a Rearrange places them."
            value={draft.autoPlace ?? values.autoPlace}
            onValueChange={(autoPlace) => setDraft((d) => ({ ...d, autoPlace }))}
          />
          {input("iconProvider", "Icon model", "provider/model of a small model, for example claude/haiku: an agent of it draws the icon of every project (an idea with children) that has none, a few at a time. Empty: no icons are made.")}
          <SettingsSwitch
            label="Skill for filing issues"
            hint="On: every agent Paseo opens gets the rules for titling and describing issues in its system prompt (skills/filing-issues/SKILL.md). Takes effect when an agent next opens."
            value={draft.filingSkill ?? values.filingSkill}
            onValueChange={(filingSkill) => setDraft((d) => ({ ...d, filingSkill }))}
          />
          <SettingsInput
            label="Standing rules"
            hint={rules.data?.ok && rules.data.message ? `${RULES_HINT} ${rules.data.message}` : RULES_HINT}
            error={rules.data && !rules.data.ok ? rules.data.message : null}
            initialValue={values.rulesFile}
            placeholder="~/notes/graph-rules.md"
            onChangeText={(rulesFile) => setDraft((d) => ({ ...d, rulesFile }))}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="View">
        <SettingsCard>
          {input("binary", "Binary", "The beads-graph binary the daemon starts: a path, or a name on its PATH. Empty: the one that came with the plugin, else beads-graph on the PATH.")}
          {input(
            "db",
            "Database",
            "A br database for --db. Empty: the workspace br finds from the daemon's environment (BEADS_DIR, BEADS_DB, .beads).",
          )}
          {input("viewUrl", "View URL", "A view served elsewhere, such as serve --dev, to embed instead. Empty: start the binary.")}
          {input("me", "Your assignee", "The assignee name in br that means you: the view marks your open issues as waiting on you. Empty: none are.")}
        </SettingsCard>
      </SettingsSection>
      {/* Saves both sections, so it sits on its own below them rather than inside View. */}
      <SettingsCard>
        <SettingsAction
          label="Save changes"
          hint="Saves the settings of both sections."
          error={settings.saveError}
          actionLabel={settings.saving ? "Saving…" : "Save"}
          disabled={settings.saving || Object.keys(draft).length === 0}
          onPress={() => void save()}
        />
      </SettingsCard>
    </View>
  );
}
