"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ProjectActivityItem } from "@/lib/api-client";
import { sanitizeText } from "@/lib/security";
import {
  describeLifecycleError,
  getDefaultLifecycleClient,
  shortAddress,
  type LifecycleClient,
} from "./lifecycle-client";

interface ProjectActivityTimelineProps {
  projectId: string;
  walletAddress: string | null;
  pageSize?: number;
  client?: LifecycleClient;
}

/**
 * Off-chain activity timeline (#1729). Every row comes from the persisted
 * edit history and is labelled "Off-chain"; contract events stay in the
 * on-chain Transparency History list next to it.
 */
export function ProjectActivityTimeline({
  projectId,
  walletAddress,
  pageSize = 20,
  client = getDefaultLifecycleClient(),
}: ProjectActivityTimelineProps) {
  const [items, setItems] = useState<ProjectActivityItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  // Ignores responses from a project/wallet the panel no longer shows.
  const requestKey = useRef(0);

  const load = useCallback(
    async (cursor: string | null) => {
      if (!walletAddress) return;
      const key = ++requestKey.current;
      setLoading(true);
      setError(null);
      try {
        const page = await client.getProjectActivity(projectId, walletAddress, {
          cursor,
          limit: pageSize,
        });
        if (key !== requestKey.current) return;
        setItems((prev) => {
          if (!cursor) return page.items;
          // Keyset pagination should never overlap, but de-duplicate anyway so
          // a retried page cannot render a row twice.
          const seen = new Set(prev.map((item) => item.id));
          return [...prev, ...page.items.filter((item) => !seen.has(item.id))];
        });
        setNextCursor(page.nextCursor);
        setLoaded(true);
      } catch (err) {
        if (key !== requestKey.current) return;
        setError(describeLifecycleError(err, "Could not load project activity."));
      } finally {
        if (key === requestKey.current) setLoading(false);
      }
    },
    [client, pageSize, projectId, walletAddress],
  );

  useEffect(() => {
    setItems([]);
    setNextCursor(null);
    setLoaded(false);
    void load(null);
  }, [load]);

  return (
    <section
      aria-labelledby={`activity-heading-${projectId}`}
      className="rounded-2xl border border-white/5 bg-white/2 p-5 space-y-4"
      data-testid="project-activity-timeline"
    >
      <div className="flex items-center justify-between gap-3">
        <h3 id={`activity-heading-${projectId}`} className="text-xs font-bold uppercase tracking-[0.2em] text-muted">
          Activity Timeline
        </h3>
        <span className="text-[10px] uppercase tracking-widest text-muted">Off-chain app events</span>
      </div>

      {!walletAddress ? (
        <p className="text-[11px] text-muted">Connect a wallet that owns or collaborates on this project to view its activity.</p>
      ) : (
        <>
          {items.length > 0 && (
            <ol className="space-y-3" aria-label="Project activity">
              {items.map((item) => (
                <li key={item.id} className="rounded-xl border border-white/5 bg-white/2 p-3" data-testid="activity-item">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs font-bold text-ink">{sanitizeText(item.summary)}</p>
                    <span className="rounded-full border border-white/10 px-2 py-0.5 text-[9px] font-bold uppercase tracking-widest text-muted">
                      Off-chain
                    </span>
                  </div>
                  <p className="mt-1 text-[10px] text-muted">
                    <span className="font-mono" title={item.actor}>
                      {item.actor === "system" ? "System" : shortAddress(item.actor)}
                    </span>
                    {" · "}
                    <time dateTime={item.occurredAt}>{new Date(item.occurredAt).toLocaleString()}</time>
                  </p>
                </li>
              ))}
            </ol>
          )}

          {loading && <p className="text-[11px] text-muted">Loading activity…</p>}

          {!loading && loaded && items.length === 0 && !error && (
            <p className="text-[11px] text-muted">No recorded activity for this project yet.</p>
          )}

          {error && (
            <div role="alert" className="space-y-2">
              <p className="text-[11px] text-red-300">{error}</p>
              <button
                type="button"
                onClick={() => void load(items.length > 0 ? nextCursor : null)}
                className="text-[10px] font-bold uppercase tracking-widest text-red-300 hover:text-red-200"
              >
                Retry
              </button>
            </div>
          )}

          {nextCursor && !loading && !error && (
            <button
              type="button"
              onClick={() => void load(nextCursor)}
              className="text-[10px] font-bold uppercase tracking-[0.2em] text-greenBright hover:text-white"
            >
              Load older activity
            </button>
          )}
        </>
      )}
    </section>
  );
}
