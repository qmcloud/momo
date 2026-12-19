import { useCallback, useRef } from "react";
import type { LocAvatarSessionStatus, ServerControlMessage } from "@momo/protocol";

export type GatewaySocketMessage = ServerControlMessage;

export interface LocAvatarSocketMessageOptions {
  setLocAvatarStatus: (status: LocAvatarSessionStatus) => void;
  setAiSubtitle: (text: string) => void;
  pushLog: (level: "info" | "warn" | "error", source: string, message: string) => void;
  /** Grants from `livekit.token` (wired to useLocAvatarSession().handleLiveKitToken). */
  onLiveKitToken: (grant: {
    url: string;
    room: string;
    token: string;
    identity: string;
    role: "publisher" | "subscriber";
    expiresAt: number;
  }) => void;
}

/**
 * Handles the LocAvatar / LiveKit gateway WS message branches
 * (`locavatar.status`, `locavatar.event`, `livekit.token`).
 * MOSS message branches stay in App.tsx to keep this extraction low risk.
 * Returns a stable handler reporting whether the message was consumed.
 */
export function useGatewayLocAvatarSocket(opts: LocAvatarSocketMessageOptions) {
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const handleLocAvatarMessage = useCallback((msg: GatewaySocketMessage): boolean => {
    switch (msg.type) {
      case "locavatar.status": {
        optsRef.current.setLocAvatarStatus(msg.status);
        if (msg.status.phase === "error" && msg.status.lastError) {
          optsRef.current.pushLog("warn", "avatar", `LocAvatar: ${msg.status.lastError}`);
        }
        return true;
      }
      case "locavatar.event": {
        if (msg.stage === "error") {
          optsRef.current.pushLog("error", "avatar", `LocAvatar: ${msg.message || "未知错误"}`);
        } else if (msg.stage === "speaking" && msg.text) {
          optsRef.current.setAiSubtitle(msg.text);
        } else if (msg.stage === "generating") {
          optsRef.current.pushLog(
            "info",
            "avatar",
            `LocAvatar 生成中${msg.turn !== undefined ? ` (turn ${msg.turn})` : ""}`
          );
        }
        return true;
      }
      case "livekit.token": {
        optsRef.current.onLiveKitToken({
          url: msg.url,
          room: msg.room,
          token: msg.token,
          identity: msg.identity,
          role: msg.role,
          expiresAt: msg.expiresAt,
        });
        return true;
      }
      default:
        return false;
    }
  }, []);

  return { handleLocAvatarMessage };
}
