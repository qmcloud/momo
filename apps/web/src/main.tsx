import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import AdminConsole from "./AdminConsole";
import "./styles/index.css";

interface BoundaryState {
  hasError: boolean;
  message: string;
}

class MomoErrorBoundary extends React.Component<{ children: React.ReactNode }, BoundaryState> {
  state: BoundaryState = { hasError: false, message: "" };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  componentDidCatch(error: unknown): void {
    console.error("[MomoErrorBoundary]", error);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          style={{
            minHeight: "100vh",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 14,
            padding: 24,
            background: "#070b14",
            color: "#e2e8f0",
            fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
            textAlign: "center",
          }}
        >
          <div style={{ fontSize: 18, fontWeight: 700 }}>Momo 画面已触发防白屏保护</div>
          <div style={{ fontSize: 13, color: "#94a3b8", maxWidth: 460, wordBreak: "break-word" }}>
            运行异常：{this.state.message || "未知前端错误"}
          </div>
          <div style={{ display: "flex", gap: 10 }}>
            <button
              onClick={() => this.setState({ hasError: false, message: "" })}
              style={{
                padding: "8px 16px",
                borderRadius: 8,
                border: "1px solid rgba(34,211,238,0.5)",
                background: "rgba(34,211,238,0.16)",
                color: "#a5f3fc",
                cursor: "pointer",
              }}
            >
              立即恢复画面
            </button>
            <button
              onClick={() => window.location.reload()}
              style={{
                padding: "8px 16px",
                borderRadius: 8,
                border: "1px solid rgba(148,163,184,0.35)",
                background: "rgba(30,41,59,0.7)",
                color: "#e2e8f0",
                cursor: "pointer",
              }}
            >
              重新加载页面
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

const isAdminRoute =
  typeof window !== "undefined" &&
  (window.location.pathname === "/admin" || window.location.pathname.startsWith("/admin/"));

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <MomoErrorBoundary>{isAdminRoute ? <AdminConsole /> : <App />}</MomoErrorBoundary>
  </React.StrictMode>
);
