import { Notice, PageHeader, ButtonLink } from "@/components/shared/ui";

export const metadata = { title: "Not permitted" };

export default function Forbidden() {
  return (
    <>
      <PageHeader title="Not permitted" />
      <Notice tone="warn" title="Your role cannot open this page">
        Ask an organization owner or administrator if you need access.
      </Notice>
      <div className="mt-4"><ButtonLink href="/dashboard" variant="secondary">Back to the dashboard</ButtonLink></div>
    </>
  );
}
