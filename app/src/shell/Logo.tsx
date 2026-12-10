/** The app mark: a ring with a dot, drawn in the current text color. */
export function Logo({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="8" stroke="currentColor" strokeWidth="2.5" />
      <circle cx="12" cy="12" r="2.25" fill="currentColor" />
    </svg>
  );
}

/** The product mark drawn large and faint behind the sign-in and setup screens; decoration only. */
export function MarkBackdrop() {
  return (
    <svg className="moment__mark" viewBox="0 0 200 200" fill="none" aria-hidden="true">
      <circle cx="100" cy="100" r="66.5" stroke="currentColor" strokeWidth="21" />
      <circle cx="100" cy="100" r="18.5" fill="currentColor" />
      <circle cx="100" cy="100" r="96" stroke="currentColor" strokeWidth="0.6" />
    </svg>
  );
}
