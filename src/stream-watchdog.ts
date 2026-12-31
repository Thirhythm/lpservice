import { pipeline, Transform, type Readable } from "node:stream";

export interface IdleTimeoutOptions {
  timeoutMs: number;
  onTimeout?: () => void;
  createError?: () => Error;
}

export class IdleTimeoutError extends Error {
  constructor(message = "stream idle timeout") {
    super(message);
    this.name = "IdleTimeoutError";
  }
}

export function withIdleTimeout(source: Readable, options: IdleTimeoutOptions): Readable {
  const timeoutMs = options.timeoutMs;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return source;

  const createError = options.createError ?? (() => new IdleTimeoutError());
  let timer: NodeJS.Timeout | undefined;

  function clear(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  function reset(): void {
    clear();
    timer = setTimeout(() => {
      timer = undefined;
      options.onTimeout?.();
      wrapper.destroy(createError());
    }, timeoutMs);
  }

  const wrapper = new Transform({
    transform(chunk, _encoding, callback) {
      reset();
      callback(null, chunk);
    },
    final(callback) {
      clear();
      callback();
    },
    destroy(error, callback) {
      clear();
      callback(error);
    },
  });

  wrapper.once("close", clear);
  wrapper.once("end", clear);
  wrapper.once("error", clear);

  reset();
  pipeline(source, wrapper, () => {
    clear();
  });
  return wrapper;
}
