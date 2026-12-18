/**
 * A program day the client should still see: it has at least one live
 * (not archived) exercise. The coach's "archive_day" suggestion archives a
 * day by archiving every exercise on it and leaves the days row in place,
 * so a day with zero live exercises is an archived day, not a rest day.
 * Client-safe, no imports.
 *
 * Only for lists of the program going forward (Today's day picker, week
 * strip and weekly target). Past workouts and history load by id and must
 * keep working for archived days.
 */
export type DayWithExercises = {
  exercises?: ReadonlyArray<{ archived_at: string | null }> | null;
};

export function hasLiveExercises(day: DayWithExercises): boolean {
  return (day.exercises ?? []).some((e) => e.archived_at == null);
}

export function liveDays<T extends DayWithExercises>(days: ReadonlyArray<T>): T[] {
  return days.filter(hasLiveExercises);
}
