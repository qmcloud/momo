import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Icon, type IconName } from "./Icon";

export type ButtonVariant = "primary" | "secondary" | "accent" | "ghost" | "danger";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: "sm" | "md";
  icon?: IconName;
  loading?: boolean;
  block?: boolean;
}

export function Button({
  variant = "secondary",
  size = "md",
  icon,
  loading,
  block,
  className,
  children,
  disabled,
  type = "button",
  ...rest
}: ButtonProps) {
  const cls = [
    "btn",
    variant !== "secondary" ? `btn-${variant}` : "",
    size === "sm" ? "btn-sm" : "",
    block ? "btn-block" : "",
    className || "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <button type={type} className={cls} disabled={disabled || loading} {...rest}>
      {icon && <Icon name={icon} size={size === "sm" ? 13 : 14} />}
      {children}
    </button>
  );
}

interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label" | "title"> {
  label: string;
  icon: IconName;
  title?: string;
  variant?: "primary" | "danger";
  iconSize?: number;
}

export function IconButton({
  label,
  icon,
  title,
  variant,
  iconSize = 16,
  className,
  type = "button",
  ...rest
}: IconButtonProps) {
  const cls = ["icon-btn", variant ? `icon-btn-${variant}` : "", className || ""].filter(Boolean).join(" ");
  return (
    <button type={type} aria-label={label} title={title ?? label} className={cls} {...rest}>
      <Icon name={icon} size={iconSize} />
    </button>
  );
}

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  title?: string;
  disabled?: boolean;
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  columns = 2,
  className,
}: {
  value: T;
  options: Array<SegmentedOption<T>>;
  onChange: (value: T) => void;
  columns?: 2 | 3;
  className?: string;
}) {
  return (
    <div className={["segmented", columns === 3 ? "segmented-3" : "", className || ""].filter(Boolean).join(" ")}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          className={`seg-btn ${value === o.value ? "active" : ""}`}
          disabled={o.disabled}
          title={o.title}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export type StatusTone = "live" | "warn" | "danger" | "neutral" | "muted";

export function StatusPill({
  tone = "neutral",
  children,
  title,
  className,
}: {
  tone?: StatusTone;
  children: ReactNode;
  title?: string;
  className?: string;
}) {
  return (
    <span className={["pill", `pill-${tone}`, className || ""].filter(Boolean).join(" ")} title={title}>
      {children}
    </span>
  );
}

export type CardTone = "emerald" | "cyan" | "indigo" | "violet" | "blue" | "pink" | "orange" | "amber";

export function Card({
  title,
  actions,
  collapsible,
  tone,
  className,
  children,
}: {
  title?: ReactNode;
  actions?: ReactNode;
  collapsible?: boolean;
  tone?: CardTone;
  className?: string;
  children: ReactNode;
}) {
  const toneCls = tone ? `tone-${tone}` : "";
  if (collapsible) {
    return (
      <details className={["card", "diag-details", toneCls, className || ""].filter(Boolean).join(" ")}>
        <summary className="card-title diag-summary">
          <span className="card-title-text" title={typeof title === "string" ? title : undefined}>
            {title}
          </span>
          {actions && (
            <span
              className="card-head-actions"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
            >
              {actions}
            </span>
          )}
        </summary>
        {children}
      </details>
    );
  }
  return (
    <section className={["card", toneCls, className || ""].filter(Boolean).join(" ")}>
      {title !== undefined && (
        <div className="card-title">
          <span className="card-title-text" title={typeof title === "string" ? title : undefined}>
            {title}
          </span>
          {actions && <span className="card-head-actions">{actions}</span>}
        </div>
      )}
      {children}
    </section>
  );
}

export function Field({
  label,
  hint,
  children,
  className,
}: {
  label?: ReactNode;
  hint?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={["field", className || ""].filter(Boolean).join(" ")}>
      {label !== undefined && <label>{label}</label>}
      {children}
      {hint && <span className="field-hint">{hint}</span>}
    </div>
  );
}

export function Checkbox({
  checked,
  onChange,
  disabled,
  children,
  title,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  children: ReactNode;
  title?: string;
}) {
  return (
    <label className="pr-check" title={title}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span>{children}</span>
    </label>
  );
}

export function Row({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={["row", className || ""].filter(Boolean).join(" ")}>{children}</div>;
}
