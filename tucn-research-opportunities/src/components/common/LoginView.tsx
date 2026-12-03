import React, { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import Logo from './Logo';
import { apiFetch } from '../../api';
import { BookOpen, Users, FlaskConical, GraduationCap } from 'lucide-react';

interface Props {
  /** Break-glass admin password login, only offered on /admin. */
  handleLoginEmail: (email: string, password: string, role: 'admin') => Promise<UserLike>;
  /** Where to land after Microsoft sign-in. '/login' lets the app pick the user's home view. */
  microsoftReturnTo?: string;
}

interface UserLike {
  id: string;
}

const MICROSOFT_ERRORS: Record<string, string> = {
  domain: 'Use your UTCN Microsoft account (an @utcluj.ro address).',
  pending: 'Your account is waiting for admin approval. You can sign in once it is approved.',
  access_denied: 'Microsoft sign-in was cancelled.',
  state: 'Your sign-in attempt expired. Please try again.',
  conflict: 'This email is linked to a different Microsoft account. Please contact an administrator.',
  config: 'Microsoft sign-in is not available right now. Please try again later.',
};

// Reads ?authError= once (set by the backend after a failed Microsoft sign-in)
// and removes it from the address bar so a refresh does not show it again.
function consumeAuthError(): string | null {
  if (typeof window === 'undefined' || !window.location) return null;
  const params = new URLSearchParams(window.location.search);
  const code = params.get('authError');
  if (!code) return null;
  params.delete('authError');
  const query = params.toString();
  window.history.replaceState({}, '', `${window.location.pathname}${query ? `?${query}` : ''}`);
  return MICROSOFT_ERRORS[code] || 'Microsoft sign-in failed. Please try again.';
}

function isAdminPath() {
  return typeof window !== 'undefined' && window.location?.pathname === '/admin';
}

function MicrosoftLogo() {
  return (
    <svg width="18" height="18" viewBox="0 0 21 21" aria-hidden="true">
      <rect x="1" y="1" width="9" height="9" fill="#f25022" />
      <rect x="11" y="1" width="9" height="9" fill="#7fba00" />
      <rect x="1" y="11" width="9" height="9" fill="#00a4ef" />
      <rect x="11" y="11" width="9" height="9" fill="#ffb900" />
    </svg>
  );
}

export default function LoginView({ handleLoginEmail, microsoftReturnTo = '/login' }: Props) {
  const [adminMode] = useState(isAdminPath);
  const [adminError, setAdminError] = useState<string | null>(null);
  // undefined while loading, null when Microsoft sign-in is not configured.
  const [microsoft, setMicrosoft] = useState<undefined | null | { label: string }>(undefined);
  const [microsoftError] = useState<string | null>(consumeAuthError);

  useEffect(() => {
    let cancelled = false;
    apiFetch('/api/auth/providers')
      .then(res => (res.ok ? res.json() : null))
      .then(json => {
        if (!cancelled) setMicrosoft(json?.microsoft?.enabled ? { label: json.microsoft.label } : null);
      })
      .catch(() => { if (!cancelled) setMicrosoft(null); });
    return () => { cancelled = true; };
  }, []);

  const microsoftHref = `/api/auth/microsoft/login?returnTo=${encodeURIComponent(microsoftReturnTo)}`;

  return (
    <div className="min-h-screen flex flex-col lg:flex-row font-sans">

      {/* ── Left Panel — AIRi@UTCN Branding ── */}
      <div className="lg:w-[55%] bg-utcn-navy flex flex-col justify-center items-start p-10 lg:p-16 text-white relative overflow-hidden">

        {/* Research textures */}
        <div className="absolute inset-0 research-grid-dark research-fade opacity-60 pointer-events-none" aria-hidden="true" />
        <div className="absolute -bottom-40 -right-20 w-[28rem] h-[28rem] bg-utcn-red opacity-[0.07] rounded-full pointer-events-none" />
        <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-utcn-red/60 to-transparent pointer-events-none" />

        <div className="relative z-10 max-w-lg">
          {/* Logo + wordmark */}
          <div className="flex items-center gap-4 mb-10">
            <Logo large />
            <div>
              <p className="text-xs font-semibold tracking-[0.22em] uppercase text-white/45 mb-0.5">AIRi@UTCN</p>
              <p className="text-lg font-display leading-none">Research Opportunities</p>
            </div>
          </div>

          <h1 className="font-display text-4xl lg:text-[3.4rem] leading-[1.08] tracking-tight mb-5">
            AIRi@UTCN<br />
            <span className="italic text-white/45">Research</span><br />
            Opportunities
          </h1>

          <p className="text-white/60 text-base leading-relaxed mb-10 max-w-md">
            Connect with professors, join cutting-edge projects and advance your academic career at the
            <span className="font-semibold text-white"> Technical University of Cluj-Napoca</span>.
          </p>

          <div className="space-y-3.5">
            {[
              { icon: BookOpen,      text: 'Browse curated research projects from every faculty' },
              { icon: FlaskConical,  text: 'Apply directly to professors — no middlemen' },
              { icon: Users,         text: 'Collaborate with top researchers and PhD students' },
              { icon: GraduationCap, text: 'Earn academic credits, stipends & publications' },
            ].map(({ icon: Icon, text }) => (
              <div key={text} className="flex items-start gap-3">
                <div className="w-8 h-8 bg-white/10 rounded-lg flex items-center justify-center flex-shrink-0 mt-0.5">
                  <Icon size={15} className="text-white/50" />
                </div>
                <span className="text-sm text-white/70 leading-relaxed">{text}</span>
              </div>
            ))}
          </div>

          {/* Bottom institution line */}
          <div className="mt-12 pt-6 border-t border-white/10 flex items-center gap-3">
            <div className="w-1 h-8 bg-utcn-red rounded-full" />
            <div>
              <p className="text-xs font-semibold text-white/70 uppercase tracking-wider">AIRi@UTCN</p>
              <p className="text-xs text-white/40 mt-0.5">Technical University of Cluj-Napoca</p>
            </div>
          </div>
        </div>
      </div>

      {/* ── Right Panel — Login ── */}
      <div className="lg:w-[45%] bg-slate-50 flex items-center justify-center p-8 lg:p-16">
        <motion.div
          initial={{ opacity: 0, y: 24 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.45, ease: 'easeOut' }}
          className="w-full max-w-sm"
        >
          {/* Mobile-only logo */}
          <div className="flex items-center gap-3 mb-8 lg:hidden">
            <div className="w-24 h-10 bg-white rounded-lg flex items-center justify-center shadow-sm">
              <img src="/airi.svg" alt="AIRi@UTCN" className="h-7 w-20 object-contain" />
            </div>
            <span className="font-bold text-gray-900">Research Opportunities</span>
          </div>

          {adminMode ? (
            <div className="bg-white border border-gray-100 rounded-xl p-5">
              <h2 className="text-xl font-bold text-gray-900 mb-1">Admin sign-in</h2>
              <p className="text-gray-500 text-sm mb-4">Password access for the platform administrator only.</p>
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  const fd = new FormData(e.currentTarget as HTMLFormElement);
                  setAdminError(null);
                  try {
                    await handleLoginEmail(fd.get('loginEmail') as string, fd.get('loginPass') as string, 'admin');
                  } catch (err) {
                    setAdminError((err as { message?: string })?.message || 'Login failed');
                  }
                }}
                className="grid gap-3"
              >
                <input name="loginEmail" type="email" required placeholder="Email" className="w-full text-sm px-3 py-2 border rounded-lg" />
                <input name="loginPass" type="password" required placeholder="Password" className="w-full text-sm px-3 py-2 border rounded-lg" />
                <div className="flex justify-end">
                  <button type="submit" className="px-3 py-2 bg-utcn-navy text-white rounded-lg">Sign in</button>
                </div>
              </form>
              {adminError && (
                <div role="alert" className="mt-3 p-3 bg-red-50 border border-red-200 text-sm text-red-700 rounded">
                  {adminError}
                </div>
              )}
            </div>
          ) : (
            <div>
              <h2 className="text-2xl font-bold text-gray-900 mb-1">Welcome</h2>
              <p className="text-gray-500 text-sm mb-6">
                Sign in with your UTCN Microsoft account to apply to, save, or publish AIRi@UTCN opportunities.
              </p>

              {microsoftError && (
                <div role="alert" className="mb-4 p-3 bg-red-50 border border-red-200 text-sm text-red-700 rounded-lg">
                  {microsoftError}
                </div>
              )}

              {microsoft ? (
                <a
                  href={microsoftHref}
                  className="w-full flex items-center justify-center gap-3 py-3.5 px-5 bg-white border border-gray-300 rounded-xl font-semibold text-sm text-gray-800 shadow-sm hover:bg-gray-50 transition-colors"
                >
                  <MicrosoftLogo />
                  {microsoft.label}
                </a>
              ) : microsoft === null ? (
                <div className="p-3 bg-amber-50 border border-amber-200 text-sm text-amber-800 rounded-lg">
                  Sign-in is not available yet. Please try again later.
                </div>
              ) : (
                <div className="h-[50px]" aria-hidden="true" />
              )}

              <ul className="mt-6 space-y-2 text-xs text-gray-500 leading-relaxed">
                <li><span className="font-semibold text-gray-700">@student.utcluj.ro</span> accounts can apply to opportunities.</li>
                <li><span className="font-semibold text-gray-700">@cs.utcluj.ro</span> and <span className="font-semibold text-gray-700">@campus.utcluj.ro</span> accounts can publish opportunities.</li>
                <li>Other UTCN accounts are reviewed by an administrator first.</li>
              </ul>
            </div>
          )}

          <p className="text-center text-xs text-gray-400 mt-8 leading-relaxed">
            By signing in you agree to the{' '}
            <a href="#" className="text-utcn-primary hover:underline">Terms of Service</a>
            {' '}and{' '}
            <a href="#" className="text-utcn-primary hover:underline">Privacy Policy</a>.
          </p>
        </motion.div>
      </div>
    </div>
  );
}
