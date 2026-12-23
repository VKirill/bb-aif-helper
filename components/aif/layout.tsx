import { createContext, isValidElement, useContext, useId, useState, type ReactElement, type ReactNode } from 'react';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { Icon } from '@/components/ui/icon';
import { cn } from '@/lib/utils';

// Layout primitives for the panel. One grid: 16px between blocks, 12px inside a
// block, 8px between controls; host theme tokens only (bg-card, text-muted-foreground…).

export type Surface = 'panel' | 'card';
const SurfaceContext = createContext<Surface>('card');
export const SurfaceProvider = SurfaceContext.Provider;
export const useSurface = () => useContext(SurfaceContext);

export function Section({ id, title, aside, label, className, highlight = false, children }: { id?: string; title?: ReactNode; aside?: ReactNode; label: string; className?: string; highlight?: boolean; children: ReactNode }) {
  const surface = useSurface();
  const asideNode = aside ? <div className="ml-auto flex shrink-0 items-center gap-1.5 whitespace-nowrap">{aside}</div> : null;
  if (surface === 'panel') {
    return <section id={id} aria-label={label} className={cn('flex min-w-0 scroll-mt-4 flex-col gap-2', className)}>
      {(title || aside) && <div className="flex min-w-0 items-center justify-between gap-2 px-2.5 @md/aif:px-4">
        {title && <h3 className={cn('m-0 min-w-0 text-xs', highlight ? 'font-medium text-foreground' : 'text-muted-foreground')}>{title}</h3>}
        {asideNode}
      </div>}
      {/* highlight: a section that needs action now gets the accent ring until it is done. */}
      <div className={cn('flex min-w-0 flex-col gap-3 rounded-xl bg-card px-2.5 py-2.5 @md/aif:px-4 @md/aif:py-3', highlight && 'ring-2 ring-primary/50')}>{children}</div>
    </section>;
  }
  return <section id={id} aria-label={label} className={cn('flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-4', highlight ? 'border-primary/50' : 'border-border', className)}>
    {(title || aside) && <div className="flex min-w-0 items-center justify-between gap-2">
      {title && <h3 className="m-0 min-w-0 text-xs font-medium text-muted-foreground">{title}</h3>}
      {asideNode}
    </div>}
    {children}
  </section>;
}

/** Native <details> with BB's chevron; keeps keyboard and find-in-page behavior. */
export function Disclosure({ summary, className, open, compact = false, children }: { summary: ReactNode; className?: string; open?: boolean; compact?: boolean; children: ReactNode }) {
  return <details className={cn('group min-w-0', className)} open={open}>
    <summary className={cn(
      'flex cursor-pointer list-none items-center gap-1.5 rounded-md font-medium outline-none focus-visible:ring-1 focus-visible:ring-ring [&::-webkit-details-marker]:hidden',
      compact
        ? 'min-h-6 text-xs text-muted-foreground hover:text-foreground'
        : 'min-h-8 text-sm text-foreground hover:text-foreground/80',
    )}>
      <Icon name="ChevronRight" className={cn(compact ? 'size-3.5' : 'size-4', 'shrink-0 text-muted-foreground transition-transform duration-200 group-open:rotate-90')} />
      {summary}
    </summary>
    <div className={cn('flex flex-col', compact ? 'gap-1.5 pt-1 pb-0.5 pl-5' : 'gap-3 pt-2 pl-[22px]')}>{children}</div>
  </details>;
}

export type Tone = 'live' | 'done' | 'error' | 'idle';
export function StatusDot({ tone }: { tone: Tone }) {
  return <span aria-hidden="true" className={cn('relative inline-flex size-2 shrink-0 rounded-full',
    tone === 'live' && 'bg-primary', tone === 'done' && 'bg-foreground', tone === 'error' && 'bg-destructive', tone === 'idle' && 'bg-muted-foreground/60')}>
    {tone === 'live' && <span className="absolute inset-0 animate-ping rounded-full bg-primary opacity-60 motion-reduce:animate-none" />}
  </span>;
}

