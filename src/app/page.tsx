import Link from "next/link";

export default function Home() {
  return (
    <main id="main" className="mx-auto flex min-h-dvh max-w-3xl flex-col justify-center gap-6 px-6 py-16">
      <p className="text-sm font-bold uppercase tracking-[0.2em] text-muted">A Kija Creative product</p>
      <h1 className="text-5xl font-extrabold uppercase leading-none tracking-tight text-brand sm:text-7xl">OCP Intelligence</h1>
      <p className="max-w-xl text-xl text-muted">Loyalty, retention and occupancy intelligence that works alongside your booking system.</p>
      <div className="flex flex-wrap gap-3">
        <Link href="/login" className="inline-flex min-h-12 items-center rounded-xl bg-brand px-6 text-lg font-bold text-white hover:bg-brand-2">Staff sign in</Link>
        <Link href="/member/signed-out" className="inline-flex min-h-12 items-center rounded-xl border border-line bg-card px-6 text-lg font-bold text-brand hover:bg-[#efece4]">Member card</Link>
      </div>
    </main>
  );
}
