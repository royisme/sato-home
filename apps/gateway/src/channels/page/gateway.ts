// The gateway: one Bun process on loopback that serves the page and carries its audio over a
// WebSocket (architecture section 4). Up: 20 ms PCM16 16 kHz frames to `Turn.onFrame`, and the JSON
// `client_state`, `playback_ack`, `stop`, `ack`. Down: the framed audio `Playback` produces, the
// announcement's notification ids, plus `stop_playback` and `state`. Every connection gets its own
// Turn, and a disconnect is `onDisconnect`.
//
// It answers only to a page that loaded from it: the Host must be loopback, the WebSocket upgrade
// needs an Origin of the same loopback origin and the token the page was served with, so a page of
// another site cannot reach the microphone or the owner's tasks.

import type { WebSocketHandler } from "bun";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readUiBundle, readUiAsset } from "./ui-bundle";
import { handleApprovalRequest, resultOf } from "./page-answers";
import type { History } from "../../agent/history";
import type { OpenNotes } from "../../agent/open-notes";
import type { PendingRequest, TaskView } from "../../agent/tools";
import type { Notification } from "../../types";
import { loadConfig } from "../../config/store";
import { healthResponse, type HealthReport } from "../../ops/health";
import type { ClientState } from "../../reach/presence";
import type { OralApprovalView } from "../../voice/oral-approval";
import type { PlaybackAck } from "../../voice/playback";
import type { VoiceState } from "../../voice/scheduler";
import { parseClientMessage, type ClientMessage } from "./client-messages";
import { handleArtifactsRequest, isArtifactsPath, type ArtifactsDoor } from "./artifacts";
import { benchRefusal, handleBenchRequest, isBenchPath } from "./bench";
import type { Bench } from "../../ops/bench-run";
import { handleBoardUpdate } from "./board-update-route";
import { handleBotsRequest, type BotsDoor } from "./bots";
import { handleConversationsRequest, type ConversationsDoor } from "./conversations";
import { handleDeviceRequest } from "./device-routes";
import { handleInputRequest } from "./input-routes";
import { handleLibraryRequest, type LibraryDoor } from "./library";
import { handleProvidersRequest, type ProvidersDoor } from "./providers";
import { handleQuestionsRequest, type QuestionsDoor } from "./page-questions";
import { handleTaskStreamRequest, isTaskStreamPath, type TaskStreamDoor } from "./task-stream";
import { handleWorkspaceRequest, isWorkspacePath, type WorkspaceDoor } from "./workspace";
import { handleWorkdeskRequest, isWorkdeskPath, type WorkdeskDoor } from "./workdesk";
import { handleModelsRequest, isModelsPath, type ModelsDoor } from "./models";
import { createPageAuth, type WebAuthConfig } from "./page-auth";
import { removeDoorTokenFile, writeDoorTokenFile } from "../../ops/door-token";
import { startDeviceServer, type DeviceOptions } from "./device-server";
import { pageRoomToken, type LivekitEnv } from "./page-room-token";
import type { DeviceDoor } from "../device/device-door";
import type { InputDoor } from "../../coordinator/input-door";
import type { ChannelCard } from "../channel-tools";
import { toSnapshot } from "./ui-protocol";

/** The page's own host-card facts (k-chan-2, k-lkpage-2), passed to the home card by `run.ts`. */
export function pageCard(present: () => boolean): ChannelCard {
  return {
    name: "Voice web page",
    state: present() ? "open, in its room" : "not open",
    notes: [
      "On the voice page the owner hears a short tone when their words are taken, then your words as you write them, one sentence at a time.",
      "The owner can speak while you speak; your speech then stops where it stood, and the next turn shows the part they heard.",
      "Your turns on the page do not wait for tasks: a task you start runs beside the conversation, and its result comes back to you as an event.",
    ],
  };
}

/** Where `bun run start` listens; loopback only (RULES.md). `run.ts` and the CLI's `device tools|call` import it (k-devctl-1). */
export const SERVER_PORT = 8787;

