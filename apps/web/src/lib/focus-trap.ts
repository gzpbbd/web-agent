import type { Directive } from "vue";

/**
 * v-focus-trap：模态框的焦点管理。
 *
 * 挂载时记住原来的焦点位置并把焦点移进对话框，Tab / Shift+Tab 只在对话框内
 * 循环（不会跑到背后的页面上），卸载时把焦点还给触发它的那个控件。
 */
const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function focusableIn(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (element) => element.getClientRects().length > 0,
  );
}

interface TrapState {
  previous: HTMLElement | null;
  onKeydown: (event: KeyboardEvent) => void;
}

const traps = new WeakMap<HTMLElement, TrapState>();

export const vFocusTrap: Directive<HTMLElement> = {
  mounted(element) {
    const previous =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKeydown = (event: KeyboardEvent): void => {
      if (event.key !== "Tab") return;
      const items = focusableIn(element);
      if (items.length === 0) {
        event.preventDefault();
        element.focus();
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement as HTMLElement | null;
      if (!active || !element.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    if (!element.hasAttribute("tabindex")) element.tabIndex = -1;
    element.addEventListener("keydown", onKeydown);
    traps.set(element, { previous, onKeydown });
    if (!element.contains(document.activeElement)) {
      const first = focusableIn(element)[0];
      (first ?? element).focus({ preventScroll: true });
    }
  },
  unmounted(element) {
    const state = traps.get(element);
    if (!state) return;
    element.removeEventListener("keydown", state.onKeydown);
    traps.delete(element);
    // 只有焦点还在对话框里（或已落到 body）时才还原，避免抢走用户新点的位置。
    const active = document.activeElement;
    if (!active || active === document.body || element.contains(active)) {
      state.previous?.focus({ preventScroll: true });
    }
  },
};