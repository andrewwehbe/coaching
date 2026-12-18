/**
 * Voice logging data shapes, shared by the client sheet, the parse route,
 * the Claude parser and the local fallback parser.
 *
 * A "draft" is what the client is about to log: the parsed sets plus any
 * skips, pain flags and open questions. It travels back to the server on a
 * correction ("no, the last one was 6") so the parser can return an
 * updated draft instead of starting over.
 */

export type Unit = 'kg' | 'lb';

/** One set the voice parser understood. Null weight/reps = not said yet. */
export type DraftSet = {
  exerciseId: string;
  setNumber: number;
  weight: number | null;
  unit: Unit;
  reps: number | null;
  /** Cardio only: minutes. */
  minutes: number | null;
  note: string | null;
};

export type DraftSkip = { exerciseId: string; reason: string };

/** "knee hurt on the last set". setNumber null = the exercise in general. */
export type DraftPain = { exerciseId: string; setNumber: number | null; note: string };

/** Something the parser would rather ask than guess. */
export type DraftQuestion = {
  exerciseId: string | null;
  setNumber: number | null;
  text: string;
};

export type VoiceDraft = {
  sets: DraftSet[];
  skips: DraftSkip[];
  pains: DraftPain[];
  questions: DraftQuestion[];
};

export const EMPTY_DRAFT: VoiceDraft = { sets: [], skips: [], pains: [], questions: [] };

/** A set as the parser sees it: compact, no ids. */
export type CtxSet = { setNumber: number; weight: number | null; unit: Unit | null; reps: number | null; minutes?: number | null };

/** One exercise of the workout, as context for the parser. */
export type VoiceExercise = {
  id: string;
  name: string;
  position: number;
  prescribedSets: number | null;
  repMin: number | null;
  repMax: number | null;
  isCardio: boolean;
  /** The unit this client uses on this exercise (last logged, else default). */
  unit: Unit;
  /** Sets already logged in this workout. */
  logged: CtxSet[];
  /** Last session's sets for this exercise (same day, last completed workout). */
  lastTime: CtxSet[];
  /**
   * Superset group (0043). Two ADJACENT exercises with the same number are
   * run as a pair; anything else is solo.
   */
  supersetGroup?: number | null;
};

export type VoiceContext = {
  exercises: VoiceExercise[];
  currentExerciseId: string;
  /** The set number the client is on for the current exercise. */
  currentSetNumber: number;
};

export type ParseSource = 'claude' | 'local';

export type ParseResult = {
  draft: VoiceDraft;
  source: ParseSource;
};
