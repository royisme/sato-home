/** How a task began (`ha_tasks.started_via`, s-night-2): the owner's own channel — a spoken
 * `start_task` or a Telegram ask — or the host itself (a reminder grown into a task, the
 * scheduler, one of the agent's own turns). The night rule sends a text for the owner's channels
 * only. */
export type StartedVia = "voice" | "telegram" | "reminder" | "scheduler" | "routine" | "wake" | "dream" | "task" | "input";

/** The turn kinds nobody attends (k-routine-1, k-wake-1, k-taskend-1): a task one of them starts
 * follows the unattended policy — approvals, questions and the time cap answered by policy. */
export const UNATTENDED: readonly StartedVia[] = ["routine", "wake", "dream", "task", "input"];

/** Task lifecycle (architecture section 10). */
export type TaskState =
  | "queued"
  | "starting"
  | "running"
  | "waiting_user"
  | "completed"
  | "failed"
  | "cancelled"
  | "cancel_requested"
  | "recovering"
  | "needs_attention";

/** One spoken reply; the heard offset is what the owner actually heard before an interruption. */
export type Utterance = {
  /** The u32 utterance id from the playback protocol. */
  id: number;
  /** Playback generation; frames of an older generation are dropped. */
  generation: number;
  replyText: string;
  heardChars: number;
};

/** The vocal tone a judge perceived from the audio of an owner message (k-geminidecision-1). */
export type VoiceTone = { label: string; confidence: number };

/**
 * One claimed routine occurrence a notification carries (evo-c1): `revision` is the routine's
 * `plan_revision` just after the claim that fired it, `scheduledAt` the occurrence it was due at,
 * and `sourceConv`/`sourceSeq` where the routine was kept when the space bound it. Delivery
 * re-reads the routine before the turn and skips the row when the revision has moved on.
 */
export type RoutineNotificationMeta = {
  id: string;
  scheduledAt: number;
  revision: number;
  /** The stable space key (`thread:id:<n>`) the routine is bound to; absent for a global routine. */
  sourceConv?: string;
  /** The journal seq of the turn that kept the routine; absent when nothing bound it. */
  sourceSeq?: number;
};

/** One result worth telling the owner; `reach` owns delivery, this is what `announce` speaks. */
export type Notification = {
  id: string;
  taskId: string;
  revision: number;
  /**
   * `reminder` is the one kind no task produced (p-e): its `taskId` is the synthetic
   * `reminder:<reminder id>`, the row merges only with itself, and it is a reminder's own text.
   *
   * `question` is the task's own question (s-ask-2): the owner answers it on the phone, and the
   * voice says that the task asks (s-ask-3). Its `requestId` is the question's request row.
   *
   * `note` and `self_input` are inputs to one of the agent's conversations (k-self-1): a note the
   * agent wrote with `post_note`, and a timer's input to `self`. Neither is shown, spoken or sent.
   */
  kind: "approval_needed" | "question" | "failed" | "completed" | "reminder" | "note" | "self_input" | "finding" | "think";
  /** The pending approval to answer; set for `approval_needed` and `question`, absent otherwise. */
  requestId?: string;
  /** Which timer wrote a `self_input` row (k-self-1); absent on every other kind. `input` is a program's input through the input door (k-input-1). */
  via?: "routine" | "wake" | "dream" | "input";
  /** The tone of the owner's voice that the judge heard (k-geminidecision-1); set on `think` only. */
  tone?: VoiceTone;
  /** The claimed routine occurrence this row tells (evo-c1); set on a routine's `self_input` only. */
  routine?: RoutineNotificationMeta;
  /** Already written for speech: what happened, then what the owner must do. */
  text: string;
};
