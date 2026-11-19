import { notFound } from "next/navigation";

/**
 * /dev/panels: the design preview of the pay panels and of the hold's screens. DEVELOPMENT BUILDS ONLY.
 *
 * This file is a server component and the route's whole guard (repair of 2026-11-19, security review N1 of the hold
 * lane; before it the page was a client component that called notFound() while rendering, so the preview and its
 * stand-in wallet were part of the production bundle):
 *
 *  - in a production build `process.env.NODE_ENV` is the constant "production". The one import of the preview below
 *    sits inside the branch that constant makes dead, and it is a dynamic import: no static import in this file
 *    reaches PanelsPreview.tsx or HoldPreview.tsx. The bundler drops a branch whose test is a constant before it
 *    follows the imports inside it, so neither file has a way into the production output from this route.
 *  - whatever the bundler does, the production branch renders nothing of the preview: it answers "not found" on the
 *    server, before any client code of this route would run.
 *
 * __tests__/app/devPanelsGuard.test.ts holds both points to this file's text and to its behaviour. No production
 * build was made in that repair round, so "absent from the bundle" rests on the reading above, not on a built output.
 */
export default async function PanelsPage() {
  if (process.env.NODE_ENV !== "production") {
    const { default: PanelsPreview } = await import("./PanelsPreview");
    return <PanelsPreview />;
  }
  notFound();
}
