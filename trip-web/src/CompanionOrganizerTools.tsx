import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Copy } from 'lucide-react';
import { api } from './api';
import { CompanionTasks } from './CompanionTasks';
import { companionCopy } from './companion-copy';
import type { BotWho } from './chat-bot-copy';

// What "Trip conversation" held that is not the board (docs/specs/sprint-9/x-web-group-chat.md, S10, AC-36): the companion's scheduled
// tasks, the trip's Telegram group link, the private chat with the companion's bot, the command that binds a group, and the latest
// update the companion mirrored from that group. With `web_chat` on the board page is no longer reachable, so these live on the
// organizer's page. Organizer-only by the caller; the routes check it too (`/api/companion/connection` and `/tasks` refuse a member).
//
// The group link and the latest update are read from `GET /api/companion/conversation`, the board's own route, because no other
// route serves them. Retiring that route (AC-37) needs them a new home first.

function TelegramIcon() {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M21.6 3.4 18.2 20c-.3 1.2-1 1.5-2 .9l-5.2-3.8-2.5 2.4c-.3.3-.5.5-1 .5l.4-5.3 9.6-8.7c.4-.4-.1-.6-.6-.3L5 13.2.9 11.9c-1.1-.3-1.1-1.1.2-1.6L20.8 2.7c.9-.3 1.7.2.8.7Z" /></svg>;
}

type Update = { text: string; created_at: string };
type Board = { connection: { group_url: string | null } | null; latest_update: Update | null };

// `bot` is the one the chat uses (App.tsx builds it once); every sentence ABOUT the bot is derived from it at render.
type Notice = '' | 'no-command' | 'copied' | 'copy-failed';
export function CompanionOrganizerTools({ bot, lang, headingId }: { bot: BotWho; lang: 'he' | 'en'; headingId?: string }) {
  const copy = (en: string, he: string) => lang === 'he' ? he : en;
  const words = companionCopy(lang, bot);
  // The notice is held as a KEY and drawn below, so the bot's name in it is read at render and never frozen into a stored string.
  const [notice, setNotice] = useState<Notice>('');
  const board = useQuery({ queryKey: ['companion-conversation'], queryFn: () => api<Board>('/api/companion/conversation'), refetchInterval: 30_000 });
  const connection = useQuery({ queryKey: ['companion-connection'], queryFn: () => api<{ binding_command: string | null; organizer_bot_username: string }>('/api/companion/connection'), refetchInterval: 30_000 });
  const username = connection.data?.organizer_bot_username;
  const privateUrl = username && /^[A-Za-z0-9_]{5,32}$/.test(username) ? `https://t.me/${username}` : null;
  const groupUrl = board.data?.connection?.group_url;
  const update = board.data?.latest_update;
  const privateLabel = words.privateChat;
  const noticeText = (key: Exclude<Notice, ''>) => key === 'no-command' ? words.noCommand
    : key === 'copied' ? copy('Copied. Paste it into the trip’s Telegram group.', 'הועתק. הדביקו בקבוצת הטלגרם של הטיול.') : copy('Could not copy the command. Try again.', 'לא ניתן להעתיק את הפקודה. נסו שוב.');
  const stamp = (value: string) => new Date(value).toLocaleString(lang === 'he' ? 'he-IL' : 'en-GB', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const copyCommand = async () => {
    try {
      // Fetch again so a command that expired while the page was open is not copied.
      const current = await api<{ binding_command: string | null }>('/api/companion/connection');
      if (!current.binding_command) { setNotice('no-command'); return; }
      await navigator.clipboard.writeText(current.binding_command);
      setNotice('copied');
    } catch { setNotice('copy-failed'); }
  };
  return (
    <section className="organizer-tools companion-organizer-tools" aria-labelledby={headingId}>
      <h3 id={headingId}>{words.heading}</h3>
      <CompanionTasks bot={bot} lang={lang} />
      {board.isError && <p role="alert">{copy('Could not load the Telegram group details.', 'לא ניתן לטעון את פרטי קבוצת הטלגרם.')} <button type="button" onClick={() => board.refetch()}>{copy('Try again', 'ניסיון נוסף')}</button></p>}
      <div className="bot-actions">
        {groupUrl
          ? <a className="secondary-action" href={groupUrl} target="_blank" rel="noreferrer"><TelegramIcon />{copy('Group link', 'קישור לקבוצה')}</a>
          : <button type="button" className="secondary-action" disabled><TelegramIcon />{copy('Group link', 'קישור לקבוצה')}</button>}
        {privateUrl
          ? <a className="secondary-action companion-telegram-icon" aria-label={privateLabel} title={privateLabel} href={privateUrl} target="_blank" rel="noreferrer"><TelegramIcon /></a>
          : <button type="button" className="secondary-action companion-telegram-icon" aria-label={privateLabel} title={privateLabel} disabled><TelegramIcon /></button>}
        <button type="button" className="secondary-action" disabled={!connection.data?.binding_command} onClick={copyCommand}><Copy size={17} />{copy('Copy command', 'העתקת פקודה')}</button>
      </div>
      {board.data && !groupUrl && <p>{copy('No Telegram group is connected to this trip yet.', 'עדיין לא מחוברת קבוצת טלגרם לטיול הזה.')}</p>}
      {privateUrl && connection.data && !connection.data.binding_command && <p>{words.groupCommandOpen} <code dir="ltr">/group</code>. {words.groupCommandReturns}</p>}
      {update && <div className="companion-latest"><strong>{copy('Latest group update', 'העדכון האחרון לקבוצה')}</strong><p>{update.text}</p><time dateTime={update.created_at}>{stamp(update.created_at)}</time></div>}
      {notice && <p role="status">{noticeText(notice)}</p>}
    </section>
  );
}
