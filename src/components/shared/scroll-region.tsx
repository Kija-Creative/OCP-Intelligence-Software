"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

/**
 * A horizontally scrolling wrapper that keyboard users can reach (WCAG 2.1.1 / axe `scrollable-region-focusable`).
 * It only becomes a tab stop while its content actually overflows, so tables that fit add no extra tab stops.
 * Server-rendered without a tab stop; the first client measurement turns it on when needed.
 */
export function ScrollRegion({ children, className, label = "Scrollable table" }: { children: ReactNode; className?: string; label?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setOverflowing(el.scrollWidth > el.clientWidth + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, []);
  return (
    <div
      ref={ref}
      className={`${className ?? ""} focus-visible:outline-2 focus-visible:outline-offset-2`}
      {...(overflowing ? { tabIndex: 0, role: "region", "aria-label": label } : {})}
    >
      {children}
    </div>
  );
}
