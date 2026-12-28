// The per-turn stopwatch of s-lat-1: pure, no I/O, its only clock injected. One TurnTimer per user
// turn; `startedAt` is the speech start, `vadEndMs` the epoch the VAD closed the turn, and the three
// stage marks are milliseconds after that VAD end (undefined when the stage never happened).
// Who builds it: voice/turn.ts at each speech start; who reads the rows: timing-store.ts.

/** How a user turn ended; the names are the CHECK list of ha_turn_timings (db/migrations.ts v12). */
export type TurnOutcome = "replied" | "empty" | "consumed" | "cut";

/** One row of ha_turn_timings: the stage columns are ms after the VAD end, if the stage happened. */
export type TurnTiming = {
  /** Epoch ms of the turn's speech start. */
  startedAt: number;
  /** Epoch ms of the VAD's end of turn. */
  vadEndMs: number;
  sttFinalMs?: number;
  llmFirstTokenMs?: number;
  ttsFirstAudioMs?: number;
  outcome: TurnOutcome;
};

/** Marks the stages of one user turn; every mark keeps only its first call. */
export class TurnTimer {
  private readonly startedAt: number;
  private vadEndMs?: number;
  private sttFinalMs?: number;
  private llmFirstTokenMs?: number;
  private ttsFirstAudioMs?: number;
  private spent = false;

  constructor(private readonly now: () => number) {
    this.startedAt = now();
  }

  /** The VAD closed the turn: the stage offsets count from here. */
  vadEnd(): void {
    if (this.vadEndMs === undefined) this.vadEndMs = this.now();
  }

  /** The final transcript arrived (a final without text never reaches this mark). */
  sttFinal(): void {
    if (this.vadEndMs === undefined || this.sttFinalMs !== undefined) return;
    this.sttFinalMs = this.now() - this.vadEndMs;
  }

  /** The first delta of the reply. */
  firstToken(): void {
    if (this.vadEndMs === undefined || this.llmFirstTokenMs !== undefined) return;
    this.llmFirstTokenMs = this.now() - this.vadEndMs;
  }

  /** The first audio chunk of the reply sent to playback. */
  firstAudio(): void {
    if (this.vadEndMs === undefined || this.ttsFirstAudioMs !== undefined) return;
    this.ttsFirstAudioMs = this.now() - this.vadEndMs;
  }

  /** The row, once; a second finish, or one without a VAD end, gives nothing. */
  finish(outcome: TurnOutcome): TurnTiming | undefined {
    if (this.vadEndMs === undefined || this.spent) return undefined;
    this.spent = true;
    return {
      startedAt: this.startedAt,
      vadEndMs: this.vadEndMs,
      sttFinalMs: this.sttFinalMs,
      llmFirstTokenMs: this.llmFirstTokenMs,
      ttsFirstAudioMs: this.ttsFirstAudioMs,
      outcome,
    };
  }
}
