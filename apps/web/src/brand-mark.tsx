/** The yearbook signature. Bars share a baseline and lean 20° to the right. */
export function BrandMark({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <svg aria-hidden="true" className={className} width={size} height={size} viewBox="0 -23 123 123" fill="currentColor">
      <path transform="translate(30.21) skewX(-20)" d="M0 30.71h24V83H0ZM37 0h24v83H37ZM74 14.94h26V83H74Z" />
    </svg>
  );
}
