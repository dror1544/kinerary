import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { CompanionPanel } from './CompanionPanel';
import { api } from './api';
import { botWho } from './chat-bot-copy';
vi.mock('./api', () => ({ api: vi.fn() }));
vi.mock('./CompanionTasks', () => ({ CompanionTasks: () => <button aria-label="Companion settings" /> }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });
const empty = { connection: null, latest_update: null, messages: [] };
function show(organizer = false, lang: 'en' | 'he' = 'en') {
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><CompanionPanel name="Trip friend" bot={botWho('')} lang={lang} isOrganizer={organizer} /></QueryClientProvider>);
}
it('saves member questions and shows pending state without implying bot delivery', async () => {
  vi.mocked(api).mockResolvedValue(empty);
  show(); await screen.findByText('No group update has been shared here yet.');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Can we start later?' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send to companion' }));
  await screen.findByText('Saved. Waiting for the companion to reply.');
  expect(api).toHaveBeenCalledWith('/api/companion/conversation', { method: 'POST', body: JSON.stringify({ text: 'Can we start later?' }) });
  expect(screen.queryByRole('button', { name: 'Companion settings' })).not.toBeInTheDocument();
  expect(api).not.toHaveBeenCalledWith('/api/companion/connection');
});
it('preserves the draft when saving fails', async () => {
  vi.mocked(api).mockImplementation((_path, init) => init ? Promise.reject(new Error('offline')) : Promise.resolve(empty));
  show(); await screen.findByText('No group update has been shared here yet.');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'My idea' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send to companion' }));
  await screen.findByRole('alert'); expect(screen.getByRole('textbox')).toHaveValue('My idea');
});
it('shows real updates and replies, with organizer-only links and icon settings', async () => {
  vi.mocked(api).mockImplementation(path => Promise.resolve(path.endsWith('/connection') ? { binding_command: '/group KIN-ABCDEFGH', organizer_bot_username: 'Kinerary_bot' } : {
    ...empty, connection: { group_url: 'https://t.me/+trip', bot_username: 'trip_bot' },
    latest_update: { text: 'Meet at nine', created_at: '2026-09-12T09:00:00Z' },
    messages: [{ id: 'q', author: 'bob', text: 'Later?', kind: 'question', created_at: '2026-09-12T09:00:00Z', answered: 1 }, { id: 'r', author: 'companion', text: 'Yes, nine works.', kind: 'reply', reply_to: 'q', created_at: '2026-09-12T09:01:00Z' }],
  }));
  show(true); await screen.findByText('Meet at nine');
  expect(screen.getByText('Yes, nine works.')).toBeInTheDocument();
  expect(screen.queryByText('Waiting for the companion')).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Group link' })).toHaveAttribute('href', 'https://t.me/+trip');
  expect(screen.getByRole('link', { name: 'Private companion chat' })).toHaveAttribute('href', 'https://t.me/Kinerary_bot');
  expect(screen.getByRole('button', { name: 'Companion settings' })).toHaveTextContent('');
  expect(screen.getByRole('button', { name: 'Copy command' })).toBeInTheDocument();
});
it('localizes shared visibility and does not show missing Telegram connections', async () => {
  vi.mocked(api).mockResolvedValue(empty); show(false, 'he');
  await screen.findByText('עדיין לא שותף כאן עדכון מהקבוצה.');
  expect(screen.getByText(/משותפות לכל משתתפי הטיול/)).toBeInTheDocument();
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'קישור לקבוצה' })).toBeDisabled();
  await waitFor(() => expect(screen.getByRole('button', { name: 'שליחה לבוט' })).toBeDisabled());
});

it('shows the shared bot only to organizers without a dedicated trip bot', async () => {
  vi.mocked(api).mockImplementation(path => Promise.resolve(path.endsWith('/connection') ? { binding_command: null, organizer_bot_username: 'Kinerary_bot' } : empty));
  show(true);
  expect(await screen.findByRole('link', { name: 'Private companion chat' })).toHaveAttribute('href', 'https://t.me/Kinerary_bot');
  expect(screen.getByText('/group')).toBeInTheDocument();
  cleanup();
  show(false);
  await screen.findByText('No group update has been shared here yet.');
  expect(screen.queryByRole('link', { name: 'Private companion chat' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Private companion chat' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Copy command' })).not.toBeInTheDocument();
});
