
"use client";

import { forwardRef, useId } from "react";

export interface FormErrorSummaryItem {
  /** ID of the field associated with this error. */
  fieldId: string;
  /** Validation message displayed in the summary. */
  message: string;
}

interface FormErrorSummaryProps {
  /** Validation errors to display. */
  errors: FormErrorSummaryItem[];
  /** Optional custom heading. */
  title?: string;
}

const getDefaultHeading = (count: number): string =>
  `There ${count === 1 ? "is 1 problem" : `are ${count} problems`} with this form`;

const focusErrorField = (
  event: React.MouseEvent<HTMLAnchorElement>,
  fieldId: string,
) => {
  const field = document.getElementById(fieldId);

  if (!field) return;

  event.preventDefault();
  field.focus();
  field.scrollIntoView?.({ block: "center" });
};

/**
 * Displays form validation errors with links to their corresponding fields.
 *
 * The parent can move focus to this summary after an unsuccessful submission.
 * Each error link focuses and scrolls to its associated form field.
 */
export const FormErrorSummary = forwardRef<
  HTMLDivElement,
  FormErrorSummaryProps
>(function FormErrorSummary({ errors, title }, ref) {
  const headingId = useId();

  if (errors.length === 0) {
    return null;
  }

  const heading = title ?? getDefaultHeading(errors.length);

  return (
    <div
      ref={ref}
      tabIndex={-1}
      aria-labelledby={headingId}
      data-testid="form-error-summary"
      className="rounded-2xl border border-red-500/40 bg-red-500/10 p-5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-red-400"
    >
      <h2 id={headingId} className="font-semibold text-red-300">
        {heading}
      </h2>

      <ul className="mt-3 list-disc space-y-1 pl-5">
        {errors.map(({ fieldId, message }) => (
          <li key={`${fieldId}:${message}`}>
            <a
              href={`#${encodeURIComponent(fieldId)}`}
              onClick={(event) => focusErrorField(event, fieldId)}
              className="text-red-200 underline underline-offset-2 hover:text-red-100"
            >
              {message}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
});

FormErrorSummary.displayName = "FormErrorSummary";
