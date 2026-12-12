import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ErrorBoundary } from "./ErrorBoundary";

describe("ErrorBoundary", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders children normally when healthy", () => {
    const html = renderToStaticMarkup(
      <ErrorBoundary>
        <div>Healthy app</div>
      </ErrorBoundary>
    );
    expect(html).toContain("Healthy app");
  });

  it("transitions to error state and renders localized recovery UI", () => {
    expect(ErrorBoundary.getDerivedStateFromError()).toEqual({ hasError: true });

    vi.stubGlobal("navigator", { language: "en-US" });
    const enInstance = new ErrorBoundary({ children: <div>Child</div> });
    enInstance.state = { hasError: true };
    const enHtml = renderToStaticMarkup(enInstance.render() as React.ReactElement);
    expect(enHtml).toContain('role="alert"');
    expect(enHtml).toContain("Reload");
    expect(enHtml).toContain("Clear cache &amp; reload");

    vi.stubGlobal("navigator", { language: "zh-CN" });
    const zhInstance = new ErrorBoundary({ children: <div>Child</div> });
    zhInstance.state = { hasError: true };
    const zhHtml = renderToStaticMarkup(zhInstance.render() as React.ReactElement);
    expect(zhHtml).toContain('role="alert"');
    expect(zhHtml).toContain("重新加载");
    expect(zhHtml).toContain("清除缓存并重试");
  });
});
