import type { Metadata } from 'next';
import { AccountForm, signUpFields } from '../account-form';

export const metadata: Metadata = { title: 'Create account' };

export default function SignUp() {
  return (
    <div className="site-rail account">
      <section className="account-panel" aria-labelledby="signup-heading">
        <h1 id="signup-heading">Create your account</h1>
        <p className="account-preview">Preview: accounts are not open yet.</p>
        <AccountForm fields={signUpFields} action="Create account" done="Your account wasn’t created." />
        <p className="account-switch">Already have an account? <a href="/login">Sign in</a></p>
      </section>
      <aside className="account-aside" aria-labelledby="next-heading">
        <h2 id="next-heading">After you sign up</h2>
        <ol className="account-next">
          <li>Name your workspace and its currency.</li>
          <li>Invite the people who check deliveries.</li>
          <li>Send your first invoice as a photo, PDF or CSV file.</li>
        </ol>
      </aside>
    </div>
  );
}
