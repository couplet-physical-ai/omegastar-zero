import { useId } from "react";

/**
 * The app mark, as on the app icon: a Paper ring and a Steel dot on a warm graphite tile.
 * Same drawing as app/src-tauri/icons/ios-icon.svg, with the corners rounded for use inside the UI.
 */
export function Logo({ size = 20 }: { size?: number }) {
  const gradient = useId();
  return (
    <svg className="logo" width={size} height={size} viewBox="0 0 1024 1024" aria-hidden="true">
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#242220" />
          <stop offset="1" stopColor="#0e0d0c" />
        </linearGradient>
      </defs>
      <rect width="1024" height="1024" rx="232" fill={`url(#${gradient})`} />
      <rect x="8" y="8" width="1008" height="1008" rx="226" fill="none" stroke="#ffffff" strokeOpacity="0.1" strokeWidth="16" />
      <circle cx="512" cy="512" r="270" fill="none" stroke="#f4f1eb" strokeWidth="96" />
      <circle cx="512" cy="512" r="84" fill="#5b8bd0" />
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
