import { useEffect, useRef, type RefObject } from 'react';

/** Tab 能走到的元素（对话框自己带 tabIndex={-1}，不在此列）。 */
const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

/**
 * 模态对话框的键盘 / 焦点约定：打开时把焦点移进对话框，Tab 在框内循环，
 * Esc 关闭，关闭后把焦点还给打开它的那颗按钮。
 *
 * 监听器挂在 window 的**捕获**阶段：Esc 在这里就 `stopPropagation`，后面的
 * 冒泡阶段监听器（涂抹擦除 / 测角模式的 Esc、画布的 Space）不会再收到它。
 * 画布自己的捕获阶段快捷键（Ctrl+A / Delete / 方向键）注册得更早、抢在前面，
 * 所以那一边由 App 自行判断「有对话框开着就让位」。
 *
 * 背景并没有真的变成 inert —— 这只是把焦点和 Esc 管住。
 */
export const useDialogA11y = (
  dialogRef: RefObject<HTMLElement | null>,
  onClose: () => void,
): void => {
  // onClose 每次渲染都可能是新闭包：存进 ref，监听器只装一次。
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const dialog = dialogRef.current as HTMLElement | null;
    if (!dialog) return;
    const opener = document.activeElement as HTMLElement | null;
    dialog.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab') return;

      const focusables = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE))
        // 折叠区里 display:none 的控件 getClientRects() 为空，Tab 本来也到不了。
        .filter(el => el.getClientRects().length > 0);
      if (focusables.length === 0) {
        e.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey && (active === first || active === dialog)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      // 触发器可能已经随对话框一起卸载（比如从它自己打开的下拉里关掉的）。
      if (opener && opener.isConnected) opener.focus();
    };
  }, [dialogRef]);
};

export default useDialogA11y;
