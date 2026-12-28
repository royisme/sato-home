// The chat's state on the page (k-pageview-1): the thread list, what waits for the owner, and per
// room its lines, whether older ones exist, and the turn the page started (`sentSeq`, `running`,
// `partial`, `failed`). The server is the truth for every line; this store only holds what the page
// has read of it, deduped by `seq`. The loaders read through `api.ts` and drop an answer that a newer
// read of the same thing has overtaken (`docs/web-rules.md`, "Async and races"). (k-mention-1) A send
// that picks several identities answers one after another: the line of each but the last clears the
// partial and the turn runs on; the last one's line ends it. (k-botform-1) The bots list, read at
// load and after every write of a bot or a space's members. (k-webuiledger-1) The rules by which a
// snapshot, a live line and the page's own send meet are `roomLedger.ts`'s: a room's `entry` fences its
// newest read, a live line's tick keeps it from an older snapshot, and a send shows at once under its key
// until its line comes back with that key.
//
// Callers: `App.tsx` builds one store and one loader; `roomStream.ts` writes the stream's
// events. A test builds the store with `createChatStore` and the loader over a fake api.
import { createStore } from "zustand/vanilla";
import type { Attention, BotsList, ChatApi, ChatLine, LinesPage, ThreadSummary } from "./api";
import {
  claimPending,
  decideSnapshotApplication,
  keptLiveAt,
  mergeLines,
  type PendingSend,
  type ReadTicket,
} from "./roomLedger";
import { BUTLER, speakerOf } from "./rows";

/** What the page holds of one room. */
export type Room = {
  /** The lines read so far, in `seq` order, one per seq. */
  lines: ChatLine[];
  /** True when the server has lines before the first one held. */
  older: boolean;
  /** True once the room's first `lines` read has answered. */
  loaded: boolean;
  /** The reason the last read of this room failed, or null. */
  error: string | null;
  /** The seq of the `owner_said` line of the page's last send (the 202), or null. */
  sentSeq: number | null;
  /** True from the 202 (while the stream is open) or a partial until idle, close or reply. */
  running: boolean;
  /** True while this room has an open SSE stream. */
  streamOpen: boolean;
  /** The reply so far of the turn in flight, or null. */
  partial: string | null;
  /** Who is writing the partial (k-mention-1): `butler` or a bot; `butler` when the event names no one. */
  partialSpeaker: string;
  /** The identities the page's last send picked, in order; empty when it picked no one. */
  to: string[];
  /** True when the last `idle` said the reply ended with an error; until the next send. */
  failed: boolean;
  /** How many `idle` events this room has had, so an older timer or 202 can tell it was overtaken. */
  idles: number;
  /** Bumped each time the room is entered (`enter`); a newest read asked under an older one writes nothing. */
  entry: number;
  /** The ledger tick of each seq's last live write; a newest read asked before it keeps that line. */
  liveAt: Record<number, number>;
  /** The page's sends whose line has not come back yet, shown after the lines under their key. */
  pending: PendingSend[];
};

export type Section = "chats" | "bots";

export type ChatState = {
  section: Section;
  sidebarHidden: boolean;
  threads: ThreadSummary[] | null;
  threadsError: string | null;
  attention: Attention | null;
  attentionError: string | null;
  /** The bots, the spaces' members and the choices a bot may name (k-botform-1), or null before the first read. */
  bots: BotsList | null;
  botsError: string | null;
  rooms: Record<string, Room>;
  setSection: (section: Section) => void;
  setSidebarHidden: (hidden: boolean) => void;
  setThreads: (threads: ThreadSummary[]) => void;
  setThreadsError: (reason: string) => void;
  setAttention: (attention: Attention) => void;
  setAttentionError: (reason: string) => void;
  setBots: (bots: BotsList) => void;
  setBotsError: (reason: string) => void;
  /** The room is entered: its fence moves and the ticket a newest read carries is returned. */
  enter: (conv: string) => ReadTicket;
  /**
   * A `lines` read answered: newest replaces (keeping lines that came live after its `ticket`, and
   * nothing at all under an older entry), older prepends, newer appends. True when it wrote.
   */
  pageRead: (conv: string, page: LinesPage, which: "newest" | "older" | "newer", ticket?: ReadTicket) => boolean;
  roomError: (conv: string, reason: string) => void;
  addLine: (conv: string, line: ChatLine) => void;
  setPartial: (conv: string, text: string, speaker?: string) => void;
  streamOpened: (conv: string) => void;
  streamClosed: (conv: string) => void;
  idle: (conv: string, failed: boolean) => void;
  /** Clears a partial that no `agent_said` line replaced, unless a newer idle or a new turn came. */
  expirePartial: (conv: string, idles: number) => void;
  /** A send starts with the identities it picks: `failed` ends. Returns the idle count, which `sent` compares. */
  beginSend: (conv: string, to?: readonly string[], send?: PendingSend) => number;
  /** A send the server refused: its pending row goes. */
  dropSend: (conv: string, sendKey: string) => void;
  /** The 202: the turn runs unless its `idle` already came while the request was answered. */
  sent: (conv: string, seq: number, idles: number) => void;
};

