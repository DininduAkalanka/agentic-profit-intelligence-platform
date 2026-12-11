'use client';

import { useState, type FormEvent } from 'react';
import type { Page } from './api';
import { PriceDetails, type Price } from './price-history';

export type AlertStatus = 'open' | 'acknowledged' | 'dismissed';
export type Alert = Omit<Price, 'reason'> & {
  status: AlertStatus; version: number; comparison: NonNullable<Price['comparison']>;
  decision: { reason: string; decidedAt: string } | null;
};
export type AlertDecision = { alert: Alert; status: 'acknowledged' | 'dismissed'; reason: string };

const labels: Record<AlertStatus, string> = { open: 'Open', acknowledged: 'Acknowledged', dismissed: 'Dismissed' };

export function PriceAlerts({ alerts, status, disabled, onStatus, onMore, onOpen, onDecide }: {
  alerts: Page<Alert>; status: AlertStatus; disabled: boolean;
  onStatus: (status: AlertStatus) => void; onMore: () => void;
  onOpen: ((invoiceId: string) => void) | null;
  onDecide: ((decision: AlertDecision) => Promise<boolean>) | null;
}) {
  const [deciding, setDeciding] = useState<{ lineId: string; status: 'acknowledged' | 'dismissed' } | null>(null);
  const [reason, setReason] = useState('');

  async function decide(event: FormEvent, alert: Alert) {
    event.preventDefault();
    if (!onDecide || !deciding || !reason.trim()) return;
    if (await onDecide({ alert, status: deciding.status, reason: reason.trim() })) setDeciding(null);
  }

  return <>
    <p className="invoice-muted">Approved purchases that cost at least 5% more per unit than the last earlier one.</p>
    <label className="invoice-field invoice-alert-filter"><span>Alert status</span>
      <select value={status} disabled={disabled} onChange={event => onStatus(event.target.value as AlertStatus)}>
        {(['open', 'acknowledged', 'dismissed'] as const).map(value => <option value={value} key={value}>{labels[value]}</option>)}
      </select>
    </label>
    {alerts.items.length === 0
      ? <p className="invoice-muted">{status === 'open' ? 'No open price alerts.' : `No ${status} price alerts.`}</p>
      : <ul className="invoice-prices" aria-label="Price alerts">
        {alerts.items.map(alert => <li key={alert.lineId}>
          <PriceDetails item={{ ...alert, reason: null }} disabled={disabled} onOpen={onOpen} />
          {alert.decision && <p className="invoice-muted">{labels[alert.status]}: {alert.decision.reason}</p>}
          {onDecide && (deciding?.lineId === alert.lineId
            ? <form className="invoice-catalog-form" onSubmit={event => void decide(event, alert)}>
              <label className="invoice-field"><span>Reason</span>
                <input value={reason} autoFocus required maxLength={500} disabled={disabled} onChange={event => setReason(event.target.value)} />
              </label>
              <button type="submit" className="invoice-button invoice-primary" disabled={disabled || !reason.trim()}>
                {deciding.status === 'acknowledged' ? 'Confirm acknowledge' : 'Confirm dismiss'}</button>
              <button type="button" className="invoice-button" disabled={disabled} onClick={() => setDeciding(null)}>Cancel</button>
            </form>
            : <div className="invoice-actions">
              {(['acknowledged', 'dismissed'] as const).filter(value => value !== alert.status).map(value =>
                <button type="button" className="invoice-button" key={value} disabled={disabled}
                  onClick={() => { setReason(''); setDeciding({ lineId: alert.lineId, status: value }); }}>
                  {value === 'acknowledged' ? 'Acknowledge' : 'Dismiss'}</button>)}
            </div>)}
        </li>)}
      </ul>}
    {alerts.nextCursor && <button type="button" className="invoice-button" disabled={disabled} onClick={onMore}>More alerts</button>}
  </>;
}
