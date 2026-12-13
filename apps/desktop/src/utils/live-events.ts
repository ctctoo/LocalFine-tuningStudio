/**
 * 模块级实时事件桥：system store 收到 WS 事件后转发到这里，
 * 页面级 store 自行订阅，避免所有事件都挤进 system store 的 switch。
 */
type Handler = (event: string, payload: unknown) => void;

const handlers = new Set<Handler>();

export function onLiveEvent(fn: Handler): () => void {
  handlers.add(fn);
  return () => {
    handlers.delete(fn);
  };
}

export function publishLiveEvent(event: string, payload: unknown): void {
  for (const fn of handlers) {
    try {
      fn(event, payload);
    } catch {
      /* 单个订阅者异常不应影响其它订阅者 */
    }
  }
}