const emptyRoom: Room = {
  lines: [],
  older: false,
  loaded: false,
  error: null,
  sentSeq: null,
  running: false,
  streamOpen: false,
  partial: null,
  partialSpeaker: BUTLER,
  failed: false,
  idles: 0,
  to: [],
  entry: 0,
  liveAt: {},
  pending: [],
};

/** True when `line` is the agent's reply to the page's send, which takes the partial's place. */
const replaces = (room: Room, line: ChatLine): boolean =>
  line.kind === "agent_said" && room.sentSeq !== null && line.seq > room.sentSeq;

/**
 * True when `line` ends the page's turn: a reply by the last identity the send picked, or any reply
 * when it picked fewer than two. A reply by one before the last leaves the turn running.
 */
const ends = (room: Room, line: ChatLine): boolean =>
  replaces(room, line) && (room.to.length < 2 || speakerOf(line.speaker) === room.to.at(-1));

/**
 * What a reply line changes in the room: the end of the turn, or, from one picked before the last,
 * the partial cleared when it is that speaker's (a later speaker's partial stays: the journal's line
 * can come after the next speaker's first piece).
 */
function answeredBy(room: Room, lines: readonly ChatLine[]): Partial<Room> {
  if (lines.some((line) => ends(room, line))) return { partial: null, running: false };
  const cleared = lines.some((line) => replaces(room, line) && speakerOf(line.speaker) === room.partialSpeaker);
  return cleared ? { partial: null } : {};
}

export function createChatStore() {
  return createStore<ChatState>((set, get) => {
    /** The ledger's clock: one tick per read start and per live line. */
    let tick = 0;
    const room = (conv: string): Room => get().rooms[conv] ?? emptyRoom;
    const update = (conv: string, change: (room: Room) => Partial<Room>) =>
      set((state) => {
        const current = state.rooms[conv] ?? emptyRoom;
        return { rooms: { ...state.rooms, [conv]: { ...current, ...change(current) } } };
      });
    return {
      section: "chats",
      sidebarHidden: false,
      threads: null,
      threadsError: null,
      attention: null,
      attentionError: null,
      bots: null,
      botsError: null,
      rooms: {},
      setSection: (section) => set({ section }),
      setSidebarHidden: (sidebarHidden) => set({ sidebarHidden }),
      setThreads: (threads) => set({ threads, threadsError: null }),
      setThreadsError: (reason) => set({ threadsError: reason }),
      setAttention: (attention) => set({ attention, attentionError: null }),
      setAttentionError: (reason) => set({ attentionError: reason }),
      setBots: (bots) => set({ bots, botsError: null }),
      setBotsError: (reason) => set({ botsError: reason }),
      enter: (conv) => {
        const entry = room(conv).entry + 1;
        update(conv, () => ({ entry }));
        return { fence: entry, tick: ++tick };
      },
      pageRead: (conv, page, which, ticket) => {
        const current = room(conv);
        let nextLines = mergeLines(which === "newest" ? [] : current.lines, page.lines);
        if (which === "newest" && ticket !== undefined) {
          const decided = decideSnapshotApplication(current, page.lines, ticket);
          if (!decided.apply) return false;
          nextLines = decided.lines;
        }
        update(conv, () => {
          const base = {
            lines: nextLines,
            error: null,
            liveAt: keptLiveAt(current.liveAt, nextLines),
            pending: claimPending(current.pending, nextLines),
            ...answeredBy(current, nextLines),
          };
          if (which === "newest") return { ...base, older: page.older, loaded: true };
          if (which === "older") return { ...base, older: page.older };
          return base;
        });
        return true;
      },
      roomError: (conv, reason) => update(conv, () => ({ error: reason })),
      addLine: (conv, line) =>
        update(conv, (current) => ({
          lines: mergeLines(current.lines, [line]),
          liveAt: { ...current.liveAt, [line.seq]: ++tick },
          pending: claimPending(current.pending, [line]),
          ...answeredBy(current, [line]),
        })),
      setPartial: (conv, text, speaker) =>
        update(conv, () => ({ partial: text, partialSpeaker: speakerOf(speaker), running: true })),
      streamOpened: (conv) => update(conv, () => ({ streamOpen: true })),
      streamClosed: (conv) => update(conv, () => ({ streamOpen: false, running: false, partial: null })),
      idle: (conv, failed) => update(conv, (current) => ({ running: false, failed, idles: current.idles + 1 })),
      expirePartial: (conv, idles) =>
        update(conv, (current) => (current.idles === idles && !current.running ? { partial: null } : {})),
      beginSend: (conv, to = [], send) => {
        update(conv, (current) => ({
          failed: false,
          to: [...to],
          ...(send === undefined ? {} : { pending: [...current.pending, send] }),
        }));
        return room(conv).idles;
      },
      dropSend: (conv, sendKey) =>
        update(conv, (current) => ({ pending: current.pending.filter((send) => send.sendKey !== sendKey) })),
      sent: (conv, seq, idles) =>
        update(conv, (current) => {
          const answered = current.lines.some((line) => ends({ ...current, sentSeq: seq }, line));
          return { sentSeq: seq, running: current.streamOpen && current.idles === idles && !answered };
        }),
    };
  });
}

