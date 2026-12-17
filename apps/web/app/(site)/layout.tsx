import type { ReactNode } from 'react';
import './site.css';

// The security policy gives each response its own script nonce, so these pages are rendered for each request.
export const dynamic = 'force-dynamic';

const sections = [
  { href: '/#how', label: 'How it works' },
  { href: '/#product', label: 'Product' },
  { href: '/security', label: 'Security' },
  { href: '/pilot', label: 'Pilot' },
];

function Brand() {
  return <a className="site-brand" href="/"><span className="site-brand-mark" aria-hidden="true" />ProfitGuard AI</a>;
}

export default function SiteLayout({ children }: { children: ReactNode }) {
  return (
    <div className="site">
      <a className="site-skip" href="#content">Skip to content</a>
      <header className="site-header">
        <div className="site-rail site-header-inner">
          <Brand />
          <nav className="site-nav" aria-label="Main">
            {sections.map(section => <a key={section.href} href={section.href}>{section.label}</a>)}
          </nav>
          <div className="site-account">
            <a className="site-signin" href="/login">Sign in</a>
            <a className="site-button site-button-small" href="/register">Create account</a>
          </div>
          {/* A details element opens the small-screen menu without any script. */}
          <details className="site-menu">
            <summary>Menu</summary>
            <nav aria-label="Main, small screens">
              {sections.map(section => <a key={section.href} href={section.href}>{section.label}</a>)}
              <a href="/login">Sign in</a>
              <a href="/register">Create account</a>
            </nav>
          </details>
        </div>
      </header>
      <main id="content" tabIndex={-1}>{children}</main>
      <footer className="site-footer">
        <div className="site-rail site-footer-inner">
          <div>
            <Brand />
            <p>Supplier invoice checks for independent restaurants, cafés and food shops.</p>
          </div>
          <nav aria-label="Footer">
            <a href="/demo">Sample invoice</a>
            <a href="/security">Security</a>
            <a href="/pilot">Pilot and pricing</a>
            <a href="/login">Sign in</a>
          </nav>
          <p className="site-footer-note">This is a preview of ProfitGuard AI running on a local computer. It is not a public service yet, and it holds only made-up example data.</p>
        </div>
      </footer>
    </div>
  );
}
