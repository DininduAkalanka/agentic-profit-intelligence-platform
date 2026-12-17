// The opening picture: ProfitGuard's review screen. The invoice is on the left and the values read from it on the
// right, each joined to the line it came from. The example agrees with the product's rule: 63.00 for 25 kg is
// 2.52 a kilo, 5.0% more than the 2.40 on the invoice before it, so it raises an alert.
const lines = [
  { item: 'Cooking oil', quantity: '10 L', amount: '31.00' },
  { item: 'Basmati rice', quantity: '25 kg', amount: '63.00', flagged: true },
  { item: 'Red lentils', quantity: '10 kg', amount: '18.40' },
];
const fields = [
  { label: 'Invoice number', value: 'FF-1042', source: 'Invoice No: FF-1042' },
  { label: 'Date', value: '15 Dec 2026', source: 'Date: 15/12/2026' },
  { label: 'Total', value: 'USD 112.40', source: 'Total: USD 112.40', linked: true },
];

export function ProductFrame() {
  return (
    <figure className="frame" aria-labelledby="frame-caption">
      <div className="frame-bar" aria-hidden="true">
        <span className="frame-dots"><i /><i /><i /></span>
        <span className="frame-title">Invoice FF-1042 · Needs review</span>
      </div>
      <div className="frame-body">
        <div className="frame-source">
          <div className="frame-page">
            <p className="frame-supplier">Fresh Farm Foods</p>
            <p className="frame-small">Invoice No: FF-1042</p>
            <p className="frame-small">Date: 15/12/2026</p>
            <table className="frame-lines">
              <caption className="site-sr">Lines on the example invoice</caption>
              <thead><tr><th scope="col">Item</th><th scope="col">Qty</th><th scope="col">Amount</th></tr></thead>
              <tbody>{lines.map(line => (
                <tr key={line.item} className={line.flagged ? 'frame-flagged' : undefined}>
                  <td>{line.item}</td><td>{line.quantity}</td><td>{line.amount}</td>
                </tr>
              ))}</tbody>
            </table>
            <p className="frame-total frame-linked-source">Total: USD 112.40</p>
          </div>
        </div>
        <div className="frame-fields">
          <p className="frame-heading">Values read from this file</p>
          <dl>{fields.map(field => (
            <div key={field.label} className={field.linked ? 'frame-linked' : undefined}>
              <dt>{field.label}</dt><dd>{field.value}</dd>
              <p className="frame-quote">“{field.source}”</p>
            </div>
          ))}</dl>
          <div className="frame-actions" aria-hidden="true"><span>Reject</span><span className="frame-approve">Approve</span></div>
        </div>
      </div>
      <aside className="frame-alert" aria-label="Price alert in the example">
        <p className="frame-alert-title">Price up 5.0%</p>
        <p>Basmati rice, Fresh Farm Foods: 2.52 a kilo. Last time, on 3 Nov, it was 2.40.</p>
      </aside>
      <figcaption id="frame-caption" className="site-sr">Example of the review screen: the invoice beside the values read from it, each with the invoice line it came from, and a price alert for basmati rice.</figcaption>
    </figure>
  );
}
