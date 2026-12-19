import { Card, Checkbox } from "../ui/primitives";

export interface AudioOutputStatus {
  tone: "ok" | "err";
  text: string;
}

export interface AudioOutputCardProps {
  audioOutputDevices: Array<{ deviceId: string; label: string }>;
  selectedAudioOutputId: string;
  refreshAudioOutputDevices: (force?: boolean) => void | Promise<void>;
  applyAudioOutputDevice: (deviceId: string, label?: string) => void | Promise<void>;
  handleTestAudioOutput: () => void | Promise<void>;
  audioOutputStatus: AudioOutputStatus | null;
  isSourceWindow: boolean;
  viduPcmMonitorEnabled: boolean;
  setViduPcmMonitorEnabled: (next: boolean) => void;
  viduPcmDelayMs: number;
  setViduPcmDelayMs: (next: number) => void;
  isViduLive: boolean;
  mossState: string;
}

export function AudioOutputCard({
  audioOutputDevices,
  selectedAudioOutputId,
  refreshAudioOutputDevices,
  applyAudioOutputDevice,
  handleTestAudioOutput,
  audioOutputStatus,
  isSourceWindow,
  viduPcmMonitorEnabled,
  setViduPcmMonitorEnabled,
  viduPcmDelayMs,
  setViduPcmDelayMs,
  isViduLive,
  mossState,
}: AudioOutputCardProps) {
  const bh = audioOutputDevices.find((d) => /blackhole/i.test(d.label));
  const multi = audioOutputDevices.find((d) => /多输出|multi-output/i.test(d.label));
  return (
    <Card
      tone="blue"
      title="声卡定向输出（免切系统声卡）"
      actions={
        <button
          type="button"
          className="mini-btn"
          onClick={() => void refreshAudioOutputDevices(true)}
          title="刷新并读取本机所有声卡名称（含 BlackHole 2ch / 多输出设备）"
        >
          刷新声卡
        </button>
      }
    >
      <div className="field" style={{ marginBottom: 6 }}>
        <select
          value={selectedAudioOutputId || "default"}
          onChange={(e) => void applyAudioOutputDevice(e.target.value)}
          aria-label="主播声音输出设备"
        >
          <option value="default">系统默认输出（耳机 / 扬声器）</option>
          {audioOutputDevices
            .filter((d) => d.deviceId && d.deviceId !== "default")
            .map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label}
              </option>
            ))}
        </select>
      </div>
      <div className="rtmp-actions-row" style={{ marginBottom: 6 }}>
        {bh && (
          <button
            type="button"
            className={`mini-btn ${selectedAudioOutputId === bh.deviceId ? "primary" : ""}`}
            onClick={() => void applyAudioOutputDevice(bh.deviceId, bh.label)}
            title="仅把 Momo 主播声音定向送到 BlackHole 2ch，供抖音直播伴侣拾音"
          >
            一键输出到 {bh.label}
          </button>
        )}
        {multi && (
          <button
            type="button"
            className={`mini-btn ${selectedAudioOutputId === multi.deviceId ? "primary" : ""}`}
            onClick={() => void applyAudioOutputDevice(multi.deviceId, multi.label)}
            title="同时输出到耳机监听 + BlackHole 2ch 给直播伴侣"
          >
            输出到 {multi.label}
          </button>
        )}
        <button
          type="button"
          className="mini-btn"
          onClick={() => void handleTestAudioOutput()}
          title="发送 0.75 秒和弦测试音到当前选中的输出设备（不消耗积分，用来看直播伴侣音柱是否跳动）"
        >
          测声卡
        </button>
      </div>
      <div className="scene-desc" style={{ marginBottom: 8 }}>
        选 <strong>BlackHole 2ch</strong> 后，在抖音直播伴侣里把麦克风/音频输入选为 <strong>BlackHole 2ch</strong>{" "}
        即可（微信/系统通知不会串入）；若想自己同时监听，可在「音频 MIDI 设置」建一个含耳机+BlackHole 的「多输出设备」后在此直接选中。
      </div>
      {isSourceWindow && (
        <div className="field">
          <Checkbox
            checked={viduPcmMonitorEnabled}
            disabled={isViduLive || mossState === "connecting"}
            onChange={setViduPcmMonitorEnabled}
          >
            微度原声不可用时，定向播放发送给微度的语音
          </Checkbox>
          {viduPcmMonitorEnabled && (
            <label>
              语音起播延迟（毫秒）
              <input
                type="number"
                min={80}
                max={2000}
                step={10}
                value={viduPcmDelayMs}
                disabled={isViduLive || mossState === "connecting"}
                onChange={(e) => setViduPcmDelayMs(Number(e.currentTarget.value))}
              />
            </label>
          )}
        </div>
      )}
      {audioOutputStatus && (
        <div className={`rtmp-status-line ${audioOutputStatus.tone === "err" ? "err" : "ok"}`} style={{ marginBottom: 10 }}>
          {audioOutputStatus.text}
        </div>
      )}
    </Card>
  );
}
