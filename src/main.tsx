import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { loadSettings } from "./services/storage";
import "./styles.css";

// Apply persisted theme and language before first paint to prevent dark-mode flicker.
const initialSettings = loadSettings();
document.documentElement.dataset.theme = initialSettings.theme;
document.documentElement.lang = initialSettings.language === "zh" ? "zh-CN" : "en";
document
  .querySelector('meta[name="theme-color"]')
  ?.setAttribute("content", initialSettings.theme === "dark" ? "#121614" : "#f7f3ea");

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    if (import.meta.env.PROD) {
      navigator.serviceWorker
        .register(`${import.meta.env.BASE_URL}sw.js`, { scope: import.meta.env.BASE_URL })
        .catch(() => undefined);
      return;
    }

    void navigator.serviceWorker
      .getRegistrations()
      .then((registrations) => {
        for (const registration of registrations) {
          if (new URL(registration.scope).pathname.startsWith(import.meta.env.BASE_URL)) {
            void registration.unregister();
          }
        }
      })
      .catch(() => undefined);
  });
}
