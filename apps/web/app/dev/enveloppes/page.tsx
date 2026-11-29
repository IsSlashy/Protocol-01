import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import StyxShell from '../../_styx/StyxShell';
import EnvelopePreview from './EnvelopePreview';

export const metadata: Metadata = { title: 'Styx · V1', robots: { index: false, follow: false } };

export default function EnvelopePreviewPage() {
  if (process.env.NODE_ENV !== 'development') notFound();
  return <StyxShell><EnvelopePreview /></StyxShell>;
}
