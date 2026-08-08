"use client";

export default function ErrorBoundary({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <main className="fatal-shell">
      <div className="fatal-card">
        <span className="eyebrow">Investigation interrupted</span>
        <h1>The evidence pipeline hit a snag.</h1>
        <p>{error.message || "An unexpected error stopped the current run."}</p>
        <button className="primary-button" onClick={reset} type="button">
          Retry investigation
        </button>
      </div>
    </main>
  );
}
