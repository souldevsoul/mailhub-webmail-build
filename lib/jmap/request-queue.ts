/**
 * Keeps one login's JMAP requests under the server's parallel-request ceiling
 * (`maxConcurrentRequests`) and decides which waiting request goes next.
 *
 * A login that reads many shared inboxes asks for folders, counts and lists of
 * all of them at once. Sent flat-out, the server refuses the surplus with a 400,
 * and a list request refused on every replay left the folder just opened empty
 * until the page was reloaded. Waiting here instead means nothing is refused,
 * and the folder on screen does not queue behind the background refreshes.
 */

type MethodCall = readonly [string, Record<string, unknown>, string];

/** `write` changes something, `view` is a message list or message, the rest is `background`. */
export type RequestLane = 'write' | 'view' | 'background';

const READ_METHOD = /\/(get|query|changes|queryChanges)$/;
const MAX_PARALLEL = 8;

/**
 * Half of the ceiling: it counts per user, so a second tab needs room too.
 * A server that names no ceiling only gets the bounded maximum.
 */
export function parallelRequestBudget(serverCeiling: number | undefined): number {
  if (!serverCeiling || serverCeiling < 1) return MAX_PARALLEL;
  return Math.max(1, Math.min(MAX_PARALLEL, Math.floor(serverCeiling / 2)));
}

export function requestLane(methodCalls: ReadonlyArray<MethodCall>): RequestLane {
  if (methodCalls.some(([method]) => !READ_METHOD.test(method))) return 'write';
  return methodCalls.some(([method]) => method === 'Email/get') ? 'view' : 'background';
}

export class RequestQueue {
  private running = 0;
  private waiting: Record<RequestLane, Array<() => void>> = { write: [], view: [], background: [] };

  constructor(private readonly budget: () => number) {}

  /** Run `send` once a slot is free. Settles with whatever `send` does. */
  async run<T>(lane: RequestLane, send: () => Promise<T>): Promise<T> {
    if (this.running >= this.budget()) {
      await new Promise<void>((resolve) => this.waiting[lane].push(resolve));
    }
    this.running++;
    try {
      return await send();
    } finally {
      this.running--;
      this.next()?.();
    }
  }

  /**
   * Writes keep their order (read, then unread). Views go newest first: the
   * last folder the user clicked is the one on screen.
   */
  private next(): (() => void) | undefined {
    return this.waiting.write.shift() ?? this.waiting.view.pop() ?? this.waiting.background.shift();
  }
}
