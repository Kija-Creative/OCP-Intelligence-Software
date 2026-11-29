import Link from "next/link";
import clsx from "clsx";
import { buttonClass } from "@/components/shared/ui";

/** Previous / next links that keep every other query parameter (filters, search, sort). */
export function Pager({ basePath, params, page, pageCount, total, pageSize }: {
  basePath: string;
  params: Record<string, string | undefined>;
  page: number;
  pageCount: number;
  total: number;
  pageSize: number;
}) {
  const href = (p: number) => {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v) sp.set(k, v);
    if (p > 1) sp.set("page", String(p));
    const qs = sp.toString();
    return qs ? `${basePath}?${qs}` : basePath;
  };
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return (
    <nav aria-label="Pagination" className="mt-4 flex flex-wrap items-center justify-between gap-3">
      <p className="text-muted" aria-live="polite">{total === 0 ? "No results" : `Showing ${from}-${to} of ${total}`}</p>
      <div className="flex gap-2">
        {page > 1 ? <Link href={href(page - 1)} rel="prev" className={buttonClass.secondary}>Previous</Link>
          : <span aria-disabled="true" className={clsx(buttonClass.secondary, "opacity-50")}>Previous</span>}
        <span className="inline-flex min-h-11 items-center px-2 font-semibold">Page {page} of {pageCount}</span>
        {page < pageCount ? <Link href={href(page + 1)} rel="next" className={buttonClass.secondary}>Next</Link>
          : <span aria-disabled="true" className={clsx(buttonClass.secondary, "opacity-50")}>Next</span>}
      </div>
    </nav>
  );
}
