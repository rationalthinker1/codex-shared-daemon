// What the bridge must remember to rejoin a restarted daemon on the IDE's behalf.
// The daemon restarts itself to install updates, and the IDE treats the end of
// the bridge process as fatal, so the bridge reconnects instead of exiting.

type Id = string | number;
type Params = Record<string, unknown>;
export type Message = { id?: Id; method?: string; params?: unknown; result?: unknown; error?: unknown };

// Thread settings a resume can carry; everything else in thread/start or thread/fork is creation-only.
const resumeKeys = [
  "model", "modelProvider", "serviceTier", "cwd", "approvalPolicy", "approvalsReviewer",
  "sandbox", "config", "baseInstructions", "developerInstructions", "personality",
];
const subscribing = new Set(["thread/start", "thread/resume", "thread/fork"]);
const bridgeIds = "codex-shared-daemon:";
const restartedMessage = "The shared Codex daemon restarted, usually to install an update.";

function parse(text: string): Message | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Message : undefined;
  } catch {
    return undefined;
  }
}

function idKey(id: unknown): string | undefined {
  return typeof id === "string" || typeof id === "number" ? JSON.stringify(id) : undefined;
}

function record(value: unknown): Params {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Params : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export class Session {
  private initialize?: unknown;
  private initialized?: string;
  private sequence = 0;
  // Client requests the daemon has not answered yet.
  private readonly pending = new Map<string, { id: Id; method: string; params: unknown }>();
  // Daemon requests (approvals, user input) the client has not answered yet.
  private serverRequests = new Map<string, { id: Id; threadId?: string }>();
  // Daemon requests from a connection that has since closed: their answers have nowhere to go.
  private readonly stale = new Set<string>();
  private readonly replies = new Map<string, (message: Message) => void>();
  private readonly threads = new Map<string, Params>();
  private readonly turns = new Map<string, Params>();
  private readonly watches = new Map<string, unknown>();

  /** Records a client line. Returns false when it must not be sent to the daemon. */
  fromClient(line: string): boolean {
    const message = parse(line);
    if (!message) return true;
    const key = idKey(message.id);
    if (message.method === undefined) {
      if (key && this.stale.delete(key)) return false;
      if (key) this.serverRequests.delete(key);
      return true;
    }
    if (key === undefined) {
      if (message.method === "initialized") this.initialized = line;
      return true;
    }
    const params = record(message.params);
    if (message.method === "initialize") this.initialize = message.params;
    if (message.method === "thread/unsubscribe" && text(params.threadId)) this.threads.delete(params.threadId as string);
    if (message.method === "fs/unwatch" && text(params.watchId)) this.watches.delete(params.watchId as string);
    this.pending.set(key, { id: message.id as Id, method: message.method, params: message.params });
    return true;
  }

  /** Records a daemon message. Returns false when it answers the bridge rather than the client. */
  fromServer(line: string): boolean {
    const message = parse(line);
    if (!message) return true;
    const key = idKey(message.id);
    const params = record(message.params);
    if (key && message.method === undefined) {
      const reply = this.replies.get(key);
      if (reply) {
        this.replies.delete(key);
        reply(message);
        return false;
      }
      const request = this.pending.get(key);
      this.pending.delete(key);
      if (request && message.result !== undefined) this.answered(request.method, request.params, record(message.result));
    } else if (key && message.method) {
      this.serverRequests.set(key, { id: message.id as Id, threadId: text(params.threadId) });
    } else if (message.method === "turn/started" && text(params.threadId)) {
      this.turns.set(params.threadId as string, record(params.turn));
    } else if (message.method === "turn/completed" && text(params.threadId)) {
      this.turns.delete(params.threadId as string);
    } else if (message.method === "thread/closed" && text(params.threadId)) {
      this.threads.delete(params.threadId as string);
      this.turns.delete(params.threadId as string);
    }
    return true;
  }

  private answered(method: string, params: unknown, result: Params): void {
    const threadId = text(record(result.thread).id);
    if (subscribing.has(method) && threadId) {
      const resume: Params = {};
      for (const name of resumeKeys) {
        const value = record(params)[name];
        if (value !== undefined && value !== null) resume[name] = value;
      }
      this.threads.set(threadId, { ...resume, threadId, excludeTurns: true });
    }
    const watchId = text(record(params).watchId);
    if (method === "fs/watch" && watchId) this.watches.set(watchId, params);
  }

  /**
   * The daemon connection closed. Returns the lines the client needs so nothing waits on the old
   * connection: an error for each unanswered request, and a resolution for each open prompt.
   */
  disconnected(): string[] {
    const lines: string[] = [];
    for (const { id, method } of this.pending.values()) {
      lines.push(JSON.stringify({ id, error: { code: -32603, message: `${restartedMessage} Retry ${method}.` } }));
    }
    this.pending.clear();
    for (const [key, { id, threadId }] of this.serverRequests) {
      this.stale.add(key);
      if (threadId) lines.push(JSON.stringify({ method: "serverRequest/resolved", params: { threadId, requestId: id } }));
    }
    this.serverRequests.clear();
    this.replies.clear();
    return lines;
  }

  /** A bridge-owned request whose reply is consumed instead of reaching the client. */
  request(method: string, params: unknown): { line: string; reply: Promise<Message> } {
    const id = `${bridgeIds}${++this.sequence}`;
    const reply = new Promise<Message>((resolve) => this.replies.set(JSON.stringify(id), resolve));
    return { line: JSON.stringify({ id, method, params }), reply };
  }

  /**
   * Restores the client's view on a new connection: the handshake, then every thread it was
   * following, then file watches. Notifications correct what the client missed while offline.
   */
  async rejoin(
    call: (method: string, params: unknown) => Promise<Message>,
    send: (line: string) => Promise<void>,
    notify: (line: string) => Promise<void>,
  ): Promise<void> {
    if (this.initialize === undefined) return;
    const handshake = await call("initialize", this.initialize);
    if (handshake.error !== undefined) throw new Error("The restarted daemon rejected the saved handshake.");
    if (this.initialized) await send(this.initialized);
    for (const [threadId, params] of [...this.threads]) {
      const reply = await call("thread/resume", params);
      const status = record(record(record(reply.result).thread).status);
      if (reply.error === undefined && text(status.type) === "active") continue;
      const turn = this.turns.get(threadId);
      this.turns.delete(threadId);
      if (turn) {
        const error = { message: `${restartedMessage} This turn stopped.`, codexErrorInfo: null, additionalDetails: null, misalignment: null };
        await notify(JSON.stringify({ method: "turn/completed", params: { threadId, turn: { ...turn, status: "failed", error } } }));
      }
      if (reply.error !== undefined || !text(status.type)) {
        this.threads.delete(threadId);
        await notify(JSON.stringify({ method: "thread/closed", params: { threadId } }));
      } else {
        await notify(JSON.stringify({ method: "thread/status/changed", params: { threadId, status } }));
      }
    }
    for (const [watchId, params] of [...this.watches]) {
      if ((await call("fs/watch", params)).error !== undefined) this.watches.delete(watchId);
    }
  }
}
