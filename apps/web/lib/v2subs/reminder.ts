// The local reminder (SUBS 1.4, S12): a notification scheduled on the device for the slot at which
// the last month set aside begins, cancelled by a session, with no network request.
export interface Reminder {
  schedule(sid: string, atSlot: number): void;
  cancelAll(): void;
}

export interface Clock {
  slotNow(): number;
  slotMs: number;
}

/** browser reminder: a timer and the Notification API; nothing leaves the device */
export function localReminder(clock: Clock, notify: (title: string) => void): Reminder & { pending(): number } {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  return {
    schedule(sid, atSlot) {
      const prev = timers.get(sid);
      if (prev) clearTimeout(prev);
      const ms = Math.max(0, (atSlot - clock.slotNow()) * clock.slotMs);
      // setTimeout caps near 24.8 days; a session re-schedules long before that matters
      timers.set(sid, setTimeout(() => notify('subscription-reserve-ending'), Math.min(ms, 2 ** 31 - 1)));
    },
    cancelAll() {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
    pending: () => timers.size,
  };
}
