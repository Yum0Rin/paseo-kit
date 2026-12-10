import { Platform } from "react-native";

export interface WebKeyboardEvent {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly repeat: boolean;
  readonly defaultPrevented: boolean;
  readonly target: unknown;
  preventDefault(): void;
}

interface WebEventLike {
  readonly target?: unknown;
  readonly isComposing?: boolean;
}

interface WebDocumentLike {
  addEventListener(type: string, listener: (event: WebEventLike) => void): void;
  removeEventListener(type: string, listener: (event: WebEventLike) => void): void;
  dispatchEvent(event: unknown): boolean;
}

function webDocument(): WebDocumentLike | null {
  if (Platform.OS !== "web") return null;
  return (globalThis as unknown as { document?: WebDocumentLike }).document ?? null;
}

function editableTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const value = target as { tagName?: unknown; isContentEditable?: unknown; contentEditable?: unknown };
  const tag = typeof value.tagName === "string" ? value.tagName.toLowerCase() : "";
  return tag === "input" || tag === "textarea" || tag === "select" || value.isContentEditable === true || value.contentEditable === "true";
}

export function onWebKeydown(handler: (event: WebKeyboardEvent) => void): () => void {
  const target = webDocument();
  if (!target) return () => {};
  const listener = (raw: WebEventLike) => {
    const event = raw as WebKeyboardEvent;
    if (event.defaultPrevented || raw.isComposing || event.repeat || editableTarget(raw.target)) return;
    handler(event);
  };
  target.addEventListener("keydown", listener);
  return () => target.removeEventListener("keydown", listener);
}

export function emitPluginEvent(name: string, detail?: unknown): void {
  const target = webDocument();
  if (!target) return;
  const host = globalThis as unknown as { CustomEvent?: new (type: string, init?: { detail?: unknown }) => unknown };
  if (!host.CustomEvent) return;
  target.dispatchEvent(new host.CustomEvent(name, { detail }));
}

export function onPluginEvent(name: string, handler: (detail?: unknown) => void): () => void {
  const target = webDocument();
  if (!target) return () => {};
  const listener = (event: WebEventLike & { detail?: unknown }) => handler(event.detail);
  target.addEventListener(name, listener);
  return () => target.removeEventListener(name, listener);
}
