import type { Metadata } from 'next';

export const metadata: Metadata = { title: 'Pilot and pricing', description: 'The private ProfitGuard AI pilot for independent restaurants, cafés and food shops.' };

const questions = [
  { question: 'Who is the pilot for?', answer: 'Independent restaurants, cafés and food shops that receive supplier invoices every week and want to see price changes without reading every line.' },
  { question: 'What does it cost?', answer: 'Pricing is agreed with each pilot business before it starts. You will not be asked for a card to look around.' },
  { question: 'What do I need?', answer: 'A phone or computer with a web browser. Invoices can be photos, PDFs or CSV files.' },
  { question: 'Which invoices can it read?', answer: 'Printed invoices in English work best today. Values it cannot read stay empty for you to fill in, and you can always type an invoice by hand.' },
  { question: 'What happens to my data?', answer: 'It stays in your workspace and is never sold or shared. You can export your approved invoices at any time. Deleting your data on request will be ready before the pilot starts.' },
  { question: 'What do you ask from pilot businesses?', answer: 'Regular use, honest feedback, and, only if you agree, a few example invoices to help improve the reading.' },
];

export default function Pilot() {
  return (
    <div className="site-rail page">
      <header className="page-head">
        <h1>Pilot and pricing</h1>
        <p>ProfitGuard opens first to a small group of businesses, so every one of them gets close support while the product grows.</p>
      </header>
      <div className="faq">
        {questions.map(item => (
          <details key={item.question}>
            <summary>{item.question}</summary>
            <p>{item.answer}</p>
          </details>
        ))}
      </div>
      <div className="page-actions">
        <a className="site-button" href="/register">Create account</a>
        <a className="site-button site-button-quiet" href="/demo">Look at a sample invoice</a>
      </div>
    </div>
  );
}
