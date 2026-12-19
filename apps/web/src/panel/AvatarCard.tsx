import type { ChangeEvent } from "react";
import { Card, Segmented } from "../ui/primitives";
import type { PanelAvatarItem } from "./types";

export interface AvatarCardProps {
  idleMode: "seamless" | "static" | "video";
  handleIdleMode: (mode: "seamless" | "static" | "video") => void;
  hasPasteBox: boolean;
  currentAvatarItem: PanelAvatarItem | undefined;
  avatars: PanelAvatarItem[];
  selectedAvatar: string;
  handleSelectAvatar: (id: string) => void;
  handleUploadAvatar: (e: ChangeEvent<HTMLInputElement>) => void;
}

export function AvatarCard({
  idleMode,
  handleIdleMode,
  hasPasteBox,
  currentAvatarItem,
  avatars,
  selectedAvatar,
  handleSelectAvatar,
  handleUploadAvatar,
}: AvatarCardProps) {
  const idleLabel =
    idleMode === "seamless" ? (hasPasteBox ? "原图贴回无缝" : "原图待机") : idleMode === "static" ? "纯静态原图" : "HappyWan 视频";
  return (
    <Card
      tone="pink"
      title="角色形象与待机衔接"
      actions={<span className="pill pill-neutral">{idleLabel}</span>}
    >
      <Segmented<"seamless" | "static" | "video">
        value={idleMode}
        columns={3}
        onChange={handleIdleMode}
        options={[
          {
            value: "seamless",
            label: "原图无缝贴回",
            title: "全程保持完整原图构图，头颈区域无缝贴回 GPU 呼吸眨眼与口型，消除大头跳变",
          },
          { value: "static", label: "纯静态原图", title: "去掉所有待机动画，仅在说话时于原图原位对口型" },
          {
            value: "video",
            label: "外部视频待机",
            disabled: !currentAvatarItem?.idleVideoUrl,
            title: currentAvatarItem?.idleVideoUrl
              ? "待机播放 HappyWan 720p 循环（仅作对比，说话会切回原图构图）"
              : "当前角色未挂载外部待机视频，默认使用原图无缝贴回",
          },
        ]}
      />

      <div className="avatar-strip">
        {avatars.map((a) => (
          <button
            type="button"
            key={a.id}
            className={`avatar-thumb ${selectedAvatar === a.id ? "selected" : ""}`}
            onClick={() => handleSelectAvatar(a.id)}
            aria-pressed={selectedAvatar === a.id}
            title={a.subtitle || a.id}
          >
            <img src={a.url} alt={a.label || a.id} />
            <span className="thumb-label">{a.label || a.id.replace(/\.[^.]+$/, "")}</span>
          </button>
        ))}
        <label className="avatar-upload">
          <span>＋ 上传</span>
          <input type="file" accept="image/*" hidden onChange={handleUploadAvatar} />
        </label>
      </div>
    </Card>
  );
}
