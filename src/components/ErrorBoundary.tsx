import React from "react";

interface ErrorBoundaryProps {
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

function isZhLocale(): boolean {
  if (typeof document !== "undefined" && document.documentElement.lang.toLowerCase().startsWith("zh")) {
    return true;
  }
  return typeof navigator !== "undefined" && navigator.language.toLowerCase().startsWith("zh");
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error("[Suncheck] Unexpected UI error", error, info.componentStack);
  }

  private handleReload = () => {
    window.location.reload();
  };

  private handleResetCache = () => {
    try {
      localStorage.removeItem("suncheck:weather");
      localStorage.removeItem("suncheck:last-location");
    } catch {
      // Ignore storage errors if storage is restricted.
    }
    window.location.reload();
  };

  render(): React.ReactNode {
    if (!this.state.hasError) return this.props.children;
    const zh = isZhLocale();
    return (
      <div className="app-shell">
        <main>
          <section className="plain-section empty-home" role="alert">
            <h1>{zh ? "页面遇到了一点问题" : "Something went wrong"}</h1>
            <p className="muted">
              {zh
                ? "Suncheck 发生了意外错误，你的本地设置和记录未受影响。请重新加载页面。"
                : "Suncheck ran into an unexpected error. Your local settings are safe. Please reload the page."}
            </p>
            <div className="action-row">
              <button className="primary-action" type="button" onClick={this.handleReload}>
                {zh ? "重新加载" : "Reload"}
              </button>
              <button className="secondary-action" type="button" onClick={this.handleResetCache}>
                {zh ? "清除缓存并重试" : "Clear cache & reload"}
              </button>
            </div>
          </section>
        </main>
      </div>
    );
  }
}
