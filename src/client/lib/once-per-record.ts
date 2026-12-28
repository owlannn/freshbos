import { ApiError, newRequestId } from "./api";

/**
 * Request ids for buttons with no form behind them (Duplicate, Generate Invoice). A record keeps its
 * id until the server answers, so pressing again after a lost answer gets the copy already made;
 * pressing again after an answer makes another one.
 */
export function oncePerRecord() {
  const ids = new Map<string, string>();
  return async <T>(key: string, send: (requestId: string) => Promise<T>): Promise<T> => {
    const id = ids.get(key) ?? newRequestId();
    ids.set(key, id);
    try {
      const result = await send(id);
      ids.delete(key);
      return result;
    } catch (err) {
      if (err instanceof ApiError && err.status < 500) ids.delete(key);
      throw err;
    }
  };
}