export function Callout({ tone = 'info', role, children }: { tone?: 'info' | 'error' | 'lock'; role?: 'status' | 'alert'; children: ReactNode }) {
  if (tone === 'lock') {
    return (
      <div
        role={role}
        className="m-0 flex min-w-0 items-start gap-2 rounded-md border border-[#881337]/45 border-l-[3px] border-l-[#881337] bg-[#881337]/[0.09] px-3 py-2 text-xs font-medium text-[#5A0C24] dark:border-rose-400/45 dark:border-l-rose-400 dark:bg-[#881337]/25 dark:text-rose-100"
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="mt-0.5 size-3.5 shrink-0 text-[#881337] dark:text-rose-300"
        >
          <rect x="3.25" y="7.25" width="9.5" height="6.5" rx="1.5" />
          <path d="M5.25 7.25V5a2.75 2.75 0 0 1 5.5 0v2.25" />
        </svg>
        <span className="min-w-0 leading-relaxed">{children}</span>
      </div>
    );
  }
  return <p role={role} className={cn('m-0 rounded-md border px-3 py-2 text-xs',
    tone === 'error' ? 'border-destructive/30 bg-destructive/5 text-destructive' : 'border-border bg-muted/40 text-foreground')}>{children}</p>;
}

/** BB buttons take no `title`: hints go through BB's tooltip. The span keeps hints on disabled buttons. */
export function Hint({ text, className, children, direct = false, side, align }: {
  text?: string; className?: string; children: ReactElement; direct?: boolean;
  side?: 'top' | 'right' | 'bottom' | 'left';
  align?: 'start' | 'center' | 'end';
}) {
  if (!text) return children;
  return <TooltipProvider delayDuration={300}><Tooltip>
    <TooltipTrigger asChild>{direct ? children : <span className={cn('inline-flex max-w-full', className)}>{children}</span>}</TooltipTrigger>
    <TooltipContent side={side} align={align} className="whitespace-pre-line">{text}</TooltipContent>
  </Tooltip></TooltipProvider>;
}

/** Wraps children in a hover tooltip when inline hints are off. */
export function RowHint({ hint, showHint, children }: { hint?: string; showHint?: boolean; children: ReactNode }) {
  if (hint && !showHint) {
    return <Hint text={hint} side="top" align="start" className="w-fit">{isValidElement(children) ? children : <span className="inline-flex min-w-0 max-w-full">{children}</span>}</Hint>;
  }
  return <>{children}</>;
}

