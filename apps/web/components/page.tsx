import { useState } from "react";
import type { ReactElement, ReactNode } from "react";
import {
  IconDots,
  IconPlus,
  IconRefresh,
  IconSearch,
} from "@tabler/icons-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { FieldError } from "@/components/ui/field";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

export function MobileSidebarTrigger({ className }: { className?: string }) {
  return (
    <SidebarTrigger
      data-page-trigger
      className={cn("-ml-2 size-9 shrink-0 md:hidden", className)}
    />
  );
}

export function Page({
  title,
  back,
  onRefresh,
  refreshing,
  actions,
  children,
}: {
  title: string;
  back?: ReactNode;
  onRefresh?: () => void;
  refreshing?: boolean;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b px-4">
        <div className="flex min-w-0 items-center gap-1">
          <MobileSidebarTrigger className="in-data-[slot=settings-page]:hidden" />
          {back}
          <h1 className="truncate font-heading text-base font-semibold">
            {title}
          </h1>
        </div>
        <div className="flex items-center gap-1">
          {onRefresh && (
            <Button
              variant="ghost"
              size="icon-sm"
              title="Refresh"
              disabled={refreshing}
              onClick={onRefresh}
            >
              <IconRefresh
                className={refreshing ? "animate-spin" : undefined}
              />
            </Button>
          )}
          {actions}
        </div>
      </header>
      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-8 p-6">
          {children}
        </div>
      </ScrollArea>
    </div>
  );
}

export function PageToolbar({
  search,
  searchLabel,
  onSearch,
  children,
}: {
  search?: string;
  searchLabel?: string;
  onSearch?: (search: string) => void;
  children?: ReactNode;
}) {
  return (
    <div className="flex items-center justify-end gap-2">
      {onSearch && (
        <div className="relative flex-1">
          <IconSearch className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            aria-label={searchLabel}
            placeholder={searchLabel}
            className="pl-8"
            value={search}
            onChange={(event) => onSearch(event.target.value)}
          />
        </div>
      )}
      {children}
    </div>
  );
}

export type FilterPill = {
  value: string;
  label: string;
  icon?: ReactNode;
  count?: number;
};

export function FilterPills({
  label,
  pills,
  value,
  onChange,
}: {
  label: string;
  pills: Array<FilterPill>;
  value: string;
  onChange: (value: string) => void;
}) {
  const shown = pills.filter(
    (pill) => pill.count !== 0 || pill.value === value,
  );

  if (shown.length < 2) {
    return null;
  }

  return (
    <div
      role="group"
      aria-label={label}
      className="-mx-1 flex min-w-0 gap-1 overflow-x-auto px-1 pb-1"
    >
      {shown.map((pill) => (
        <Button
          key={pill.value}
          type="button"
          size="sm"
          variant={value === pill.value ? "secondary" : "ghost"}
          aria-pressed={value === pill.value}
          className="shrink-0 rounded-full"
          onClick={() => onChange(pill.value)}
        >
          {pill.icon}
          {pill.label}
          {pill.count !== undefined && (
            <span className="text-muted-foreground tabular-nums">
              {pill.count}
            </span>
          )}
        </Button>
      ))}
    </div>
  );
}

export function NewButton({
  label,
  disabled,
  onClick,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Button disabled={disabled} onClick={onClick}>
      <IconPlus data-icon="inline-start" />
      {label}
    </Button>
  );
}

export function ConfirmAction({
  title,
  description,
  action,
  destructive = false,
  disabled,
  trigger,
  onConfirm,
}: {
  title: string;
  description: string;
  action: string;
  destructive?: boolean;
  disabled?: boolean;
  trigger?: ReactElement;
  onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);

  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger
        render={
          trigger ?? (
            <Button variant="outline" size="sm" disabled={disabled}>
              {action}
            </Button>
          )
        }
      />
      <ConfirmDeleteContent
        title={title}
        description={description}
        action={action}
        destructive={destructive}
        onConfirm={() => {
          setOpen(false);
          onConfirm();
        }}
      />
    </AlertDialog>
  );
}

export function ConfirmDelete({
  title,
  description,
  onConfirm,
  trigger,
}: {
  title: string;
  description: string;
  onConfirm: () => void;
  trigger: ReactElement;
}) {
  return (
    <ConfirmAction
      title={title}
      description={description}
      action="Delete"
      destructive
      trigger={trigger}
      onConfirm={onConfirm}
    />
  );
}

export function ConfirmDeleteContent({
  title,
  description,
  error,
  pending,
  action = "Delete",
  destructive = true,
  onConfirm,
}: {
  title: string;
  description: string;
  error?: Error | null;
  pending?: boolean;
  action?: string;
  destructive?: boolean;
  onConfirm: () => void;
}) {
  return (
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription>{description}</AlertDialogDescription>
      </AlertDialogHeader>
      {error && <FieldError>{error.message}</FieldError>}
      <AlertDialogFooter>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
        <AlertDialogAction
          variant={destructive ? "destructive" : "default"}
          disabled={pending}
          onClick={onConfirm}
        >
          {action}
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  );
}

export function Section({
  title,
  icon,
  description,
  action,
  footer,
  children,
}: {
  title: string;
  icon?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="group/section flex flex-col gap-2">
      <div className="flex min-h-8 items-end justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h2 className="flex items-center gap-2 text-sm font-medium">
            {icon}
            {title}
          </h2>
          {description && (
            <p className="text-sm text-muted-foreground">{description}</p>
          )}
        </div>
        {action}
      </div>
      <div className="flex flex-col divide-y overflow-hidden rounded-xl surface">
        {children}
      </div>
      {footer && <p className="text-xs text-muted-foreground">{footer}</p>}
    </section>
  );
}

export function SectionError({ children }: { children: ReactNode }) {
  return (
    <div className="p-3">
      <FieldError>{children}</FieldError>
    </div>
  );
}

export function ErrorAlert({ children }: { children: ReactNode }) {
  return (
    <Alert variant="destructive">
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

export function UsedBy({
  count,
  prefix,
  className = "font-normal",
}: {
  count: number;
  prefix?: string | undefined;
  className?: string;
}) {
  return (
    <span className={cn("text-muted-foreground", className)}>
      ({prefix}used by {count})
    </span>
  );
}

export function SectionEmpty({ children }: { children: ReactNode }) {
  return <p className="p-3 text-sm text-muted-foreground">{children}</p>;
}

export function RowTile({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "flex size-7 shrink-0 items-center justify-center rounded-md border bg-background text-xs text-muted-foreground [&_svg:not([class*='size-'])]:size-3.5",
        className,
      )}
    >
      {children}
    </span>
  );
}

export function SettingRow({
  tile,
  title,
  description,
  children,
}: {
  tile?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-h-12 items-center gap-3 px-3 py-2">
      {tile}
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-2 text-sm font-medium">
          {title}
        </span>
        {description && (
          <span className="text-xs wrap-break-word text-muted-foreground">
            {description}
          </span>
        )}
      </div>
      {children && (
        <div className="flex shrink-0 items-center gap-1">{children}</div>
      )}
    </div>
  );
}

export function StatusDot({ on, label }: { on: boolean; label: string }) {
  return (
    <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <span
        className={cn(
          "size-1.5 rounded-full",
          on ? "bg-emerald-500" : "border border-muted-foreground/50",
        )}
      />
      {label}
    </span>
  );
}

export function RowMenu({ children }: { children: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="ghost" size="icon-sm" title="More">
            <IconDots />
          </Button>
        }
      />
      <DropdownMenuContent align="end" className="w-auto whitespace-nowrap">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
