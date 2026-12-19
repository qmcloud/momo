import { Icon } from "../ui/Icon";
import { Card } from "../ui/primitives";

export interface ChecklistItem {
  key: string;
  label: string;
  ok: boolean;
  hint?: string;
}

export interface ChecklistCardProps {
  items: ChecklistItem[];
}

export function ChecklistCard({ items }: ChecklistCardProps) {
  const allReady = items.length > 0 && items.every((i) => i.ok);
  if (allReady) {
    return (
      <div className="check-banner ok">
        <Icon name="check" size={14} />
        <span>开播检查全部就绪：{items.map((i) => i.label).join(" · ")}</span>
      </div>
    );
  }
  return (
    <Card tone="emerald" title="开播检查">
      <div className="check-list">
        {items.map((item) => (
          <div key={item.key} className={`check-row ${item.ok ? "ok" : "warn"}`} title={item.hint}>
            <Icon name={item.ok ? "check" : "warning"} size={13} />
            <span className="check-row-label">{item.label}</span>
            {item.hint && <span className="check-row-hint">{item.hint}</span>}
          </div>
        ))}
      </div>
    </Card>
  );
}
