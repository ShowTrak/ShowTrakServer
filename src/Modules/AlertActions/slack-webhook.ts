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

const ID = 'slack-webhook';

const Settings: AlertActionSettingField[] = WEBHOOK_SETTINGS;
const NormalizeSettings = NormalizeWebhookSettings;
const ValidateSettings = ValidateWebhookSettings;

// Slack attachment color: named keywords or a hex string.
const COLOURS: Record<SeverityTone, string> = {
  danger: 'danger',
  warning: 'warning',
  good: 'good',
  neutral: '#3447eb',
};

// Slack advises at most 4000 characters of text and 20 attachments.
const TEXT_LIMITS = { MaxParts: 100, MaxSize: 4000, SizeOf: (Line: string) => Line.length + 1 };
const ATTACHMENT_LIMITS = { MaxParts: 20, MaxSize: 20, SizeOf: () => 1 };

async function Execute(
  Action: AlertActionInput,
  Context: AlertContext,
  Logger: ActionLogger
): Promise<AlertActionResult> {
  const S = NormalizeSettings(Action && Action.Settings ? Action.Settings : {});

  if (S.Mode === 'text') {
    const Build = (Lines: string[]) => ({ text: Lines.join('\n') });
    const Line = Cut(OneLineSummary(Context), 3999);
    return PostWebhook(S, Line, TEXT_LIMITS, Build, Logger, 'Slack');
  }
  const Attachment = {
    color: COLOURS[SeverityTone(Context.Severity)],
    title: Cut(AlertTitle(Context), 2000),
    fields: [
      { title: 'Entity', value: String(Context.EntityName || 'Unknown'), short: true },
      { title: 'IP', value: String(Context.IP || 'N/A'), short: true },
    ],
    footer: `ShowTrak Alerts · ${String(Context.TriggerType || 'Unknown')}`,
    ts: Math.floor(Date.now() / 1000),
  };
  const Build = (attachments: unknown[]) => ({ attachments });
  return PostWebhook(S, Attachment, ATTACHMENT_LIMITS, Build, Logger, 'Slack');
}

export const Name = 'Slack Webhook';
export const Description = 'Posts a message to a Slack Incoming Webhook endpoint.';
export { ID, Settings, NormalizeSettings, ValidateSettings, Execute };
