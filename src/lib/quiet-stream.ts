import type { Readable } from "node:stream";

/**
 * A web stream whose controller goes quiet once the stream is done
 * (AFK-4557). A ReadableStream's controller throws ERR_INVALID_STATE on an
 * `enqueue` or `close` once the stream is cancelled, closed or errored (its
 * `error` never throws, on Node 24), and a source fed
 * from a socket's or a child's events calls them from a listener, where the
 * throw is uncaught: Next logs `⨯ uncaughtException`, and whatever the
 * listener was about to do next never happens. So every call through a
 * {@link Sink} after the stream is cancelled, closed or errored does nothing.
 */
export interface Sink {
  /** Queue a chunk; true while the reader still wants more (the queue is under its mark). */
  enqueue(chunk: Uint8Array): boolean;
  close(): void;
  error(e: unknown): void;
  /** False once the stream is cancelled, closed or errored. */
  readonly open: boolean;
}

export interface QuietSource {
  start(sink: Sink): void;
  pull?(): void;
  /** Called once, when the reader cancels: stop the source and let go of it. */
  cancel(reason: unknown): void;
}

export function quietStream(source: QuietSource, strategy?: QueuingStrategy<Uint8Array>): ReadableStream<Uint8Array> {
  let open = true;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const sink: Sink = {
    enqueue(chunk) {
      if (!open) return false;
      controller.enqueue(chunk);
      return (controller.desiredSize ?? 1) > 0;
    },
    close() {
      if (!open) return;
      open = false;
      controller.close();
    },
    error(e) {
      if (!open) return;
      open = false;
      controller.error(e);
    },
    get open() {
      return open;
    },
  };
  return new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller = c;
        source.start(sink);
      },
      pull() {
        if (open) source.pull?.();
      },
      cancel(reason) {
        if (!open) return;
        open = false;
        source.cancel(reason);
      },
    },
    strategy,
  );
}

/**
 * A Node stream as a web stream, read only as fast as the reader takes it:
 * `out` is paused once the queue passes its mark and resumed on the reader's
 * next pull. `first` goes out ahead of `out`'s own bytes. Cancelled, the
 * stream takes its listeners off `out`, destroys it, so nothing is left
 * waiting on an `end` a paused stream would never emit, and calls `cancel`.
 */
export function streamOf(
  out: Readable,
  { first, highWaterMark, cancel }: { first?: Uint8Array; highWaterMark?: number; cancel?: (reason: unknown) => void } = {},
): ReadableStream<Uint8Array> {
  const listeners: [string, Parameters<Readable["on"]>[1]][] = [];
  const on = (event: string, fn: Parameters<Readable["on"]>[1]) => {
    listeners.push([event, fn]);
    out.on(event, fn);
  };
  const detach = () => {
    for (const [event, fn] of listeners) out.off(event, fn);
    // An error after this has nobody to tell, and must not throw.
    out.on("error", () => {});
  };
  return quietStream(
    {
      start(sink) {
        if (first && first.length > 0) sink.enqueue(first);
        on("data", (chunk: Buffer) => {
          if (!sink.enqueue(new Uint8Array(chunk))) out.pause();
        });
        on("end", () => {
          detach();
          sink.close();
        });
        on("error", (e: Error) => {
          detach();
          sink.error(e);
        });
        out.resume();
      },
      pull() {
        out.resume();
      },
      cancel(reason) {
        detach();
        out.destroy();
        cancel?.(reason);
      },
    },
    highWaterMark === undefined ? undefined : { highWaterMark, size: (chunk) => chunk.byteLength },
  );
}
