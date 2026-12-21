
"use client";

import { useEffect, useSyncExternalStore } from "react";
import NProgress from "nprogress";
import "nprogress/nprogress.css";

export interface LoadingBarFlags {
  isLoadingDashboard: boolean;
  isLoadingProjectsList: boolean;
  isFetchingProject: boolean;
}

const DEFAULT_FLAGS: LoadingBarFlags = {
  isLoadingDashboard: false,
  isLoadingProjectsList: false,
  isFetchingProject: false,
};

let currentFlags = DEFAULT_FLAGS;

const listeners = new Set<() => void>();

/**
 * Notifies all subscribers when loading flags change.
 */
function emitChange() {
  listeners.forEach((listener) => listener());
}

/**
 * Updates the global loading state.
 */
export function reportLoadingFlags(flags: LoadingBarFlags): void {
  currentFlags = flags;
  emitChange();
}

/**
 * Registers a subscriber to loading state changes.
 */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

/**
 * Returns the current loading state snapshot.
 */
function getSnapshot(): LoadingBarFlags {
  return currentFlags;
}

/**
 * Provides a stable default snapshot during server rendering.
 */
function getServerSnapshot(): LoadingBarFlags {
  return DEFAULT_FLAGS;
}

/**
 * Determines whether any tracked operation is loading.
 */
function isAnyLoading({
  isLoadingDashboard,
  isLoadingProjectsList,
  isFetchingProject,
}: LoadingBarFlags): boolean {
  return (
    isLoadingDashboard ||
    isLoadingProjectsList ||
    isFetchingProject
  );
}

NProgress.configure({
  showSpinner: false,
  trickleSpeed: 200,
});

export function LoadingBar() {
  const flags = useSyncExternalStore(
    subscribe,
    getSnapshot,
    getServerSnapshot,
  );

  const isLoading = isAnyLoading(flags);

  useEffect(() => {
    if (isLoading) {
      NProgress.start();
    } else {
      NProgress.done();
    }
  }, [isLoading]);

  return (
    <style>{`
      #nprogress {
        pointer-events: none;
      }

      #nprogress .bar {
        background: var(--brand-accent) !important;
        height: 2px;
        z-index: 9999;
      }

      #nprogress .peg {
        box-shadow:
          0 0 10px var(--brand-accent),
          0 0 5px var(--brand-accent) !important;
      }
    `}</style>
  );
}
