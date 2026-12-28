import { requestJson } from './_http-shared';
import { TIMEOUT_SETTING_FIELD, NormalizeTimeout } from './_request-timeout';
import { Cut, SeverityTone } from './_webhook-format';
import { SendToChannel } from './_chat-channel';
import type {
  ActionLogger,
  AlertActionInput,
  AlertActionResult,
  AlertActionSettingField,
  AlertContext,
} from './types';

const ID = 'telegram-bot';

const Settings: AlertActionSettingField[] = [
  { Key: 'BotToken', Label: 'Bot Token', Type: 'string', Default: '', Sensitive: true },
  { Key: 'ChatID', Label: 'Chat ID', Type: 'string', Default: '' },
  TIMEOUT_SETTING_FIELD,
];

function NormalizeSettings(Input: unknown): { BotToken: string; ChatID: string; Timeout: number } {
  const Next = (Input && typeof Input === 'object' ? Input : {}) as Record<string, unknown>;
  return {
    BotToken: String(Next.BotToken || '').trim(),
    ChatID: String(Next.ChatID || '').trim(),
    Timeout: NormalizeTimeout(Next.Timeout),
  };
}

// Telegram bot tokens are "<digits>:<token>"; both parts are URL-path-safe so no
// encoding is applied (encoding the colon would break the endpoint).
function ValidateSettings(SettingsInput: unknown): boolean {
  const S = NormalizeSettings(SettingsInput);
  if (!S.BotToken) throw new Error('BotToken is required');
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(S.BotToken)) throw new Error('BotToken format is invalid');
  if (!S.ChatID) throw new Error('ChatID is required');
  return true;
}

function escapeHtml(Value: unknown): string {
  return String(Value == null ? '' : Value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const EMOJI: Record<SeverityTone, string> = {
  danger: '🔴',
  warning: '🟠',
  good: '🟢',
  neutral: '🔵',
};

// Telegram takes 4096 characters in a message.
const MESSAGE_LIMITS = { MaxParts: 20, MaxSize: 4096, SizeOf: (Text: string) => Text.length + 2 };

async function Execute(
  Action: AlertActionInput,
  Context: AlertContext,
  Logger: ActionLogger
): Promise<AlertActionResult> {
  const S = NormalizeSettings(Action && Action.Settings ? Action.Settings : {});

  const Lines = [
    `${EMOJI[SeverityTone(Context.Severity)]} <b>ShowTrak Alert: ${escapeHtml(Context.TriggerType || 'Unknown')}</b>`,
    '',
    `<b>Entity:</b> ${escapeHtml(Context.EntityName || 'Unknown')}`,
    `<b>Type:</b> ${escapeHtml(Context.EntityType || 'Unknown')}`,
    `<b>Severity:</b> ${escapeHtml(Context.Severity || 'info')}`,
    `<b>IP:</b> ${escapeHtml(Context.IP || 'N/A')}`,
    `<b>Group:</b> ${escapeHtml(Context.GroupID == null ? 'No Group' : Context.GroupID)}`,
    `<b>UUID:</b> ${escapeHtml(Context.UUID || 'N/A')}`,
    '',
    escapeHtml(Cut(String(Context.Description || 'No additional details were provided.'), 3000)),
  ];

  const Result = await SendToChannel(
    `Telegram ${S.BotToken} ${S.ChatID}`,
    Lines.join('\n'),
    MESSAGE_LIMITS,
    (Alerts) =>
      requestJson({
        Url: `https://api.telegram.org/bot${S.BotToken}/sendMessage`,
        Method: 'POST',
        Timeout: S.Timeout,
        Body: {
          chat_id: S.ChatID,
          text: Alerts.join('\n\n'),
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        },
      })
  );
  if (Result.Success) Logger.info('Telegram bot alert action succeeded');
  return Result;
}

export const Name = 'Telegram Bot';
export const Description = 'Sends a message to a Telegram chat via the Bot API.';
export { ID, Settings, NormalizeSettings, ValidateSettings, Execute };
