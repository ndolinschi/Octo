import { Component, type ErrorInfo, type ReactNode } from "react";
import { errorMessage } from "../../lib/format";
import { Button } from "../primitives/Button";
import { Notice } from "../primitives/Notice";

export type PluginErrorBoundaryProps = {
  pluginId: string;
  slot?: string | undefined;
  label?: string | undefined;
  onError?: ((error: Error, info: ErrorInfo) => void) | undefined;
  children: ReactNode;
};

type PluginErrorBoundaryState = {
  error: Error | null;
  prevPluginId: string;
};

/**
 * Isolates render and lifecycle errors thrown by a dynamic plugin UI contribution so a broken
 * extension cannot crash the host workspace.
 */
export class PluginErrorBoundary extends Component<PluginErrorBoundaryProps, PluginErrorBoundaryState> {
  static getDerivedStateFromError(error: Error): Partial<PluginErrorBoundaryState> {
    return { error };
  }

  static getDerivedStateFromProps(props: PluginErrorBoundaryProps, state: PluginErrorBoundaryState): Partial<PluginErrorBoundaryState> | null {
    if (props.pluginId !== state.prevPluginId) {
      return { error: null, prevPluginId: props.pluginId };
    }
    return null;
  }

  override state: PluginErrorBoundaryState = {
    error: null,
    prevPluginId: this.props.pluginId,
  };

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    this.props.onError?.(error, info);
  }

  private reset = (): void => {
    this.setState({ error: null });
  };

  override render(): ReactNode {
    if (this.state.error !== null) {
      const who = this.props.label || this.props.pluginId;
      const where = this.props.slot ? ` in ${this.props.slot}` : "";
      return (
        <div data-plugin-error={this.props.pluginId} data-plugin-slot={this.props.slot}>
          <Notice
            tone="error"
            action={
              <Button variant="link" size="xs" onClick={this.reset}>
                Retry
              </Button>
            }
          >
            {`Plugin "${who}" failed to render${where}: ${errorMessage(this.state.error)}`}
          </Notice>
        </div>
      );
    }
    return this.props.children;
  }
}
