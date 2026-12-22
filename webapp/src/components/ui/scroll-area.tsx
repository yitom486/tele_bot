import * as React from "react"
import { ScrollArea as ScrollAreaPrimitive } from "@base-ui/react/scroll-area"
import { cn } from "cn"

type ScrollAreaOrientation = "vertical" | "horizontal" | "both"

function ScrollArea({
  className,
  viewportClassName,
  scrollbarClassName,
  viewportRef,
  viewportProps,
  orientation = "vertical",
  children,
  ...props
}: ScrollAreaPrimitive.Root.Props & {
  viewportClassName?: string
  scrollbarClassName?: string
  viewportRef?: React.Ref<HTMLDivElement>
  viewportProps?: Omit<ScrollAreaPrimitive.Viewport.Props, "className" | "ref">
  orientation?: ScrollAreaOrientation
}) {
  const showVertical = orientation === "vertical" || orientation === "both"
  const showHorizontal = orientation === "horizontal" || orientation === "both"

  return (
    <ScrollAreaPrimitive.Root
      data-slot="scroll-area"
      className={cn("relative min-h-0", className)}
      {...props}
    >
      <ScrollAreaPrimitive.Viewport
        ref={viewportRef}
        data-slot="scroll-area-viewport"
        className={cn(
          "size-full rounded-[inherit] overscroll-contain [-webkit-overflow-scrolling:touch] transition-[color,box-shadow] outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-1",
          viewportClassName,
        )}
        {...viewportProps}
      >
        <ScrollAreaPrimitive.Content
          data-slot="scroll-area-content"
          className={showHorizontal ? "min-w-full" : "w-full min-w-0"}
          style={showHorizontal ? undefined : { minWidth: 0 }}
        >
          {children}
        </ScrollAreaPrimitive.Content>
      </ScrollAreaPrimitive.Viewport>
      {showVertical && <ScrollBar orientation="vertical" className={scrollbarClassName} />}
      {showHorizontal && <ScrollBar orientation="horizontal" className={scrollbarClassName} />}
      {showVertical && showHorizontal && <ScrollAreaPrimitive.Corner />}
    </ScrollAreaPrimitive.Root>
  )
}

function ScrollBar({
  className,
  orientation = "vertical",
  ...props
}: ScrollAreaPrimitive.Scrollbar.Props) {
  return (
    <ScrollAreaPrimitive.Scrollbar
      data-slot="scroll-area-scrollbar"
      data-orientation={orientation}
      orientation={orientation}
      className={cn(
        "flex touch-none p-0.5 transition-colors select-none data-horizontal:h-2.5 data-horizontal:flex-col data-horizontal:px-1 data-vertical:h-full data-vertical:w-2.5 data-vertical:py-1",
        className
      )}
      {...props}
    >
      <ScrollAreaPrimitive.Thumb
        data-slot="scroll-area-thumb"
        className="relative flex-1 rounded-full bg-foreground/20 transition-colors hover:bg-foreground/35 active:bg-foreground/45 data-scrolling:bg-foreground/40 dark:bg-foreground/25 dark:hover:bg-foreground/40 dark:active:bg-foreground/50 dark:data-scrolling:bg-foreground/45"
      />
    </ScrollAreaPrimitive.Scrollbar>
  )
}

export { ScrollArea, ScrollBar }
