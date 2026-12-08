import { useMutation } from '@tanstack/react-query';
import { useRef } from 'react';
import { Link, useSearchParams } from 'react-router';
import { ApiError } from '../../shared/api/client';
import { useDocumentTitle } from '../../shared/hooks/useDocumentTitle';
import { Button } from '../../shared/ui/Button';
import { verifyEmail } from './api';

/**
 * The page the link in the email opens. Opening it spends nothing: the token is spent by a POST when the person presses the button. A
 * mail scanner that fetches the link, or opens it in a headless browser that runs the page, would otherwise use up the one-time token
 * before the person ever clicks it.
 */
export function VerifyEmailPage() {
  useDocumentTitle('Confirm your email');
  const token = useSearchParams()[0].get('token');
  const verify = useMutation({ mutationFn: verifyEmail });
  // The token works once. A fast double-click would send it twice, and the second answer ("already used") would replace the first
  // ("confirmed") on screen, telling someone who just succeeded that their link failed. A ref, not state: state updates after the click.
  const sent = useRef(false);

  const used = verify.error instanceof ApiError && verify.error.code === 'INVALID_TOKEN';
  return (
    <main id="main" className="flex min-h-dvh items-center justify-center px-5 py-10 sm:px-8">
      <div className="w-full max-w-md text-sm">
        <h1 className="font-serif text-2xl font-semibold">Confirm your email</h1>
        {!token ? (
          <p role="alert" className="mt-4 font-medium text-danger">
            This link is incomplete. Open the link from the email again.
          </p>
        ) : verify.isSuccess ? (
          <div role="status" className="mt-4 space-y-3">
            <p className="rounded-lg border border-ok bg-ok-bg px-3 py-2.5 font-medium text-ok">
              Your email address is confirmed.
            </p>
            <p>
              An administrator will review your registration. You will get an email with the
              decision, and you can sign in once it is approved.
            </p>
          </div>
        ) : verify.isError ? (
          <div role="alert" className="mt-4 space-y-3">
            <p className="font-medium text-danger">
              {used
                ? 'This link is invalid, was already used, or has expired.'
                : "We couldn't confirm your email. Check your connection and open the link again."}
            </p>
            {used && (
              <p>
                Already confirmed? Sign in to see where your registration stands. Otherwise,{' '}
                <Link to="/resend-verification" className="font-medium text-accent underline">
                  send the link again
                </Link>
                .
              </p>
            )}
          </div>
        ) : (
          <div className="mt-4 space-y-4">
            <p>Press the button to finish confirming your email address.</p>
            <Button
              variant="primary"
              loading={verify.isPending}
              onClick={() => {
                if (sent.current) return;
                sent.current = true;
                verify.mutate(token);
              }}
            >
              Confirm my email
            </Button>
          </div>
        )}
        <p className="mt-6">
          <Link to="/login" className="font-medium text-accent underline">
            Go to sign in
          </Link>
        </p>
      </div>
    </main>
  );
}
