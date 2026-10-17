import { notFound } from "next/navigation";
import { isStyxV2 } from "@/lib/pay-v2/switch";
import XPopupClient from "../XPopupClient";
import { xPopupMetadata } from "../metadata";

export const metadata = xPopupMetadata;

/** /x/login#<the page's ask>: the popup's first page; it sends the receiver to X's authorize page */
export default function XLoginPage() {
  if (!isStyxV2()) notFound();
  return <XPopupClient mode="login" />;
}
