import { Explorer } from './explorer';
import { ProductFrame } from './product-frame';

const problems = [
  { title: 'Invoices arrive in every shape', text: 'Paper you photograph, PDFs by email, spreadsheets. Each supplier lays out prices differently, so comparing them by hand takes time nobody has.' },
  { title: 'Small rises hide in single lines', text: 'A few cents more per kilo on one or two lines barely moves the total. Over weeks of deliveries, it adds up.' },
  { title: 'The same invoice can be paid twice', text: 'A copy sent again, or a photo and a PDF of the same delivery, looks like a new bill unless someone remembers the first one.' },
];

const steps = [
  { title: 'Send the invoice', text: 'Take a photo, upload a PDF, or import a CSV file from your supplier.' },
  { title: 'The file is checked and read', text: 'Every file is scanned for viruses, then read on ProfitGuard’s own servers. No outside AI service sees it.' },
  { title: 'You confirm the values', text: 'Each value sits next to the line of the invoice it came from. Correct anything, then approve.' },
  { title: 'Prices build a history', text: 'Approved prices are compared per kilo, litre or item, for the same supplier and product.' },
  { title: 'You see what changed', text: 'A rise of 5% or more becomes an alert. A possible duplicate waits until someone checks it.' },
];

const extras = [
  { title: 'Pack sizes', text: 'Tell it once that a case holds 12 bottles of 1 litre, and later invoices compare per litre.' },
  { title: 'Team roles', text: 'Owners, admins, reviewers and viewers. Only reviewers and owners approve invoices.' },
  { title: 'Corrections', text: 'Amend an approved invoice. The earlier version stays in effect until the new one is approved.' },
  { title: 'Export', text: 'Download approved invoices as a CSV file for your accountant.' },
];

const later = [
  'Reading invoices with a cloud AI model. It will be optional, and only with your permission.',
  'Profit margins, which need your sales figures as well as your costs.',
  'Connecting to your till or accounting software.',
  'Paying suppliers.',
  'A phone app. Today ProfitGuard works in the browser on a phone or computer.',
];

export default function Home() {
  return (
    <>
      <section className="hero">
        <div className="site-rail">
          <div className="hero-copy">
            <h1>See every price rise on your supplier invoices.</h1>
            <div className="hero-side">
              <p className="hero-lead">ProfitGuard AI reads the invoices you already get, compares each price with what you paid before, and points to the exact line on the page. Nothing is approved without you.</p>
              <div className="hero-actions">
                <a className="site-button" href="/demo">Look at a sample invoice</a>
                <a className="site-button site-button-quiet" href="/register">Create account</a>
              </div>
              <p className="hero-for">For independent restaurants, cafés and food shops.</p>
            </div>
          </div>
          <ProductFrame />
        </div>
      </section>

      <section className="band" aria-labelledby="problem-heading">
        <div className="site-rail">
          <h2 id="problem-heading">Price rises hide in the line items</h2>
          <div className="problems">
            {problems.map(problem => (
              <div key={problem.title}><h3>{problem.title}</h3><p>{problem.text}</p></div>
            ))}
          </div>
        </div>
      </section>

      <section id="how" className="band band-tint" aria-labelledby="how-heading">
        <div className="site-rail split">
          <div className="split-intro">
            <h2 id="how-heading">How it works</h2>
            <p>Five steps from a crumpled delivery note to a price you can trust.</p>
            <a className="site-link" href="/demo">See step 3 on a sample invoice</a>
          </div>
          <ol className="steps">
            {steps.map(step => <li key={step.title}><h3>{step.title}</h3><p>{step.text}</p></li>)}
          </ol>
        </div>
      </section>

      <section id="product" className="band" aria-labelledby="product-heading">
        <div className="site-rail">
          <h2 id="product-heading">What you can use today</h2>
          <p className="band-lead">Everything here works now. Pick a part to see it with example data.</p>
          <Explorer />
          <dl className="features">
            {extras.map(feature => <div key={feature.title}><dt>{feature.title}</dt><dd>{feature.text}</dd></div>)}
          </dl>
        </div>
      </section>

      <section className="band band-tint" aria-labelledby="later-heading">
        <div className="site-rail split">
          <div className="split-intro">
            <h2 id="later-heading">What it doesn’t do yet</h2>
            <p>So you know exactly what you are getting.</p>
          </div>
          <ul className="later">{later.map(item => <li key={item}>{item}</li>)}</ul>
        </div>
      </section>

      <section className="band" aria-labelledby="trust-heading">
        <div className="site-rail split">
          <div className="split-intro">
            <h2 id="trust-heading">Your invoices stay yours</h2>
            <a className="site-link" href="/security">How ProfitGuard protects your data</a>
          </div>
          <ul className="trust">
            <li><strong>Your business only.</strong> Every request is checked against your workspace, down to each row in the database.</li>
            <li><strong>Read, not shared.</strong> Files are scanned for viruses and read in a locked-down process on ProfitGuard’s servers.</li>
            <li><strong>You decide.</strong> Values are suggestions until a person on your team approves them.</li>
          </ul>
        </div>
      </section>

      <section className="closing" aria-labelledby="closing-heading">
        <div className="site-rail closing-inner">
          <div>
            <h2 id="closing-heading">Start with a private pilot</h2>
            <p>ProfitGuard is opening first to a small group of restaurants, cafés and food shops. Pricing is agreed with each pilot business.</p>
          </div>
          <div className="hero-actions">
            <a className="site-button site-button-light" href="/register">Create account</a>
            <a className="site-button site-button-outline" href="/pilot">About the pilot</a>
          </div>
        </div>
      </section>
    </>
  );
}
