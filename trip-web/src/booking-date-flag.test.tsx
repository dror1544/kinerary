import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { BookingDateFlag } from './App';
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const mount = (props: { flag?: 'outside_trip_dates' | 'plan_item_moved'; isOrganizer: boolean; lang?: 'en' | 'he' }) =>
  render(<QueryClientProvider client={new QueryClient()}><BookingDateFlag id={7} flag={props.flag} isOrganizer={props.isOrganizer} lang={props.lang ?? 'en'} /></QueryClientProvider>);

it('says nothing when the booking has no flag', () => {
  const view = mount({ isOrganizer: true });
  expect(view.container).toBeEmptyDOMElement();
});

it('tells a member, in words, that the trip moved and the reservation no longer fits; a member has no button', () => {
  mount({ flag: 'outside_trip_dates', isOrganizer: false });
  expect(screen.getByRole('status')).toHaveTextContent("The trip's dates changed, and this reservation's own dates no longer fit them.");
  expect(screen.queryByRole('button')).toBeNull();
});

it('names the other reason when only the linked plan day moved', () => {
  mount({ flag: 'plan_item_moved', isOrganizer: false });
  expect(screen.getByRole('status')).toHaveTextContent('the plan day linked to this reservation moved away from its own dates');
});

it('an organizer can confirm it is fine as it is: one POST to the confirm route, and the bookings are read again', async () => {
  const calls: Array<[string, string]> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => { calls.push([init?.method || 'GET', url]); return { ok: true, status: 200, json: async () => ({ ok: true }) }; }));
  mount({ flag: 'outside_trip_dates', isOrganizer: true });
  fireEvent.click(screen.getByRole('button', { name: 'It is fine as it is' }));
  await waitFor(() => expect(calls).toContainEqual(['POST', '/api/bookings/7/date-flag/confirm']));
});

it('reads in Hebrew too', () => {
  mount({ flag: 'outside_trip_dates', isOrganizer: true, lang: 'he' });
  expect(screen.getByRole('status')).toHaveTextContent('תאריכי הטיול השתנו');
  expect(screen.getByRole('button', { name: 'אפשר להשאיר כך' })).toBeInTheDocument();
});
