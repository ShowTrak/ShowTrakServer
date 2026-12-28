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

const ID = 'teams-webhook';

const Settings: AlertActionSettingField[] = WEBHOOK_SETTINGS;
const NormalizeSettings = NormalizeWebhookSettings;
const ValidateSettings = ValidateWebhookSettings;

// Adaptive Card text colors: default | good | warning | attention.
const COLOURS: Record<SeverityTone, string> = {
  danger: 'attention',
  warning: 'warning',
  good: 'good',
  neutral: 'default',
};

// Teams takes a message of 28 KB. An alert is the elements it has on the card.
type CardElement = Record<string, unknown>;
const CARD_LIMITS = {
  MaxParts: 40,
  MaxSize: 24000,
  SizeOf: (Elements: CardElement[]) => Buffer.byteLength(JSON.stringify(Elements)),
};

// One card with every alert, each after the first set off by a line.
function BuildCard(Alerts: CardElement[][]) {
  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        content: {
          type: 'AdaptiveCard',
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          version: '1.4',
          body: Alerts.flatMap(([First, ...Rest], Index) => [
            Index === 0 ? First : { ...First, separator: true },
            ...Rest,
          ]),
        },
      },
    ],
  };
}

async function Execute(
  Action: AlertActionInput,
  Context: AlertContext,
  Logger: ActionLogger
): Promise<AlertActionResult> {
  const S = NormalizeSettings(Action && Action.Settings ? Action.Settings : {});

  // Adaptive Card delivered via a Power Automate "Workflows" incoming webhook.
  // Even "text" mode must be an Adaptive Card here (Teams workflows do not accept
  // a bare text payload), so it collapses to a single-line TextBlock.
  const Elements: CardElement[] =
    S.Mode === 'text'
      ? [{ type: 'TextBlock', text: Cut(OneLineSummary(Context), 2000), wrap: true }]
      : [
          {
            type: 'TextBlock',
            text: Cut(AlertTitle(Context), 2000),
            weight: 'Bolder',
            size: 'Large',
            color: COLOURS[SeverityTone(Context.Severity)],
            wrap: true,
          },
          {
            type: 'FactSet',
            facts: [
              { title: 'Entity', value: String(Context.EntityName || 'Unknown') },
              { title: 'IP', value: String(Context.IP || 'N/A') },
            ],
          },
          {
            type: 'TextBlock',
            text: `Trigger: ${String(Context.TriggerType || 'Unknown')}`,
            wrap: true,
            isSubtle: true,
            spacing: 'Small',
          },
        ];

  return PostWebhook(S, Elements, CARD_LIMITS, BuildCard, Logger, 'Microsoft Teams');
}

export const Name = 'Microsoft Teams Webhook';
export const Description =
  'Posts an Adaptive Card to a Microsoft Teams (Power Automate Workflows) webhook.';
export { ID, Settings, NormalizeSettings, ValidateSettings, Execute };