/** Compact segmented button group backed by native button semantics. */
export function SegmentedControl<T extends string | number>({
  value,
  options,
  onChange,
  ariaLabel,
  compact = false,
  disabled = false,
  translate,
  className,
}: {
  value: T;
  options: readonly { value: T; label: string; disabled?: boolean }[];
  onChange: (v: T) => void;
  ariaLabel: string;
  compact?: boolean;
  disabled?: boolean;
  translate?: 'yes' | 'no';
  className?: string;
}) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      translate={translate}
      className={cn(
        'gap-0.5 rounded-lg bg-muted p-0.5',
        compact ? 'inline-flex shrink-0 items-center' : 'grid grid-flow-col auto-cols-fr',
        className,
      )}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        const itemDisabled = Boolean(disabled || opt.disabled);
        return (
          <button
            key={String(opt.value)}
            type="button"
            aria-pressed={active}
            disabled={itemDisabled}
            onClick={() => {
              if (!itemDisabled) onChange(opt.value);
            }}
            className={cn(
              'inline-flex cursor-pointer items-center justify-center whitespace-nowrap rounded-md text-xs transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50',
              compact ? 'h-7 px-2 @md/aif:px-2.5' : 'h-8 px-2.5 @md/aif:px-3',
              active
                ? 'bg-background font-semibold text-foreground shadow-xs'
                : 'font-medium text-muted-foreground hover:text-foreground',
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/** Compact numeric stepper (− | N | +) with accessible labels and min/max bounds. */
export function NumberStepper({
  value,
  min = 1,
  max,
  onChange,
  label,
  disabled = false,
}: {
  value: number;
  min?: number;
  max?: number;
  onChange: (v: number) => void;
  label: string;
  disabled?: boolean;
}) {
  const atMin = Boolean(disabled) || value <= min;
  const atMax = Boolean(disabled) || (max !== undefined && value >= max);
  return (
    <div
      role="group"
      aria-label={label}
      className="inline-flex h-7 items-center overflow-hidden rounded-md border border-input bg-background"
    >
      <button
        type="button"
        aria-label={`Уменьшить: ${label}`}
        disabled={atMin}
        onClick={() => {
          if (!atMin) onChange(Math.max(min, value - 1));
        }}
        className="inline-flex h-full w-7 cursor-pointer items-center justify-center border-r border-input text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
      >
        −
      </button>
      <span className="min-w-8 px-1 text-center text-xs font-semibold tabular-nums text-foreground">
        {value}
      </span>
      <button
        type="button"
        aria-label={`Увеличить: ${label}`}
        disabled={atMax}
        onClick={() => {
          if (!atMax) onChange(max !== undefined ? Math.min(max, value + 1) : value + 1);
        }}
        className="inline-flex h-full w-7 cursor-pointer items-center justify-center border-l border-input text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
      >
        +
      </button>
    </div>
  );
}

/** Expandable settings row with a right-aligned summary, chevron, and inset content panel. */
export function DisclosureRow({
  title,
  summary,
  summaryAccent = false,
  hint,
  showHint = false,
  open,
  onToggle,
  disabled = false,
  children,
  className,
}: {
  title: string;
  summary?: ReactNode;
  summaryAccent?: boolean;
  hint?: string;
  showHint?: boolean;
  open: boolean;
  onToggle: () => void;
  disabled?: boolean;
  children?: ReactNode;
  className?: string;
}) {
  const trigger = (
    <button
      type="button"
      aria-expanded={open}
      disabled={disabled}
      onClick={onToggle}
      className="flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 py-2.5 text-left text-foreground transition-colors hover:text-foreground/80 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 @md/aif:gap-3"
    >
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm font-medium leading-snug">{title}</span>
        {showHint && hint && (
          <span className="text-[11px] leading-snug text-primary/80">{hint}</span>
        )}
      </span>
      <span className="flex min-w-0 max-w-[55%] shrink items-center gap-1.5">
        {summary !== undefined && summary !== null && summary !== false && summary !== '' && (
          <span
            className={cn(
              'min-w-0 truncate text-xs font-medium',
              summaryAccent ? 'text-primary' : 'text-muted-foreground',
            )}
          >
            {summary}
          </span>
        )}
        <Icon
          name="ChevronRight"
          className={cn(
            'size-4 shrink-0 text-muted-foreground transition-transform duration-200',
            open && 'rotate-90',
          )}
        />
      </span>
    </button>
  );

  return (
    <div className={cn('min-w-0', className)}>
      {hint && !showHint ? (
        <Hint text={hint} className="flex w-full">
          {trigger}
        </Hint>
      ) : (
        trigger
      )}
      {open && children && (
        <div className="-mx-2.5 mt-1 border-t border-border bg-muted/30 px-2.5 py-2.5 @md/aif:-mx-4 @md/aif:px-4">
          {children}
        </div>
      )}
    </div>
  );
}

export interface SettingGuideContent {
  summary: string;
  whenToEnable?: string;
  whenToSkip?: string;
  note?: string;
}

function SettingGuidePanel({ id, guide }: { id: string; guide: SettingGuideContent }) {
  return (
    <div
      id={id}
      className="mt-2 flex flex-col gap-1.5 rounded-md border border-border/70 bg-background/80 px-2.5 py-2 text-xs leading-relaxed text-muted-foreground"
    >
      <p className="m-0 text-foreground/90">{guide.summary}</p>
      {guide.whenToEnable && (
        <p className="m-0">
          <span className="font-medium text-foreground">Когда включать:</span> {guide.whenToEnable}
        </p>
      )}
      {guide.whenToSkip && (
        <p className="m-0">
          <span className="font-medium text-foreground">Когда лишнее:</span> {guide.whenToSkip}
        </p>
      )}
      {guide.note && <p className="m-0 text-muted-foreground">{guide.note}</p>}
    </div>
  );
}

function SettingGuideButton({
  label,
  open,
  controlsId,
  onToggle,
}: {
  label: string;
  open: boolean;
  controlsId: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={`Справка: ${label}`}
      aria-expanded={open}
      aria-controls={controlsId}
      onClick={onToggle}
      className={cn(
        'inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-full border text-[10px] font-semibold leading-none transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
        open
          ? 'border-primary/60 bg-primary/10 text-primary'
          : 'border-border text-muted-foreground hover:border-foreground/40 hover:text-foreground',
      )}
    >
      ?
    </button>
  );
}

/** Settings row wrapper with an optional expandable `?` beginner guide panel. */
export function SettingGuideRow({
  label,
  guide,
  htmlFor,
  stacked = false,
  className,
  children,
  footer,
}: {
  label: ReactNode;
  guide?: SettingGuideContent;
  htmlFor?: string;
  stacked?: boolean;
  className?: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const labelText = typeof label === 'string' ? label : 'параметр';
  const heading = htmlFor ? (
    <label htmlFor={htmlFor} className="cursor-pointer text-sm font-medium leading-snug">
      {label}
    </label>
  ) : (
    <span className="text-sm font-medium leading-snug">{label}</span>
  );

  return (
    <div className={cn('py-2', className)}>
      <div
        className={cn(
          stacked
            ? 'flex min-w-0 flex-col gap-2'
            : 'flex min-h-7 min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5',
        )}
      >
        <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
          {heading}
          {guide && (
            <SettingGuideButton
              label={labelText}
              open={open}
              controlsId={panelId}
              onToggle={() => setOpen((v) => !v)}
            />
          )}
        </span>
        {children}
      </div>
      {footer}
      {guide && open && <SettingGuidePanel id={panelId} guide={guide} />}
    </div>
  );
}

/** Settings toggle row whose checkbox always stays right-aligned on the same line. */
export function FlagToggleRow({
  id,
  label,
  description,
  guide,
  checked,
  onChange,
  disabled = false,
}: {
  id: string;
  label: string;
  description?: string;
  guide?: SettingGuideContent;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();

  if (!guide) {
    return (
      <label
        htmlFor={id}
        className={cn(
          'flex min-h-11 min-w-0 cursor-pointer items-center justify-between gap-3 py-2',
          disabled && 'cursor-not-allowed opacity-60',
        )}
      >
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-sm font-medium leading-snug">{label}</span>
          {description && (
            <span className="text-xs leading-snug text-muted-foreground">{description}</span>
          )}
        </span>
        <input
          id={id}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
          className="size-4 shrink-0 accent-primary"
        />
      </label>
    );
  }

  return (
    <div className="py-2">
      <div
        className={cn(
          'flex min-h-7 min-w-0 items-center justify-between gap-3',
          disabled && 'opacity-60',
        )}
      >
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
            <label
              htmlFor={id}
              className={cn(
                'text-sm font-medium leading-snug',
                disabled ? 'cursor-not-allowed' : 'cursor-pointer',
              )}
            >
              {label}
            </label>
            <SettingGuideButton
              label={label}
              open={open}
              controlsId={panelId}
              onToggle={() => setOpen((v) => !v)}
            />
          </span>
          {description && (
            <span className="text-xs leading-snug text-muted-foreground">{description}</span>
          )}
        </div>
        <input
          id={id}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
          className={cn('size-4 shrink-0 accent-primary', disabled && 'cursor-not-allowed')}
        />
      </div>
      {open && <SettingGuidePanel id={panelId} guide={guide} />}
    </div>
  );
}
