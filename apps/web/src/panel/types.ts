import type { ScenarioPreset } from "@momo/protocol";

export interface PanelScenePreset {
  key: string;
  label: string;
  badge: string;
  name: string;
  prompt: string;
  instructions: string;
  scenarioPreset: ScenarioPreset;
  scenarioDescription: string;
  videoIntervalMs: number;
  voiceId?: string;
  isLivePlay?: boolean;
}

export interface PanelAvatarItem {
  id: string;
  label?: string;
  subtitle?: string;
  personaKey?: string | null;
  url: string;
  idleVideoUrl?: string | null;
}

export interface PanelAvatarServerInfo {
  connected: boolean;
  url: string;
  backend: string;
  modelType: string;
  gpu: string;
  fps: number;
  bindState?: string;
  bindError?: string;
  desiredAvatarId?: string;
  desiredImageHash?: string;
  boundAvatarId?: string;
  boundImageHash?: string;
  rttMs?: number;
}

export interface PanelTelemetry {
  mossRttMs: number;
  avatarRttMs: number;
  avatarInferMs: number;
  queuedMs: number;
  chunkGapMs: number;
  underrunCount: number;
  bargeInCount: number;
  serverStopCount: number;
  playbackErrorCount: number;
  activeTurnMode: string;
  activeTurnGpuChunks: number;
  activeTurnFallbackReason: string;
}

export interface PanelVoiceOption {
  id: string;
  name: string;
  label: string;
  gender: "female" | "male";
  category: string;
  style?: string;
  previewUrl?: string;
  custom?: boolean;
}

export interface PanelViduCloudAvatar {
  id: string;
  name: string;
  status: string;
  imageUri?: string;
  previewUrl?: string;
}

export interface PanelVoiceDesignTemplate {
  label: string;
  name: string;
  instruction: string;
}

export interface PanelQuickBroadcastPreset {
  label: string;
  mode: "speech" | "instructions";
  text: string;
}

export interface PanelSampleDanmaku {
  label: string;
  user: string;
  danmakuType: "chat" | "gift" | "enter" | "superchat";
  content: string;
  gift?: string;
  count?: number;
}

export interface PanelQuickAction {
  label: string;
  text: string;
}

export interface PanelChatTurn {
  id: string;
  role: "user" | "ai" | "sys" | "err";
  text: string;
}

export interface PanelLogEntry {
  ts: number;
  level: "info" | "warn" | "error";
  source: string;
  message: string;
}
