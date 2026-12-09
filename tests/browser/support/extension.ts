// The WebExtension API surface Zebgen uses, backed by in-memory storage that tests reset.
type Items = Record<string, unknown>;

function storageArea() {
  let items: Items = {};
  return {
    async get(keys?: null | string | string[] | Items) {
      if (keys === null || keys === undefined) return structuredClone(items);
      const names =
        typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      return Object.fromEntries(
        names.filter((name) => name in items).map((name) => [name, structuredClone(items[name])]),
      );
    },
    async set(values: Items) {
      items = { ...items, ...structuredClone(values) };
    },
    async remove(keys: string | string[]) {
      for (const key of [keys].flat()) delete items[key];
    },
    async clear() {
      items = {};
    },
    onChanged: { addListener() {}, removeListener() {} },
  };
}

const listeners = { addListener() {}, removeListener() {}, hasListener: () => false };

// Background messages are answered by handlers the test registers, keyed by message type.
type Handler = (message: { type: string } & Record<string, unknown>) => unknown;
const handlers = new Map<string, Handler>();
export function onExtensionMessage(type: string, handler: Handler): void {
  handlers.set(type, handler);
}

export const browser = {
  storage: {
    local: storageArea(),
    session: storageArea(),
    onChanged: listeners,
  },
  runtime: {
    id: 'zebgen-test',
    getURL: (path: string) => `chrome-extension://zebgen-test/${path.replace(/^\//, '')}`,
    sendMessage: async (message: { type: string } & Record<string, unknown>) => {
      const handler = handlers.get(message.type);
      if (!handler) throw new Error(`Test did not handle extension message ${message.type}`);
      return handler(message);
    },
    onMessage: listeners,
  },
};

export async function resetExtension(): Promise<void> {
  handlers.clear();
  await browser.storage.local.clear();
  await browser.storage.session.clear();
}
