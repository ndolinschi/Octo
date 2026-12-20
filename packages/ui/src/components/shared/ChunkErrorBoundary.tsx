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
  attempt: number;
};

/** Isolates failed `import()` / lazy chunk loads so the shell keeps running. */
export class ChunkErrorBoundary extends Component<ChunkErrorBoundaryProps, ChunkErrorBoundaryState> {
  static getDerivedStateFromError(error: Error): Partial<ChunkErrorBoundaryState> {
    return { error };
  }

  override state: ChunkErrorBoundaryState = { error: null, attempt: 0 };

  private retry = (): void => {
    this.setState((s) => ({ error: null, attempt: s.attempt + 1 }));
  };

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
            <span className="inline-flex gap-2">
              <Button variant="link" size="xs" onClick={this.retry}>
                Retry
              </Button>
              <Button variant="link" size="xs" onClick={this.reload}>
                Reload
              </Button>
            </span>
          }
        >
          {`This screen could not load: ${errorMessage(this.state.error)}`}
        </Notice>
      );
    }
    return <div key={this.state.attempt}>{this.props.children}</div>;
  }
}
