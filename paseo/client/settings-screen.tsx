import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { type BridgeSettings, bridgeSettings } from "../shared/contracts";
import { themeMode } from "./protocol";
import { useHostBridge } from "./use-host-bridge";
import { EmbeddedView, canEmbed } from "./web";

/**
 * The bridge's settings, and a frame that embeds a view URL to try the protocol before the
 * plugin starts the core itself.
 */
export function SettingsScreen({ theme, navigation }: PluginSurfaceProps) {
  const settings = useSettings(bridgeSettings);
  const toast = useToast();
  const [draft, setDraft] = useState<Partial<BridgeSettings>>({});
  const [startCwd, setStartCwd] = useState("");

  const values = settings.status === "ready" ? settings.values : null;
  const save = useCallback(async () => {
    if (settings.status !== "ready") return;
    if (await settings.save({ ...settings.values, ...draft }, settings.revision)) setDraft({});
  }, [settings, draft]);

  const openAgent = useMemo(
    () => (navigation ? (agentId: string) => navigation.openAgent({ agentId }) : undefined),
    [navigation],
  );
  const canStart = Boolean(values?.provider.trim()) && startCwd.trim() !== "";
  const host = useHostBridge({
    openAgent,
    startIn: canStart ? { cwd: startCwd.trim() } : null,
    theme: themeMode(theme.colors.surface0),
    onError: (error) =>
      toast.show(error instanceof Error ? error.message : String(error), { variant: "error" }),
  });

  if (settings.status !== "ready" || !values) {
    const message = settings.status === "loading" ? "Loading…" : settings.status === "ready" ? "" : settings.error;
    return <Text style={{ color: theme.colors.foregroundMuted }}>{message}</Text>;
  }

  return (
    <View style={{ gap: 24 }}>
      <SettingsSection title="New sessions">
        <SettingsCard>
          <SettingsInput
            label="Provider"
            hint="provider/model, for example claude/opus. Starting from the view needs it."
            initialValue={values.provider}
            onChangeText={(provider) => setDraft((d) => ({ ...d, provider }))}
          />
          <SettingsInput
            label="Mode"
            hint="The provider's session mode; empty for its default."
            initialValue={values.modeId}
            onChangeText={(modeId) => setDraft((d) => ({ ...d, modeId }))}
          />
          <SettingsInput
            label="View URL"
            hint="The view the test frame below embeds."
            initialValue={values.viewUrl}
            onChangeText={(viewUrl) => setDraft((d) => ({ ...d, viewUrl }))}
          />
          <SettingsAction
            label="Save"
            error={settings.saveError}
            actionLabel={settings.saving ? "Saving…" : "Save"}
            disabled={settings.saving || Object.keys(draft).length === 0}
            onPress={() => void save()}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Test frame">
        <SettingsCard>
          <SettingsInput
            label="Directory for starts"
            hint="Starts from the frame open a new workspace here. Not saved."
            initialValue=""
            onChangeText={setStartCwd}
          />
          <SettingsRow label="Sessions" hint={`Subscription: ${host.subscription.status}`} />
        </SettingsCard>
        <View
          style={{
            height: 480,
            marginTop: 12,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
          }}
        >
          {!canEmbed ? (
            <Text style={{ color: theme.colors.foregroundMuted, padding: 12 }}>
              The view embeds on desktop and in the browser only.
            </Text>
          ) : values.viewUrl ? (
            <EmbeddedView
              url={values.viewUrl}
              onMessage={host.onMessage}
              onPoster={host.onPoster}
            />
          ) : (
            <Text style={{ color: theme.colors.foregroundMuted, padding: 12 }}>
              Set a view URL to embed it.
            </Text>
          )}
        </View>
      </SettingsSection>
    </View>
  );
}
