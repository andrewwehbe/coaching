import { describe, expect, it } from 'vitest';

import {
  addDaysIso,
  isValidTimeZone,
  todayIsoIn,
  weekStartDateIn,
  weekStartIsoIn,
  zonedMidnight,
} from '../../src/lib/client-time';

const SYD = 'Australia/Sydney';
const BEY = 'Asia/Beirut';

describe('client-time: Sydney vs Beirut week boundaries', () => {
  it('Sunday 12:59 UTC is still Sunday in Sydney (AEDT, UTC+11): old week', () => {
    const at = new Date('2026-12-20T12:59:00Z'); // Sun 23:59 Sydney
    expect(weekStartIsoIn(at, SYD)).toBe('2026-12-14');
    expect(todayIsoIn(at, SYD)).toBe('2026-12-20');
  });

  it('Sunday 13:00 UTC is Monday 00:00 in Sydney: new week', () => {
    const at = new Date('2026-12-20T13:00:00Z');
    expect(weekStartIsoIn(at, SYD)).toBe('2026-12-21');
    expect(todayIsoIn(at, SYD)).toBe('2026-12-21');
    // Beirut (UTC+2) is still Sunday 15:00: old week.
    expect(weekStartIsoIn(at, BEY)).toBe('2026-12-14');
  });

  it('Beirut flips at Sunday 22:00 UTC (Monday 00:00 EET)', () => {
    expect(weekStartIsoIn(new Date('2026-12-20T21:59:00Z'), BEY)).toBe('2026-12-14');
    expect(weekStartIsoIn(new Date('2026-12-20T22:00:00Z'), BEY)).toBe('2026-12-21');
  });

  it("Jason's Monday 07:55 UTC workout stays in the same week under Sydney time", () => {
    expect(weekStartIsoIn(new Date('2026-12-14T07:55:00Z'), SYD)).toBe('2026-12-14');
  });

  it('Sunday-anchored check-in weeks', () => {
    const at = new Date('2026-12-20T13:00:00Z'); // Mon 00:00 Sydney
    expect(weekStartIsoIn(at, SYD, 0)).toBe('2026-12-20');
    expect(weekStartIsoIn(new Date('2026-12-19T13:00:00Z'), SYD, 0)).toBe('2026-12-20'); // Sun 00:00
  });

  it('handles Sydney DST start (first Sunday of October) and end (first Sunday of April)', () => {
    // DST starts Sun 2026-10-04 02:00 local. Monday 2026-10-05 00:00 AEDT = Sun 13:00 UTC.
    expect(weekStartIsoIn(new Date('2026-10-04T12:59:00Z'), SYD)).toBe('2026-09-28');
    expect(weekStartIsoIn(new Date('2026-10-04T13:00:00Z'), SYD)).toBe('2026-10-05');
    expect(zonedMidnight('2026-10-05', SYD).toISOString()).toBe('2026-10-04T13:00:00.000Z');
    // DST ends Sun 2027-04-04 03:00 local. Monday 2027-04-05 00:00 AEST = Sun 14:00 UTC.
    expect(weekStartIsoIn(new Date('2027-04-04T13:59:00Z'), SYD)).toBe('2027-03-29');
    expect(weekStartIsoIn(new Date('2027-04-04T14:00:00Z'), SYD)).toBe('2027-04-05');
    expect(zonedMidnight('2027-04-05', SYD).toISOString()).toBe('2027-04-04T14:00:00.000Z');
  });

  it('weekStartDateIn returns the Monday-midnight instant in the zone', () => {
    expect(weekStartDateIn(new Date('2026-12-22T05:00:00Z'), SYD).toISOString()).toBe(
      '2026-12-20T13:00:00.000Z',
    );
  });

  it('month and year rollover', () => {
    expect(weekStartIsoIn(new Date('2027-01-02T00:00:00Z'), SYD)).toBe('2026-12-28');
    expect(addDaysIso('2026-12-28', 7)).toBe('2027-01-04');
    expect(addDaysIso('2026-03-02', -7)).toBe('2026-02-23');
  });

  it('null or invalid zone falls back to the old server-time behaviour', () => {
    const at = new Date('2026-12-16T10:00:00Z');
    expect(weekStartIsoIn(at, null)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(weekStartIsoIn(at, 'Not/AZone')).toBe(weekStartIsoIn(at, null));
    expect(isValidTimeZone(SYD)).toBe(true);
    expect(isValidTimeZone('Not/AZone')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
    expect(isValidTimeZone(null)).toBe(false);
  });
});
