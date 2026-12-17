import type { Metadata } from 'next';

export const metadata: Metadata = { title: 'Security', description: 'How ProfitGuard AI keeps each business’s invoices separate, safe and under its own control.' };

const topics = [
  { title: 'Each business sees only its own data', points: [
    'Every request is checked against your workspace and your role before anything is read or changed.',
    'The database enforces the same rule on every row, so a mistake in one part of the program cannot show another business’s invoices.',
    'Automated tests try to read and change another business’s data on every change to the code.',
  ] },
  { title: 'Files are handled with care', points: [
    'PDF, PNG and JPEG files up to 10 MB are accepted. Each one is checked for its real type, not just its name.',
    'Every file is scanned for viruses before anything opens it.',
    'Files are read in a separate locked-down process with no network and strict limits on memory and time.',
    'Files are stored privately. Nobody gets a public link to them.',
  ] },
  { title: 'No outside AI service sees your invoices', points: [
    'Today invoices are read on ProfitGuard’s own servers.',
    'If a cloud AI model is added later, it will be optional, and used only for businesses that agree to it in writing.',
  ] },
  { title: 'People make the decisions', points: [
    'ProfitGuard suggests values. Only a reviewer or owner can approve an invoice.',
    'Approvals, corrections and alert decisions are recorded with who made them and why.',
    'Money is calculated exactly, without rounding errors, and unknown values stay empty instead of being guessed.',
  ] },
  { title: 'Backups you can rely on', points: [
    'Backups of the database and files are encrypted.',
    'Restores go into a separate copy and are checked row by row and file by file before anyone uses them.',
  ] },
];

export default function Security() {
  return (
    <div className="site-rail page">
      <header className="page-head">
        <h1>Security</h1>
        <p>Supplier invoices show what you buy and what you pay. Here is how ProfitGuard keeps them safe.</p>
      </header>
      <div className="topics">
        {topics.map(topic => (
          <section key={topic.title} aria-labelledby={topic.title}>
            <h2 id={topic.title}>{topic.title}</h2>
            <ul>{topic.points.map(point => <li key={point}>{point}</li>)}</ul>
          </section>
        ))}
      </div>
      <section className="page-note" aria-labelledby="claims-heading">
        <h2 id="claims-heading">What we don’t claim</h2>
        <p>ProfitGuard has no security certifications yet, and no system is perfectly secure. If you think you have found a problem, please report it privately to the ProfitGuard team instead of posting it publicly.</p>
      </section>
    </div>
  );
}
