import { useLayoutEffect, useRef } from "react";
import { render } from "katex";
import "katex/dist/katex.min.css";

export default function WorkspaceFormula({ formula, display }: { formula: string; display: string }) {
  const target = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (!target.current) return;
    try {
      render(formula, target.current, {
        displayMode: display === "block", trust: false, maxSize: 20, maxExpand: 500, throwOnError: true,
      });
    } catch {
      target.current.textContent = formula;
    }
  }, [formula, display]);
  return <span ref={target} className={display === "block" ? "block max-w-full overflow-x-auto" : "inline-block max-w-full overflow-x-auto align-middle"} />;
}
