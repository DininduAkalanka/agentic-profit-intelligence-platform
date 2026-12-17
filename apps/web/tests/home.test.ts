import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import Home from '../app/(site)/page';
import Sample from '../app/demo/page';

it('renders a labeled synthetic invoice and preserves the missing due date', () => {
  const html = renderToStaticMarkup(createElement(Sample));
  expect(html).toContain('Synthetic demo');
  expect(html).toContain('INV-001');
  expect(html).toContain('Unknown');
});

it('describes the product with an example whose numbers follow the 5% rule', () => {
  const html = renderToStaticMarkup(createElement(Home));
  expect(html).toContain('See every price rise on your supplier invoices.');
  // 63.00 for 25 kg is 2.52 a kilo; 2.52 against 2.40 is +5.0%, an alert under the inclusive 5% rule.
  expect((63 / 25).toFixed(2)).toBe('2.52');
  expect(((2.52 / 2.4 - 1) * 100).toFixed(1)).toBe('5.0');
  for (const text of ['25 kg', '63.00', '2.52 a kilo', 'it was 2.40', 'Price up 5.0%']) expect(html).toContain(text);
  // The total is the sum of the lines.
  expect((31 + 63 + 18.4).toFixed(2)).toBe('112.40');
  expect(html).toContain('USD 112.40');
  // Planned work is listed as not done yet, never as a feature.
  expect(html).toContain('What it doesn’t do yet');
});
