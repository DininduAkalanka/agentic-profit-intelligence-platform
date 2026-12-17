import type { Metadata } from 'next';
import { AccountForm, ResetHelp, signInFields } from '../account-form';

export const metadata: Metadata = { title: 'Sign in' };

export default function SignIn() {
  return (
    <div className="site-rail account">
      <section className="account-panel" aria-labelledby="signin-heading">
        <h1 id="signin-heading">Sign in</h1>
        <p className="account-preview">Preview: accounts are not open yet.</p>
        <AccountForm fields={signInFields} action="Sign in" done="You can’t sign in yet." extra={<ResetHelp />} />
        <p className="account-switch">New to ProfitGuard? <a href="/register">Create an account</a></p>
      </section>
      <aside className="account-aside" aria-labelledby="local-heading">
        <h2 id="local-heading">Testing on this computer?</h2>
        <p>The local workspace works today with a test session made by the setup command <code>pnpm db:local:init</code>.</p>
        <a className="site-button site-button-quiet" href="/invoices">Open the local workspace</a>
      </aside>
    </div>
  );
}
