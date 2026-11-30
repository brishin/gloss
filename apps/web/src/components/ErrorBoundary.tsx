import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Component, type ErrorInfo, type ReactNode } from 'react';

/** React's short production message, or the error's own. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Keeps a render error inside one part of the page: that part shows what went wrong and a retry,
 * and the rest of the page, its URL and its scroll position stay as they were.
 */
export class ErrorBoundary extends Component<
  { children: ReactNode; /** What could not be shown, as the start of a sentence. */ what: string },
  { error: unknown; failed: boolean }
> {
  state = { error: undefined as unknown, failed: false };

  static getDerivedStateFromError(error: unknown) {
    return { error, failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(`${this.props.what} could not be shown`, error, info.componentStack);
  }

  render() {
    if (!this.state.failed) {
      return this.props.children;
    }
    return (
      <Banner
        status="error"
        title={`${this.props.what} could not be shown`}
        description={errorText(this.state.error)}
        endContent={
          <Button
            size="sm"
            variant="secondary"
            label="Try again"
            onClick={() => this.setState({ error: undefined, failed: false })}
          />
        }
      />
    );
  }
}

/** The router's fallback for an error outside every part's own boundary: the page keeps its URL. */
export function PageError({ error, reset }: { error: unknown; reset: () => void }) {
  return (
    <div className="page-error">
      <Banner
        status="error"
        title="This page could not be shown"
        description={errorText(error)}
        endContent={<Button size="sm" variant="secondary" label="Try again" onClick={reset} />}
      />
    </div>
  );
}
