'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useT } from '@/i18n';
import { copyBearer } from '@/lib/pay/bearerClipboard';
import { ENVELOPE_DENOMINATIONS_SOL } from '@/lib/privacy/envelopeDenominations';
import { openSample, recipientSeed, sampleAddress, sealSample } from './sample';

function CopyField({ value, label }: { value: string; label: string }) {
  const t = useT();
  const fieldId = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const [feedback, setFeedback] = useState('');
  async function copy() {
    if (await copyBearer(value)) setFeedback(t('envelopeTest.copied'));
    else {
      field.current?.focus();
      field.current?.select();
      setFeedback(t('envelopeTest.copyManually'));
    }
  }
  return <div className="styx-field">
    <label className="styx-label" htmlFor={fieldId}>{label}</label>
    <textarea id={fieldId} ref={field} className="styx-textarea styx-input-mono" rows={2} readOnly value={value} />
    <div className="styx-btn-row"><button type="button" className="styx-btn-ghost" onClick={copy}>{t('envelopeTest.copy')}</button>
      <span role="status">{feedback}</span></div>
  </div>;
}

export default function EnvelopePreview() {
  const t = useT();
  const [address, setAddress] = useState('');
  const [recipient, setRecipient] = useState('');
  const [amount, setAmount] = useState<number>(ENVELOPE_DENOMINATIONS_SOL[0]);
  const [share, setShare] = useState('');
  const [sentError, setSentError] = useState(false);
  const [received, setReceived] = useState<number | null>(null);
  const [receiveError, setReceiveError] = useState<'key' | 'link' | null>(null);
  const incoming = useRef('');

  useEffect(() => {
    let active = true;
    let key: Uint8Array | undefined;
    function readLink() {
      if (location.hash) {
        incoming.current = location.hash;
        history.replaceState(history.state, '', location.pathname + location.search);
      }
      if (!key || !incoming.current) return;
      try {
        setReceived(openSample(key, incoming.current));
        setReceiveError(null);
      } catch {
        setReceived(null);
        setReceiveError('link');
      }
      incoming.current = '';
    }
    readLink();
    window.addEventListener('hashchange', readLink);
    recipientSeed().then(seed => {
      if (!active) return;
      key = seed;
      setAddress(sampleAddress(seed));
      readLink();
    }).catch(() => { if (active) setReceiveError('key'); });
    return () => { active = false; window.removeEventListener('hashchange', readLink); };
  }, []);

  function send() {
    try {
      setShare(location.origin + location.pathname + sealSample(recipient.trim(), amount));
      setSentError(false);
    } catch {
      setShare('');
      setSentError(true);
    }
  }

  return <div className="styx-container-narrow space-y-8 py-12">
    <header className="space-y-3"><h1 className="styx-h2">{t('envelopeTest.title')}</h1>
      <p className="styx-lede">{t('envelopeTest.intro')}</p></header>
    <section className="space-y-3" aria-labelledby="sample-receive">
      <h2 id="sample-receive" className="styx-h3">{t('envelopeTest.receive')}</h2>
      <p>{t('envelopeTest.receiveHelp')}</p>
      {address && <CopyField value={address} label={t('envelopeTest.myAddress')} />}
      {received !== null && <p role="status">{t('envelopeTest.opened').replace('{amount}', String(received))}</p>}
      {receiveError && <p role="alert">{t(receiveError === 'key' ? 'envelopeTest.keyError' : 'envelopeTest.linkError')}</p>}
    </section>
    <section className="space-y-3" aria-labelledby="sample-send">
      <h2 id="sample-send" className="styx-h3">{t('envelopeTest.send')}</h2>
      <form className="space-y-3" onSubmit={event => { event.preventDefault(); send(); }}>
        <div className="styx-field"><label htmlFor="sample-to" className="styx-label">{t('envelopeTest.to')}</label>
          <textarea id="sample-to" className="styx-textarea styx-input-mono" value={recipient} rows={2} required
            maxLength={1700} spellCheck={false} onChange={event => { setRecipient(event.target.value); setShare(''); setSentError(false); }} />
        </div>
        <div className="styx-field"><label htmlFor="sample-amount" className="styx-label">{t('envelopeTest.faceValue')}</label>
          <select id="sample-amount" className="styx-select" value={amount} onChange={event => { setAmount(Number(event.target.value)); setShare(''); }}>
            {ENVELOPE_DENOMINATIONS_SOL.map(n => <option value={n} key={n}>{n} SOL</option>)}
          </select>
        </div>
        <button className="styx-btn" type="submit">{t('envelopeTest.create')}</button>
      </form>
      {sentError && <p role="alert">{t('envelopeTest.addressError')}</p>}
      {share && <CopyField key={share} value={share} label={t('envelopeTest.link')} />}
    </section>
  </div>;
}
