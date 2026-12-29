import { useLayoutEffect, useRef } from 'react';
import { useBackNavigation } from './useBackNavigation';

let onAnswerPop: ((event: PopStateEvent) => void) | undefined;

// Register during app initialization, before BrowserRouter subscribes. At the
// window target WebView can call popstate listeners in registration order.
export function useAnswerBackListener() {
  useLayoutEffect(() => {
    const listener = (event: PopStateEvent) => onAnswerPop?.(event);
    window.addEventListener('popstate', listener, true);
    return () => window.removeEventListener('popstate', listener, true);
  }, []);
}

/** Android WebView forwards the system back action to browser history. */
export function useAnswerBack(active: boolean, requestExit?: () => void) {
  const goBack = useBackNavigation('/');
  const leaving = useRef(false);
  const request = useRef(requestExit);
  useLayoutEffect(() => { request.current = requestExit; });

  useLayoutEffect(() => {
    if (!active) return;
    const url = location.href;
    // A direct entry also needs an in-app destination for WebView.canGoBack().
    if (!history.state?.idx) {
      const current = history.state;
      history.replaceState({ idx: 0 }, '', '/');
      history.pushState({ ...current, idx: 1 }, '', url);
    }
    if (!requestExit) return;
    const index = history.state.idx;
    let restoring = false;
    const intercept = (event: PopStateEvent) => {
      if (leaving.current) return;
      if (restoring && location.href === url) {
        restoring = false;
        event.stopImmediatePropagation();
        return;
      }
      // Same-page history entries are owned by the image viewer.
      if (location.href === url || event.state?.idx >= index) return;
      // Restore the existing entry before React Router can unmount the answer page.
      event.stopImmediatePropagation();
      restoring = true;
      history.go(index - (event.state?.idx ?? index - 1));
      request.current?.();
    };
    onAnswerPop = intercept;
    return () => { if (onAnswerPop === intercept) onAnswerPop = undefined; };
  }, [active, !!requestExit]);

  return () => {
    leaving.current = true;
    goBack();
  };
}
