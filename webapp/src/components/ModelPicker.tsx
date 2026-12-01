import { useEffect, useMemo, useRef, useState } from "react";
import { CheckIcon, ChevronDownIcon, SearchIcon, Sparkles, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { filterModelOptions, type ModelPickerOption } from "@/lib/model-filter";
import { haptic } from "@/lib/platform";
import { cn } from "@/lib/utils";

export interface ModelPickerProps {
  options: ModelPickerOption[];
  value: string;
  label: string;
  disabled?: boolean;
  variant?: "compact" | "full";
  side?: "top" | "bottom";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  onValueChange: (value: string) => void;
}

const SCROLL_THRESHOLD = 6;

export function ModelPicker({
  options,
  value,
  label,
  disabled = false,
  variant = "compact",
  side = "top",
  align = "start",
  sideOffset = 8,
  onValueChange,
}: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const activeItemRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const filtered = useMemo(() => filterModelOptions(options, query), [options, query]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      activeItemRef.current?.scrollIntoView({ block: "nearest" });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open]);

  const handleSelect = (nextValue: string) => {
    if (!nextValue) return;
    haptic("light");
    setOpen(false);
    if (nextValue !== value) {
      onValueChange(nextValue);
    }
  };

  const needsScroll = filtered.length > SCROLL_THRESHOLD;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        disabled={disabled}
        render={
          <button
            type="button"
            disabled={disabled}
            data-slot="model-picker-trigger"
            className={cn(
              "group/model-trigger inline-flex items-center justify-between gap-1.5 rounded-lg border border-input bg-transparent text-left whitespace-nowrap transition-[color,background-color,border-color,transform] duration-150 ease-out outline-none select-none active:scale-[0.97] focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-input/30 dark:hover:bg-input/50 motion-reduce:transition-none",
              variant === "compact"
                ? "h-7 shrink-0 max-w-[132px] sm:max-w-[190px] border-border/70 bg-background/60 px-1.5 sm:px-2 text-[11px]"
                : "h-8 w-full px-2.5 text-sm",
            )}
          />
        }
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          {variant === "compact" && <Sparkles className="size-3 shrink-0 text-primary" />}
          <span className="min-w-0 truncate">{label}</span>
        </span>
        <ChevronDownIcon
          className={cn(
            "pointer-events-none shrink-0 text-muted-foreground transition-transform duration-150 ease-out group-data-popup-open/model-trigger:rotate-180 motion-reduce:transition-none",
            variant === "compact" ? "size-3.5" : "size-4",
          )}
        />
      </PopoverTrigger>

      <PopoverContent
        side={side}
        align={align}
        sideOffset={sideOffset}
        className={cn(
          "gap-0 overflow-hidden p-0 shadow-lg ring-1 ring-foreground/12",
          variant === "compact"
            ? "w-[min(20.5rem,calc(100vw-1.5rem))]"
            : "w-[min(22rem,calc(100vw-2rem))]",
        )}
      >
        {/* Quick search header */}
        <div className="flex items-center gap-1.5 border-b border-border/70 bg-popover px-2.5 py-2">
          <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <Input
            ref={searchInputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && filtered.length === 1) {
                e.preventDefault();
                handleSelect(filtered[0].value);
              }
            }}
            placeholder="搜索模型（支持多词，如 codex 6.2）..."
            aria-label="搜索模型"
            className="h-7 flex-1 border-0 bg-transparent px-1 py-0 text-xs shadow-none focus-visible:ring-0 dark:bg-transparent"
          />
          {query ? (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
              aria-label="清空搜索"
              onClick={() => {
                setQuery("");
                searchInputRef.current?.focus();
              }}
            >
              <XIcon className="size-3.5" />
            </Button>
          ) : (
            <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground/80">
              {options.length} 项
            </span>
          )}
        </div>

        {/* Bounded scrollable list with visible scrollbar thumb */}
        {filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 px-4 py-6 text-center text-xs text-muted-foreground">
            <span>未找到匹配「{query.trim()}」的模型</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2.5 text-xs"
              onClick={() => {
                setQuery("");
                searchInputRef.current?.focus();
              }}
            >
              清空搜索
            </Button>
          </div>
        ) : (
          <ScrollArea
            className={cn(
              "w-full",
              needsScroll ? "h-[min(16rem,42dvh)]" : "max-h-[min(16rem,42dvh)]",
            )}
            scrollbarClassName="w-2 p-0.5 [&>[data-slot=scroll-area-thumb]]:bg-foreground/25 hover:[&>[data-slot=scroll-area-thumb]]:bg-foreground/40"
          >
            <div
              role="listbox"
              aria-label="模型列表"
              className={cn("flex flex-col gap-0.5 p-1.5", needsScroll && "pr-3")}
            >
              {filtered.map((opt) => {
                const isSelected = opt.value === value;
                return (
                  <button
                    key={opt.value}
                    ref={isSelected ? activeItemRef : undefined}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    title={opt.name}
                    onClick={() => handleSelect(opt.value)}
                    className={cn(
                      "relative flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs transition-colors outline-none select-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground active:scale-[0.99] motion-reduce:transition-none",
                      isSelected && "bg-accent/75 font-medium text-accent-foreground",
                    )}
                  >
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate leading-snug">{opt.name}</span>
                      {opt.description && (
                        <span className="truncate text-[10px] font-normal text-muted-foreground">
                          {opt.description}
                        </span>
                      )}
                    </span>
                    {isSelected && (
                      <CheckIcon className="size-3.5 shrink-0 text-primary" aria-hidden />
                    )}
                  </button>
                );
              })}
            </div>
          </ScrollArea>
        )}

        {/* Compact footer hint when filtered */}
        {query && filtered.length > 0 && (
          <div className="flex items-center justify-between border-t border-border/60 bg-muted/30 px-2.5 py-1 text-[10px] text-muted-foreground">
            <span>
              匹配 {filtered.length} / {options.length} 个模型
            </span>
            {filtered.length === 1 && <span>按回车快速选择</span>}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