export type ChatStore = ReturnType<typeof createChatStore>;

/** The message of a failed read, as the page shows it. */
export const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The chat's reads and writes over one store. Each kind of read carries a generation, and an answer
 * that a newer read of the same kind overtook writes nothing.
 */
export function createChatLoader(store: ChatStore, api: ChatApi) {
  /** The sends this page made, so each send's key is its own (k-webuiledger-1). */
  let sends = 0;
  let listRead = 0;
  let attentionRead = 0;
  let botsRead = 0;
  /** The newest-lines reads and the older-lines reads of each room, counted apart. */
  const roomReads = new Map<string, number>();
  const olderReads = new Map<string, number>();
  const next = (reads: Map<string, number>, conv: string): number => {
    const read = (reads.get(conv) ?? 0) + 1;
    reads.set(conv, read);
    return read;
  };

  return {
    /** Reads the thread list; a failure keeps the last good list and shows its reason. */
    async refreshThreads(): Promise<void> {
      const read = ++listRead;
      try {
        const threads = await api.list();
        if (read === listRead) store.getState().setThreads(threads);
      } catch (error) {
        if (read === listRead) store.getState().setThreadsError(reasonOf(error));
      }
    },
    /** Reads what waits for the owner; a failure keeps the last good answer and shows its reason. */
    async refreshAttention(): Promise<void> {
      const read = ++attentionRead;
      try {
        const attention = await api.attention();
        if (read === attentionRead) store.getState().setAttention(attention);
      } catch (error) {
        if (read === attentionRead) store.getState().setAttentionError(reasonOf(error));
      }
    },
    /** Reads the bots (k-botform-1); a failure keeps the last good list and shows its reason. */
    async refreshBots(): Promise<void> {
      const read = ++botsRead;
      try {
        const bots = await api.listBots();
        if (read === botsRead) store.getState().setBots(bots);
      } catch (error) {
        if (read === botsRead) store.getState().setBotsError(reasonOf(error));
      }
    },
    /** Reads a room's newest lines; true when this answer was written (no newer read overtook it). */
    async openRoom(conv: string): Promise<boolean> {
      const read = next(roomReads, conv);
      next(olderReads, conv); // an older page in flight would join lines this read replaces
      const ticket = store.getState().enter(conv);
      try {
        const page = await api.lines(conv);
        if (roomReads.get(conv) !== read) return false;
        return store.getState().pageRead(conv, page, "newest", ticket);
      } catch (error) {
        if (roomReads.get(conv) === read) store.getState().roomError(conv, reasonOf(error));
        return false;
      }
    },
    /** Reads lines after the newest held seq without discarding earlier loaded history. */
    async refreshLatest(conv: string): Promise<void> {
      const last = store.getState().rooms[conv]?.lines.at(-1);
      if (last === undefined) {
        await this.openRoom(conv);
        return;
      }
      const read = next(roomReads, conv);
      try {
        const page = await api.lines(conv, { after: last.seq });
        if (roomReads.get(conv) === read && page.lines.length > 0) {
          store.getState().pageRead(conv, page, "newer");
        }
      } catch (error) {
        if (roomReads.get(conv) === read) store.getState().roomError(conv, reasonOf(error));
      }
    },
    /** Reads the lines before the first one held. */
    async loadOlder(conv: string): Promise<void> {
      const first = store.getState().rooms[conv]?.lines[0];
      if (first === undefined) return;
      const read = next(olderReads, conv);
      try {
        const page = await api.lines(conv, { before: first.seq });
        if (olderReads.get(conv) === read) store.getState().pageRead(conv, page, "older");
      } catch (error) {
        if (olderReads.get(conv) === read) store.getState().roomError(conv, reasonOf(error));
      }
    },
    /**
     * Sends the owner's words to the identities picked; they show at once under the send's key until its
     * line comes back. Rejects with the server's reason, which the composer shows, and the shown send goes.
     */
    async send(conv: string, text: string, to: readonly string[] = []): Promise<void> {
      const sendKey = `send-${Date.now().toString(36)}-${++sends}`;
      const idles = store.getState().beginSend(conv, to, { sendKey, text: text.trim(), at: Date.now() });
      let seq: number;
      try {
        seq = await api.send(conv, text, to, sendKey);
      } catch (error) {
        store.getState().dropSend(conv, sendKey);
        throw error;
      }
      store.getState().sent(conv, seq, idles);
    },
    /** Stops the room's turn in flight; rejects with the server's reason. */
    stop: (conv: string): Promise<void> => api.stop(conv),
  };
}

export type ChatLoader = ReturnType<typeof createChatLoader>;
