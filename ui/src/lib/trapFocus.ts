const FOCUSABLE = "button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])";

function visible(element: HTMLElement): boolean {
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    if (node.hasAttribute("hidden")) return false;
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}

function focusableIn(node: HTMLElement): HTMLElement[] {
  return [...node.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (element) =>
      !element.hasAttribute("disabled")
      && element.tabIndex !== -1
      // Skip controls in hidden tab panels: the browser skips them too, but
      // they would otherwise be mistaken for the trap's last element.
      && visible(element),
  );
}

export function trapFocus(node: HTMLElement, options?: { onEscape?: () => void }) {
  const previously = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const frame = requestAnimationFrame(() => {
    if (node.contains(document.activeElement)) return;
    const initial = node.querySelector<HTMLElement>("[data-autofocus]") ?? focusableIn(node)[0];
    initial?.focus();
  });

  function onKeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      options?.onEscape?.();
      return;
    }
    if (event.key !== "Tab") return;
    const items = focusableIn(node);
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  node.addEventListener("keydown", onKeydown);
  return {
    destroy() {
      cancelAnimationFrame(frame);
      node.removeEventListener("keydown", onKeydown);
      previously?.focus();
    },
  };
}
