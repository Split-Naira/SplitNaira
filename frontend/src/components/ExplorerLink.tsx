
"use client";

export interface ExplorerLinkProps {
  /** Explorer URL, or null when unavailable for the network. */
  url: string | null;

  /** Explorer name, or null when the network is unsupported. */
  label: string | null;

  /** Leading link text, e.g. "Verify on". */
  action: string;

  /** Optional CSS classes applied to the link or fallback. */
  className?: string;

  /** Message displayed when the explorer link is unavailable. */
  unavailableMessage?: string;

  /** Test identifier applied to the rendered element. */
  testId?: string;
}

const DEFAULT_UNAVAILABLE_MESSAGE =
  "Explorer link unavailable for this network";

const DEFAULT_TEST_ID = "explorer-link";

export function ExplorerLink({
  url,
  label,
  action,
  className,
  unavailableMessage = DEFAULT_UNAVAILABLE_MESSAGE,
  testId = DEFAULT_TEST_ID,
}: ExplorerLinkProps) {
  const isAvailable = Boolean(url && label);

  if (!isAvailable) {
    return (
      <span
        data-testid={`${testId}-unavailable`}
        className={["opacity-60", className].filter(Boolean).join(" ")}
        title={unavailableMessage}
      >
        {unavailableMessage}
      </span>
    );
  }

  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className={className}
      data-testid={testId}
    >
      {action} {label} →
      <span className="sr-only">(opens in a new tab)</span>
    </a>
  );
}