const page = readFileSync(new URL("./page.html", import.meta.url), "utf8");
const worklet = readFileSync(new URL("./worklet.js", import.meta.url), "utf8");

/** Where the served page finds the token; the same literal in `src/channels/page/page.html` and `apps/webui/index.html`. */
const TOKEN_SLOT = "__TOKEN__";

/** The built web page at `/webui/`, which shares the voice debug page's origin (k-webuiserve-1). */
const WEBUI_DIST = new URL("../../../../webui/dist/", import.meta.url);

/**
 * The token out of a served page: `page.html` keeps it in `const TOKEN = "..."`, the built UI in
 * `window.__HA_TOKEN__`. Tests read it here so they do not care which one the gateway is serving.
 */
export function tokenInPage(html: string): string | undefined {
  return /const TOKEN = "([^"]+)"/.exec(html)?.[1] ?? /__HA_TOKEN__="([^"]+)"/.exec(html)?.[1];
}

/** The `state` message: the page's status view. m1-g fills it from the scheduler, tasks, requests and notifications. */
export type GatewayState = {
  voice: VoiceState;
  tasks: TaskView[];
  /** The approvals waiting for the owner: `ha_requests` when the tasks are real (i15). */
  requests: PendingRequest[];
  notifications: Notification[];
  /** The spoken approval window's phase (s-oral-4); null when no ask is live. */
  oralApproval: OralApprovalView | null;
  /** The Today sheet's rows (s-ui-a): today's approvals and tasks, read per state push. */
  history: History;
  /** OPEN.md's three sections (s-ui-a); null when the file is not there yet. */
  notes: OpenNotes | null;
};

/** What the gateway needs of a Turn; the real one is `Turn`. */
export type TurnLike = {
  onFrame(pcm: Int16Array): void;
  onPlaybackAck(ack: PlaybackAck): void | Promise<void>;
  onDisconnect(): void;
  /** `stop {}` without a task: this connection's reply stops; the session stays (i13, i21). */
  stopReply(): void;
};

/** What the controller's `answer` answered: the gateway turns it into the page's `command_result`. */
export type ApprovalOutcome =
  | "approved"
  | "denied"
  | "refused"
  | { rejected: "expired" | "stale" | "unknown" | "ambiguous" };

export type GatewayOptions = {
  /** 0 asks the kernel for a free port, which the tests use. */
  port: number;
  /**
   * The LAN device listener (s-dev-1, k-boardlink-2), off unless given. It serves only `GET /device/link` with
   * `Authorization: Bearer <token>`; `authenticate` names the paired device or null.
   */
  device?: DeviceOptions;
  /** LiveKit credentials for `GET /voice/token` on the page server (k-lkpage-1). */
  livekit?: LivekitEnv;
  /** The loopback door to the device tools (k-devctl-1), served under `/device/`. */
  deviceDoor?: DeviceDoor;
  /** The loopback door for a program's input to `self` (k-input-1), served at `POST /input`. */
  inputDoor?: InputDoor;
  /** The page's text view of the threads (k-pagechat-1), served under `/api/conversations`. */
  conversations?: ConversationsDoor;
  /** The owner's bot routes (k-botstore-1), served under `/api/bots` and at `/api/members`. */
  bots?: BotsDoor;
  /** The owner's read-only library routes (k-libread-1): routines, memory files and skills. */
  library?: LibraryDoor;
  /** The owner's provider routes (k-provstore-1), served under `/api/providers`. */
  providers?: ProvidersDoor;
  /** The task questions' routes (evo-a2), served under `/api/questions/`. */
  questions?: QuestionsDoor;
  /** A task's read-only tool stream (k-execstream-1), served at `GET /api/tasks/:id/stream`. */
  taskStream?: TaskStreamDoor;
  workspace?: WorkspaceDoor; // A space's files, diff and tasks (k-webui-artifact-1).
  artifacts?: ArtifactsDoor; // Named work across all conversations (k-artifacts-1).
  /** The chat app's read-only search and capability status (k-webui-workdesk-1), under `/api/workdesk/`. */
  workdesk?: WorkdeskDoor;
  models?: ModelsDoor & { bench?: Bench }; // Model settings and the Workbench share the page's model door.
  /** Controlled remote web access & session auth (k-webauth-1); absent keeps open loopback mode. */
  webAuth?: WebAuthConfig;
  /** Optional home directory where `run/door.token` (mode 0600) is persisted while the server runs. */
  doorTokenHome?: string;
  health?(): Promise<HealthReport>;
  /**
   * One Turn per connection; `send` is that page's WebSocket, which its `Playback` writes to.
   */
  createTurn(send: (message: Uint8Array | string) => void): TurnLike;
  /** The payload of the `state` message; the real tasks are a SQLite read, so the gateway awaits it. */
  state(): Promise<GatewayState>;
  /** Where the built chat app is; tests pass a fixture or a missing directory. Defaults to `apps/webui/dist` (k-webuiserve-1). */
  webuiDist?: string | URL;
  /** `client_state`: presence and the applied echo constraints (reach/presence.ts reads it). */
  onClientState(state: ClientState): void;
  /** `ack{notificationId}`: the scheduler (m1-g) owns the ack window, so this only hands it over. */
  onNotificationAck(notificationId: string): void;
  /** `stop{taskId}`: the owner wants this task stopped; the controller's `cancel` is the one path. */
  onStopTask?(taskId: string): void | Promise<void>;
  /** `approval`: the owner's decision on one pending request, with the revision and digest they saw. */
  onApproval?(
    requestId: string,
    decision: "allow" | "deny",
    revision: number,
    digest: string,
  ): Promise<ApprovalOutcome>;
};

/** `sendState()` pushes the status view to every open page, for a change no message from the page caused. */
export type Gateway = {
  port: number;
  devicePort?: number;
  stop(): Promise<void>;
  sendState(): void;
  /** Mints a 10-minute single-use mobile sign-in URL when `web.publicUrl` is set (k-webauth-1). */
  issueWebLink(nextPath?: string): string | undefined;
};

/** PCM16 mono 16 kHz, little-endian on the wire (the worklet writes an Int16Array). */
function pcm16(bytes: Uint8Array): Int16Array {
  const samples = new Int16Array(bytes.byteLength >> 1);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true);
  return samples;
}

