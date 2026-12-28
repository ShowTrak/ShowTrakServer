import {
  AlertTitle,
  Cut,
  NormalizeWebhookSettings,
  OneLineSummary,
  PostWebhook,
  SeverityTone,
  ValidateWebhookSettings,
  WEBHOOK_SETTINGS,
} from './_webhook-format';
import type {
  ActionLogger,
  AlertActionInput,
  AlertActionResult,
  AlertActionSettingField,
  AlertContext,
} from './types';

const ID = 'discord-webhook';

const Settings: AlertActionSettingField[] = WEBHOOK_SETTINGS;
const NormalizeSettings = NormalizeWebhookSettings;
const ValidateSettings = ValidateWebhookSettings;

const COLOURS: Record<SeverityTone, number> = {
  danger: 15158332,
  warning: 16098851,
  good: 3066993,
  neutral: 3447003,
};

const USERNAME = 'ShowTrak Alerts';
// Discord's limits: 2000 characters of text, or 10 embeds with 6000 characters in all.
const TEXT_LIMITS = { MaxParts: 100, MaxSize: 2000, SizeOf: (Line: string) => Line.length + 1 };
const EMBED_LIMITS = { MaxParts: 10, MaxSize: 6000, SizeOf: EmbedLength };

function BuildEmbed(Context: AlertContext) {
  return {
    title: Cut(AlertTitle(Context), 256),
    color: COLOURS[SeverityTone(Context.Severity)],
    fields: [
      { name: 'Entity', value: Cut(String(Context.EntityName || 'Unknown'), 1024), inline: true },
      { name: 'IP', value: String(Context.IP || 'N/A'), inline: true },
    ],
    timestamp: new Date().toISOString(),
    footer: {
      text: `ShowTrak Alerts · ${String(Context.TriggerType || 'Unknown')}`,
    },
  };
}

function EmbedLength(Embed: ReturnType<typeof BuildEmbed>): number {
  const Fields = Embed.fields.map((Field) => Field.name + Field.value).join('');
  return (Embed.title + Fields + Embed.footer.text).length;
}

async function Execute(
  Action: AlertActionInput,
  Context: AlertContext,
  Logger: ActionLogger
): Promise<AlertActionResult> {
  const S = NormalizeSettings(Action && Action.Settings ? Action.Settings : {});

  if (S.Mode === 'text') {
    const Build = (Lines: string[]) => ({ username: USERNAME, content: Lines.join('\n') });
    const Line = Cut(OneLineSummary(Context), 1999);
    return PostWebhook(S, Line, TEXT_LIMITS, Build, Logger, 'Discord');
  }
  const Build = (embeds: unknown[]) => ({ username: USERNAME, embeds });
  return PostWebhook(S, BuildEmbed(Context), EMBED_LIMITS, Build, Logger, 'Discord');
}

export const Name = 'Discord Webhook';
export const Description = 'Posts an opinionated embed to a Discord webhook endpoint.';
export { ID, Settings, NormalizeSettings, ValidateSettings, Execute };
