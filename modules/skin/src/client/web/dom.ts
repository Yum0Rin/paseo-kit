/**
 * 极小的 DOM 边界层。Paseo 的客户端类型检查不带 DOM lib，
 * 所以浏览器 API 只在这里以 any 出现，其余模块拿到的都是普通函数。
 */

declare const document: any;
declare const window: any;
declare const MutationObserver: any;
declare const requestAnimationFrame: any;

export const isWeb = () => typeof document !== "undefined";

export function setStyle(id: string, css: string): void {
  if (!isWeb()) return;
  let node = document.getElementById(id);
  if (!node) {
    node = document.createElement("style");
    node.id = id;
    document.head.appendChild(node);
  }
  if (node.textContent !== css) node.textContent = css;
}

export function removeStyle(id: string): void {
  if (!isWeb()) return;
  document.getElementById(id)?.remove();
}

export function ensureNode(id: string, mount: (el: any) => void): any {
  if (!isWeb()) return null;
  let node = document.getElementById(id);
  if (!node) {
    node = document.createElement("div");
    node.id = id;
    node.setAttribute("aria-hidden", "true");
    document.body.appendChild(node);
    mount(node);
  }
  return node;
}

export function removeNode(id: string): void {
  if (!isWeb()) return;
  document.getElementById(id)?.remove();
}

/**
 * 观察布局变化并合并到下一帧。Paseo 会重挂载侧栏和会话区，
 * 锚点必须每次重标，否则换工作区后背景就断了。
 */
export function onLayoutChange(callback: () => void): () => void {
  if (!isWeb()) return () => {};
  let frame: any = null;
  const schedule = () => {
    if (frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      callback();
    });
  };
  const observer = new MutationObserver(schedule);
  observer.observe(document.body, { childList: true, subtree: true });
  schedule();
  return () => {
    observer.disconnect();
    if (frame !== null) {
      try {
        window.cancelAnimationFrame(frame);
      } catch {
        /* 页面已卸载 */
      }
      frame = null;
    }
  };
}

export const queryAll = (selector: string): any[] => {
  if (!isWeb()) return [];
  try {
    return Array.from(document.querySelectorAll(selector));
  } catch {
    return [];
  }
};
