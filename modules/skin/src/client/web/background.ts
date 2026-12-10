/**
 * 背景层。Paseo 没有全局背景接口，这里走的是背景插件验证过的路子：
 * 在 document 里插一层固定图层，把宿主布局表面刷成透明，再用一层半透明蒙版压住，
 * 让图片透出来但文字仍然可读。只跑在桌面和 Web（Platform.OS === "web"）。
 */
import type { SkinValues } from "../../shared/settings";
import { ensureNode, isWeb, onLayoutChange, queryAll, removeNode, setStyle } from "./dom";

const LAYER_ID = "paseo-skin-bg";
const TINT_ID = "paseo-skin-tint";
const CSS_ID = "paseo-skin-bg-css";
const MARK = "data-paseo-skin-surface";

/** 0.15.4 里逐个核对过存在的锚点；宿主改版时这里是唯一需要维护的地方。 */
const ANCHORS = [
  '[data-testid="sidebar-project-workspace-list-scroll"]',
  '[data-testid="sidebar-footer"]',
  '[data-testid="workspace-explorer-sidebar"]',
  '[data-testid="workspace-tabs-row"]',
  '[data-testid="files-pane-header"]',
  '[data-testid="file-explorer-tree-scroll"]',
  '[data-testid="files-empty-area"]',
  '[data-testid="changes-tree-panel"]',
  '[data-testid="changes-repository-header"]',
  '[data-testid="changes-header"]',
  '[data-testid^="workspace-pane-"]',
  '[data-testid="workspace-header-title"]',
  '[data-testid="composer-dock-header"]',
  '[data-testid="agent-chat-scroll"]',
  '[data-testid="message-input-root"]',
  '[data-testid="agent-loading"]',
  '[data-testid="agent-load-error"]',
  '[data-testid="agent-not-found"]',
].join(",");

const SHELL_CSS = `
html, body, #root, #__next { background: transparent !important; }
`;

let stopObserver: (() => void) | null = null;
let marked: any[] = [];

/** 回执：这一帧到底改到了几个布局区域。为 0 说明宿主改版、锚点失效。 */
let status = { active: false, surfaces: 0 };

export function backgroundStatus(): { active: boolean; surfaces: number } {
  return status;
}

function clearMarks(): void {
  for (const el of marked) {
    try {
      el.removeAttribute(MARK);
      el.style.removeProperty("background-color");
      el.style.removeProperty("background-image");
    } catch {
      /* 节点已被宿主移除 */
    }
  }
  marked = [];
}

/**
 * 沿锚点向上标记 4 层。只动容器不动行，否则侧栏的 hover 底色会被一起吃掉。
 */
function markSurfaces(): void {
  const roots = new Set<any>();
  for (const node of queryAll(ANCHORS)) {
    roots.add(node);
    let parent = node.parentElement;
    for (let depth = 0; parent && depth < 4; depth++) {
      roots.add(parent);
      parent = parent.parentElement;
    }
  }
  for (const el of roots) {
    if (el.getAttribute(MARK) === "1") continue;
    try {
      el.setAttribute(MARK, "1");
      el.style.setProperty("background-color", "transparent", "important");
      el.style.setProperty("background-image", "none", "important");
      marked.push(el);
    } catch {
      /* 只读节点跳过 */
    }
  }
  status = { active: true, surfaces: marked.length };
}

export function applyBackground(settings: SkinValues | null, tint: string, imageUri?: string): void {
  stopObserver?.();
  stopObserver = null;

  if (!isWeb() || !settings?.backgroundEnabled || !(imageUri || settings.imageSource).trim()) {
    clearMarks();
    removeNode(LAYER_ID);
    removeNode(TINT_ID);
    removeNode(CSS_ID);
    status = { active: false, surfaces: 0 };
    return;
  }

  const source = (imageUri || settings.imageSource).trim();
  const layer = ensureNode(LAYER_ID, (el) => {
    el.style.position = "fixed";
    el.style.inset = "0";
    el.style.zIndex = "-1";
    el.style.pointerEvents = "none";
    el.style.backgroundPosition = "center";
  });
  if (!layer) return;

  // 本地路径由 daemon 转成 data URI 后传进来，URL 直接当背景图用。
  layer.style.backgroundImage = `url("${source.replace(/"/g, "%22")}")`;
  layer.style.backgroundSize = settings.fit === "repeat" ? "auto" : settings.fit;
  layer.style.backgroundRepeat = settings.fit === "repeat" ? "repeat" : "no-repeat";
  layer.style.opacity = String(settings.imageOpacity);
  layer.style.filter = settings.blur > 0 ? `blur(${settings.blur}px)` : "none";
  // 模糊会把边缘吃掉，放大一点补回来。
  layer.style.transform = settings.blur > 0 ? `scale(${(1 + settings.blur / 60).toFixed(3)})` : "none";

  const tintNode = ensureNode(TINT_ID, (el) => {
    el.style.position = "fixed";
    el.style.inset = "0";
    el.style.zIndex = "-1";
    el.style.pointerEvents = "none";
  });
  if (tintNode) {
    tintNode.style.background = tint;
    const glass = settings.glassBlur > 0 ? `blur(${settings.glassBlur}px)` : "none";
    tintNode.style.backdropFilter = glass;
    tintNode.style.webkitBackdropFilter = glass;
  }

  setStyle(CSS_ID, SHELL_CSS);
  markSurfaces();
  stopObserver = onLayoutChange(markSurfaces);
}

export function disposeBackground(): void {
  stopObserver?.();
  stopObserver = null;
  clearMarks();
  removeNode(LAYER_ID);
  removeNode(TINT_ID);
  removeNode(CSS_ID);
}