/** How many command ids one session remembers: a retry inside the window is `duplicate`. */
const COMMAND_MEMORY = 200;

/** One open page: its sink, its own snapshot session and sequence, and its pushes in order. */
type Page = {
  send(data: Uint8Array | string): void;
  /** The snapshot's `sessionId`: one per connection, since a new socket is a new voice session. */
  sessionId: string;
  /** Grows by 1 per state+snapshot push, in the order the page receives them. */
  seq: number;
  /** Pushes are serialized on this chain, so a slow `state()` cannot reorder two snapshots. */
  pending: Promise<void>;
  /** The commandIds already answered on this session (bounded, oldest dropped first). */
  commands: Set<string>;
  commandOrder: string[];
};

export function startGateway(options: GatewayOptions): Gateway {
  // One token per process, handed to the page in its HTML and asked for on the upgrade. It stops a
  // page of another site from opening the socket even if it guesses the loopback port.
  const token = randomUUID();
  const auth = createPageAuth(token, options.webAuth);
  if (options.doorTokenHome !== undefined) {
    writeDoorTokenFile(token, options.doorTokenHome);
  }
  const webui = readUiBundle(options.webuiDist ?? WEBUI_DIST);
  const turns = new WeakMap<object, TurnLike>();
  /** The page behind each socket, for its command memory and its own snapshot sequence. */
  const openPages = new WeakMap<object, Page>();
  /** The open pages, for a state push the page did not ask for. */
  const pages = new Set<Page>();

  /** Every page WebSocket carries no extra upgrade data. */
  type PageSocket = Record<string, never>;
  const websocket: WebSocketHandler<PageSocket> = {
    open(ws) {
      const page: Page = {
        send: (message) => ws.send(message),
        sessionId: randomUUID(),
        seq: 0,
        pending: Promise.resolve(),
        commands: new Set(),
        commandOrder: [],
      };
      const turn = options.createTurn(page.send);
      turns.set(ws, turn);
      openPages.set(ws, page);
      pages.add(page);
      pushState(page);
    },
    message(ws, message) {
      const turn = turns.get(ws);
      const page = openPages.get(ws);
      // The Turn was dropped (the server ended the session): this socket reaches nothing.
      if (turn === undefined || page === undefined) return;
      if (typeof message !== "string") {
        turn.onFrame(pcm16(message));
        return;
      }
      const payload = parseClientMessage(message);
      // Not one of the five messages: this socket is closed, the server and the other sockets go on.
      if (payload === null) {
        ws.close(1008, "bad message");
        return;
      }
      switch (payload.type) {
        case "client_state":
          options.onClientState({
            visible: payload.visible,
            audioContextState: payload.audioContextState,
            aec: payload.aec,
          });
          break;
        case "playback_ack":
          void turn.onPlaybackAck({
            generation: payload.generation,
            utteranceId: payload.utteranceId,
            playedMs: payload.playedMs,
          });
          // An ack arrives every 100 ms and changes nothing the status view shows: no state push.
          return;
        case "approval":
          // The answer is awaited (the controller writes a row); the reply is its own message.
          void handleApproval(page, payload);
          return;
        case "stop":
          // With a task the owner stops the task; without one only the spoken reply (i21).
          if (payload.taskId !== undefined && payload.taskId !== "") {
            // The cancel writes a row, so its snapshot is pushed after it, not before it.
            void handleStopTask(page, payload.taskId);
            return;
          }
          turn.stopReply();
          break;
        case "ack":
          options.onNotificationAck(payload.notificationId);
          break;
      }
      pushState(page);
    },
    close(ws) {
      const page = openPages.get(ws);
      if (page !== undefined) pages.delete(page);
      turns.get(ws)?.onDisconnect();
    },
  };

  const [primaryHost = "127.0.0.1", extraHost] = auth.listenHosts();
  const handleFetch = (request: Request, serve: Bun.Server<PageSocket>) => {
      // The server is listening by the time a request arrives, so the port and peer IP are known.
      const port = serve.port!;
      const peerIp = auth.resolvePeerIp(request, serve);
      if (!auth.hostAllowed(request.headers.get("host"), port)) return new Response("host not allowed", { status: 403, headers: { "cache-control": "no-store" } });
      const url = new URL(request.url);
      const artifactRoute = isArtifactsPath(url.pathname);
      const benchRoute = isBenchPath(url.pathname);
      const forbidden = (reason: string) => benchRoute ? benchRefusal(reason, 403) : new Response(reason, { status: 403, ...(artifactRoute ? { headers: { "cache-control": "no-store" } } : {}) });
      if (request.method === "GET" && url.pathname === "/healthz" && options.health !== undefined) {
        if (!auth.canReadHealth(request, peerIp)) return new Response("session required", { status: 401 });
        return options.health().then(healthResponse);
      }
      const authHandled = auth.handleAuthRoute(request, url, port, peerIp);
      if (authHandled !== undefined) return authHandled;
      // The persisted config (s-role-1): model names only — gated when remote auth is active.
      if (request.method === "GET" && url.pathname === "/api/config") {
        if (auth.authRequired() && !auth.authorizeProtected(request, url, port, peerIp)) {
          return new Response("token required", { status: 403 });
        }
        return Response.json(loadConfig().config, { headers: { "cache-control": "no-store" } });
      }
      if (request.method === "GET" && url.pathname === "/voice/token") {
        if (!auth.authorizeProtected(request, url, port, peerIp)) return new Response("token required", { status: 403 });
        const origin = request.headers.get("origin");
        if (origin !== null && !auth.originAllowed(origin, port)) {
          return new Response("origin not allowed", { status: 403 });
        }
        return pageRoomToken(options.livekit ?? {});
      }
      // The owner's HTTP doors share the page token and Origin checks. Conversations and provider probes can lift the idle timeout.
      const botRoute = url.pathname === "/api/bots" || url.pathname.startsWith("/api/bots/") || url.pathname === "/api/members"
        || url.pathname === "/api/space-model" || url.pathname === "/api/main-model";
      const libraryRoute = url.pathname === "/api/routines"
        || url.pathname === "/api/memory" || url.pathname.startsWith("/api/memory/")
        || url.pathname === "/api/skills" || url.pathname.startsWith("/api/skills/");
      const providerRoute = url.pathname === "/api/providers" || url.pathname.startsWith("/api/providers/");
      const questionRoute = url.pathname.startsWith("/api/questions/");
      const taskRoute = isTaskStreamPath(url.pathname) || isWorkspacePath(url.pathname) || isWorkdeskPath(url.pathname) || isModelsPath(url.pathname); // k-execstream-1, k-webui-artifact-1, k-webui-workdesk-1.
      if (url.pathname.startsWith("/device/") || url.pathname === "/board/update" || url.pathname === "/input"
        || url.pathname.startsWith("/api/conversations") || questionRoute || taskRoute || botRoute || libraryRoute || providerRoute || artifactRoute || benchRoute) {
        if (!auth.authorizeProtected(request, url, port, peerIp)) return forbidden("token required");
        const origin = request.headers.get("origin");
        if (origin !== null && !auth.originAllowed(origin, port)) return forbidden("origin not allowed");
        if (artifactRoute) return handleArtifactsRequest(request, url, options.artifacts);
        if (benchRoute) return handleBenchRequest(request, url, options.models?.bench);
        if (request.method === "POST" && url.pathname === "/api/conversations/approval") {
          return handleApprovalRequest(request, options.onApproval).then((response) => {
            for (const page of pages) pushState(page);
            return response;
          });
        }
        if (url.pathname.startsWith("/api/conversations")) return handleConversationsRequest(request, url, options.conversations, (r) => serve.timeout(r, 0));
        if (questionRoute) return handleQuestionsRequest(request, url, options.questions);
        if (isWorkspacePath(url.pathname)) return handleWorkspaceRequest(request, url, options.workspace);
        if (isWorkdeskPath(url.pathname)) return handleWorkdeskRequest(request, url, options.workdesk);
        if (isModelsPath(url.pathname)) return handleModelsRequest(request, url, options.models);
        if (taskRoute) return handleTaskStreamRequest(request, url, options.taskStream);
        if (botRoute) return handleBotsRequest(request, url, options.bots);
        if (libraryRoute) return handleLibraryRequest(request, url, options.library);
        if (providerRoute) return handleProvidersRequest(request, url, options.providers, (r) => serve.timeout(r, 0));
        if (url.pathname === "/input") return handleInputRequest(request, options.inputDoor);
        if (url.pathname === "/board/update") return handleBoardUpdate(request, serve, deviceServer?.update);
        return handleDeviceRequest(request, options.deviceDoor);
      }
      if (url.pathname === "/ws") {
        if (!auth.authorizeProtected(request, url, port, peerIp)) return new Response("token required", { status: 403 });
        if (!auth.originAllowed(request.headers.get("origin"), port)) {
          return new Response("origin not allowed", { status: 403 });
        }
        if (serve.upgrade(request, { data: {} })) return;
        return new Response("websocket upgrade failed", { status: 400 });
      }
      if (url.pathname === "/worklet.js") {
        return new Response(worklet, { headers: { "content-type": "application/javascript" } });
      }
      const { pathname, search } = url;
      let target: string | undefined;
      if (pathname === "/") target = webui === null ? "/voice/" : "/webui/";
      if (request.method === "GET" || request.method === "HEAD") {
        if (pathname === "/webui" || pathname === "/voice") target = `${pathname}/`;
        // Keep old /chat/ bookmarks and assets working, with no fragment so the browser keeps its room hash.
        if (pathname === "/chat") target = "/webui/";
        if (pathname.startsWith("/chat/")) target = `/webui${pathname.slice("/chat".length)}`;
      }
      if (target !== undefined) return new Response(null, { status: 302, headers: { location: target + search, "cache-control": "no-store" } });
      if (pathname === "/voice/" || (request.method === "GET" && pathname === "/webui/")) {
        const html = pathname === "/voice/" ? page : webui?.indexHtml;
        if (html === undefined) return new Response("chat app not built: bun run webui:build", { status: 404 });
        const pageTok = auth.pageTokenOrLogin(request, url);
        if (pageTok instanceof Response) return pageTok;
        return new Response(html.replaceAll(TOKEN_SLOT, pageTok), {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
      if (request.method === "GET" && webui !== null && pathname.startsWith("/webui/assets/")) {
        return readUiAsset(webui.assetsDir, pathname.slice("/webui".length)) ?? new Response("not found", { status: 404 });
      }
      return new Response("not found", { status: 404 });
  };
  const server = Bun.serve({ port: options.port, hostname: primaryHost, fetch: handleFetch, websocket });
  let extraServer: ReturnType<typeof Bun.serve<PageSocket>> | undefined;
  if (extraHost !== undefined) {
    try {
      extraServer = Bun.serve({ port: server.port!, hostname: extraHost, fetch: handleFetch, websocket });
    } catch {
      auth.demoteToLoopback("tailscale_bind_failed");
    }
  }

  /** The `state` push, then the snapshot of the same read; `seq` follows the order the page sees. */
  function pushState(page: Page) {
    page.pending = page.pending
      .then(async () => {
        const state = await options.state();
        // `state()` may have answered after the page went away: nothing is sent to a dead socket.
        if (!pages.has(page)) return;
        page.seq += 1;
        const snapshot = toSnapshot(state, {
          sessionId: page.sessionId,
          seq: page.seq,
        });
        page.send(JSON.stringify({ type: "state", ...state }));
        page.send(JSON.stringify(snapshot));
      })
      .catch(() => {});
  }

  /** `stop{taskId}`: the controller cancels, then the page gets the task's new state. */
  async function handleStopTask(page: Page, taskId: string) {
    try {
      await options.onStopTask?.(taskId);
    } catch {
      // A cancel the controller refused changes nothing; the snapshot below still tells the page.
    }
    pushState(page);
  }

  /**
   * One `approval` command: idempotent by `commandId` (a retry after a lost reply is `duplicate`),
   * then the controller's `answer` with the revision and digest the owner was shown.
   */
  async function handleApproval(page: Page, payload: Extract<ClientMessage, { type: "approval" }>) {
    const commandId = payload.commandId;
    if (page.commands.has(commandId)) {
      page.send(JSON.stringify({ type: "command_result", commandId, result: "duplicate" }));
      return;
    }
    page.commands.add(commandId);
    page.commandOrder.push(commandId);
    if (page.commandOrder.length > COMMAND_MEMORY) page.commands.delete(page.commandOrder.shift()!);

    const requestId = payload.approvalId;
    const allowed = payload.decision === "approve";
    const revision = payload.revision;
    const digest = payload.digest;
    let result: "applied" | "stale" | "expired" = "stale";
    if (options.onApproval !== undefined) {
      try {
        const outcome = await options.onApproval(requestId, allowed ? "allow" : "deny", revision, digest);
        result = resultOf(outcome);
      } catch {
        // An unexpected failure answered nothing; the page re-reads the snapshot it gets below.
        result = "stale";
      }
    }
    page.send(JSON.stringify({ type: "command_result", commandId, result }));
    pushState(page);
  }

  const deviceServer = options.device === undefined ? undefined : startDeviceServer(options.device);

  return {
    port: server.port!,
    ...(deviceServer === undefined ? {} : { devicePort: deviceServer.port! }),
    stop: async () => {
      if (options.doorTokenHome !== undefined) removeDoorTokenFile(token, options.doorTokenHome);
      void extraServer?.stop(true);
      void server.stop(true);
      await deviceServer?.stop(true);
    },
    sendState: () => {
      for (const page of pages) pushState(page);
    },
    issueWebLink: (nextPath) => auth.issueMagicUrl(nextPath),
  };
}
