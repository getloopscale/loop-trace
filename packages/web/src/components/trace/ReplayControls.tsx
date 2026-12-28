import { Button } from "@getloopscale/ui";
import { ChevronLeft, ChevronRight } from "lucide-react";

/** Step navigation for Session Replay (M4): counter + prev/next, disabled at bounds. */
export interface ReplayControlsProps {
  index: number;
  total: number;
  onPrev: () => void;
  onNext: () => void;
  /** Name of the active span, announced with the step for screen readers. */
  activeName?: string | undefined;
}

export function ReplayControls({
  index,
  total,
  onPrev,
  onNext,
  activeName,
}: ReplayControlsProps) {
  return (
    <div
      className="my-3 flex items-center gap-3"
      role="group"
      aria-label="replay controls"
    >
      <Button
        variant="secondary"
        size="sm"
        type="button"
        onClick={onPrev}
        disabled={index <= 0}
        aria-label="previous step"
      >
        <ChevronLeft aria-hidden="true" className="size-4" />
      </Button>
      {/* role=status (implies aria-live=polite) announces each step to screen readers. */}
      <span className="text-sm tabular-nums text-muted-foreground" role="status">
        Step {index + 1} of {total}
        {activeName ? ` — ${activeName}` : ""}
      </span>
      <Button
        variant="secondary"
        size="sm"
        type="button"
        onClick={onNext}
        disabled={index >= total - 1}
        aria-label="next step"
      >
        <ChevronRight aria-hidden="true" className="size-4" />
      </Button>
    </div>
  );
}
