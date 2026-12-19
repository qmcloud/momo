export const STAGE_PATH = "/stage";

export interface StageUrlOptions {
  fit?: "9x16" | "fill";
  aiLabel?: boolean;
  hud?: boolean;
  audioSink?: string;
  autostart?: boolean;
  origin?: string;
}

/** Canonical pure-source URL: parameter order is fixed (fit, hud, aiLabel, audioSink, autostart). */
export function buildStageUrl(opts: StageUrlOptions = {}): string {
  const origin = opts.origin ?? (typeof window !== "undefined" ? window.location.origin : "");
  const params = new URLSearchParams();
  params.set("fit", opts.fit === "fill" ? "fill" : "9x16");
  params.set("hud", opts.hud ? "1" : "0");
  params.set("aiLabel", opts.aiLabel === false ? "0" : "1");
  if (opts.audioSink) params.set("audioSink", opts.audioSink);
  if (opts.autostart) params.set("autostart", "1");
  return `${origin}${STAGE_PATH}?${params.toString()}`;
}

export function openStagePopup(url: string, name = "MomoStage9x16"): Window | null {
  const innerH = Math.min(920, Math.max(600, window.screen.availHeight - 140));
  const innerW = Math.round((innerH * 9) / 16);
  const chromeH = Math.max(28, window.outerHeight - window.innerHeight);
  return window.open(url, name, `popup=yes,resizable=yes,width=${innerW},height=${innerH + chromeH}`);
}

export function isDedicatedStagePath(pathname: string): boolean {
  return pathname === STAGE_PATH || pathname.startsWith(`${STAGE_PATH}/`);
}

/** True for pages that are a pure source window (`/stage`, `?broadcast=1`, `?stage=1`, `?present=1`). */
export function isDedicatedStageLocation(loc: Pick<Location, "pathname" | "search">): boolean {
  if (isDedicatedStagePath(loc.pathname)) return true;
  const sp = new URLSearchParams(loc.search);
  return sp.get("broadcast") === "1" || sp.get("stage") === "1" || sp.get("present") === "1";
}
