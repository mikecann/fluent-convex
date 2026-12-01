import { Component, type ReactNode } from "react";
import { ErrorNote } from "./ui";

// A live demo whose query fails shows the error, rather than unmounting the
// whole site (useQuery throws a failed query during render).
export class PageErrorBoundary extends Component<
  { children: ReactNode },
  { error: unknown }
> {
  state: { error: unknown } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  render() {
    if (this.state.error) return <ErrorNote error={this.state.error} />;
    return this.props.children;
  }
}
