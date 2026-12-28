import { cn } from "../../lib/cn";

/** One arm of the mark in a 100 × 100 box; the other seven are the same arm turned by 45°. */
const ARM = "M50 36C50 26 57 19 67 21";
const TURNS = [45, 90, 135, 180, 225, 270, 315];

/**
 * Octo's mark (decision 104): eight arms round an open centre, one of them live. Seven take `currentColor`, the live one the
 * accent. It stands where a person meets Octo (first-run screens, About, pairing), never as a decoration in working views,
 * and never moves: motion belongs to the state ring (decision 103). Decorative; the text beside it says "Octo".
 */
export function BrandMark({ size, className }: { size: number; className?: string }) {
  return (
    <svg
      aria-hidden
      data-brand-mark
      width={size}
      height={size}
      viewBox="12 12 76 76"
      fill="none"
      stroke="currentColor"
      strokeWidth={8.5}
      strokeLinecap="round"
      className={cn("shrink-0 text-fg", className)}
    >
      <path d={ARM} className="stroke-accent" />
      {TURNS.map((a) => (
        <path key={a} d={ARM} transform={`rotate(${a} 50 50)`} />
      ))}
    </svg>
  );
}
