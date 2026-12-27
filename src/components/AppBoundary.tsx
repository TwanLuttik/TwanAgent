import { Component, type ErrorInfo, type ReactNode } from "react";
import { AppError } from "./AppError";

type Props = { children: ReactNode };
type State = { failed: boolean; error: string };

function errorText(error: unknown): string {
  if (error instanceof Error) return error.stack || error.message || "Unknown error";
  return String(error);
}

/** Catches a render error and offers a reload. The Rust process is left running. */
export class AppBoundary extends Component<Props, State> {
  state: State = { failed: false, error: "" };

  static getDerivedStateFromError(error: unknown): State {
    return { failed: true, error: errorText(error) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    const stack = info.componentStack?.trim();
    const text = stack ? `${errorText(error)}\n${stack}` : errorText(error);
    console.error(error, info.componentStack);
    this.setState({ failed: true, error: text });
  }

  render() {
    if (this.state.failed) {
      return <AppError error={this.state.error} onReload={() => window.location.reload()} />;
    }
    return this.props.children;
  }
}
