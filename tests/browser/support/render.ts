import type { ReactElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';

let mounted: Root | undefined;

// Renders a popup component into the test page's real DOM, committed before returning; later
// state changes are awaited with Vitest's polling assertions.
export async function render(element: ReactElement): Promise<HTMLElement> {
  unmount();
  const container = document.createElement('div');
  document.body.replaceChildren(container);
  const root = createRoot(container);
  flushSync(() => root.render(element));
  mounted = root;
  return container;
}

// Closes the popup, running the component's cleanup.
export function unmount(): void {
  mounted?.unmount();
  mounted = undefined;
}
