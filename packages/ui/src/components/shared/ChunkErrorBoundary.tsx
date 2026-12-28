import { Component, type ReactNode } from "react";
import { errorMessage } from "../../lib/format";
import { Button } from "../primitives/Button";
import { Notice } from "../primitives/Notice";

export type ChunkErrorBoundaryProps = {
  children: ReactNode;
  /** When set to `null`, a chunk failure renders nothing (phone chrome slots). */
  fallback?: ReactNode | null;
};

type ChunkErrorBoundaryState = {
  error: Error | null;
};

/**
 * Isolates failed `import()` / lazy chunk loads so the shell keeps running.
 * `React.lazy` caches a rejected import promise, so recovery is a full reload (not a in-place retry).
 */
export class ChunkErrorBoundary extends Component<ChunkErrorBoundaryProps, ChunkErrorBoundaryState> {
  static getDerivedStateFromError(error: Error): Partial<ChunkErrorBoundaryState> {
    return { error };
  }

  override state: ChunkErrorBoundaryState = { error: null };

  private reload = (): void => {
    window.location.reload();
  };

  override render(): ReactNode {
    if (this.state.error !== null) {
      if (this.props.fallback === null) return null;
      if (this.props.fallback !== undefined) return this.props.fallback;
      return (
        <Notice
          tone="error"
          action={
            <Button variant="link" size="xs" onClick={this.reload}>
              Reload
            </Button>
          }
        >
          {`This screen could not load: ${errorMessage(this.state.error)}`}
        </Notice>
      );
    }
    return this.props.children;
  }
}
