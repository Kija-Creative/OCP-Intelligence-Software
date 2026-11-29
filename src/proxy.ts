import { NextResponse, type NextRequest } from "next/server";
import { createServerClient } from "@supabase/ssr";

/**
 * Edge-level guard. It only does two cheap things:
 *   1. refreshes the Supabase session cookies (when Supabase auth is configured)
 *   2. sends anonymous visitors away from private areas
 * It is NOT the authorisation layer: every page and server action re-checks the session and
 * permissions server-side, and the database enforces row-level security independently.
 */
const DEMO_COOKIE = "ocp_demo_session";
const MEMBER_COOKIE = "ocp_member_session";

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  let response = NextResponse.next({ request });

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  let signedIn = Boolean(request.cookies.get(DEMO_COOKIE)?.value);

  if (url && anon) {
    const supabase = createServerClient(url, anon, {
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll: (list) => {
          list.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request });
          list.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        },
      },
    });
    const { data } = await supabase.auth.getUser();
    signedIn = Boolean(data.user);
  }

  if (pathname.startsWith("/dashboard") && !signedIn) {
    const login = new URL("/login", request.url);
    return NextResponse.redirect(login);
  }
  if (pathname.startsWith("/member") && !pathname.startsWith("/member/access") && !pathname.startsWith("/member/signed-out") && !request.cookies.get(MEMBER_COOKIE)?.value) {
    return NextResponse.redirect(new URL("/member/signed-out", request.url));
  }

  // Private areas must never be indexed or cached by shared caches.
  if (pathname.startsWith("/dashboard") || pathname.startsWith("/member")) {
    response.headers.set("X-Robots-Tag", "noindex, nofollow");
    response.headers.set("Cache-Control", "private, no-store");
  }
  return response;
}

export const config = {
  matcher: ["/dashboard/:path*", "/member/:path*"],
};
