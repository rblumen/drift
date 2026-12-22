import { describe, expect, it } from 'vitest';
import { isTradingDay, isWeekend, marketHolidays } from './marketCalendar';

// Published NYSE holiday calendars.
const NYSE: Record<number, string[]> = {
  2024: ['2024-01-01', '2024-01-15', '2024-02-19', '2024-03-29', '2024-05-27', '2024-06-19', '2024-07-04', '2024-09-02', '2024-11-28', '2024-12-25'],
  2025: ['2025-01-01', '2025-01-20', '2025-02-17', '2025-04-18', '2025-05-26', '2025-06-19', '2025-07-04', '2025-09-01', '2025-11-27', '2025-12-25'],
  2026: ['2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25'],
  2027: ['2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24'],
};

describe('market calendar', () => {
  it.each(Object.entries(NYSE))('matches the NYSE holidays for %s', (year, days) => {
    expect([...marketHolidays(Number(year))].sort()).toEqual([...days].sort());
  });

  it('moves fixed-date holidays off weekends, except New Year on a Saturday', () => {
    expect(marketHolidays(2026).has('2026-07-03')).toBe(true);   // July 4 is a Saturday
    expect(marketHolidays(2027).has('2027-12-24')).toBe(true);   // Christmas is a Saturday
    expect(marketHolidays(2023).has('2023-01-02')).toBe(true);   // New Year is a Sunday
    expect(marketHolidays(2022).has('2021-12-31')).toBe(false);  // New Year 2022 is a Saturday: Dec 31 trades
    expect(isTradingDay('2021-12-31')).toBe(true);
  });

  it('Juneteenth only from 2022', () => {
    expect([...marketHolidays(2021)].some(d => d.endsWith('-06-18') || d.endsWith('-06-19'))).toBe(false);
    expect(marketHolidays(2022).has('2022-06-20')).toBe(true);   // a Sunday, so Monday
  });

  it('weekends and holidays are closed; early-close days and ordinary weekdays trade', () => {
    expect(isTradingDay('2026-12-25')).toBe(false);
    expect(isTradingDay('2026-12-26')).toBe(false);
    expect(isWeekend('2026-12-26')).toBe(true);
    expect(isTradingDay('2026-12-24')).toBe(true);   // early close
    expect(isTradingDay('2026-11-27')).toBe(true);   // day after Thanksgiving, early close
    expect(isTradingDay('2026-12-22')).toBe(true);
    expect(isTradingDay('2027-03-26')).toBe(false);  // Good Friday
  });

  it('every holiday it lists is a weekday', () => {
    for (let y = 2000; y <= 2060; y++) for (const d of marketHolidays(y)) expect(isWeekend(d)).toBe(false);
  });
});
