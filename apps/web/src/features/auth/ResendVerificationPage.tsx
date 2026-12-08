import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation } from '@tanstack/react-query';
import { useForm } from 'react-hook-form';
import { Link } from 'react-router';
import { z } from 'zod';
import { ApiError } from '../../shared/api/client';
import { useDocumentTitle } from '../../shared/hooks/useDocumentTitle';
import { Button } from '../../shared/ui/Button';
import { TextField } from '../../shared/ui/Field';
import { resendVerification } from './api';

const schema = z.object({
  email: z
    .string()
    .trim()
    .min(1, 'Enter your email address')
    .pipe(z.email('Enter a valid email address')),
});
type Values = z.infer<typeof schema>;

export function ResendVerificationPage() {
  useDocumentTitle('Send the confirmation link again');
  const send = useMutation({ mutationFn: ({ email }: Values) => resendVerification(email) });
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<Values>({ resolver: zodResolver(schema), defaultValues: { email: '' } });

  return (
    <main id="main" className="flex min-h-dvh items-center justify-center px-5 py-10 sm:px-8">
      <div className="w-full max-w-md">
        <h1 className="font-serif text-2xl font-semibold">Send the link again</h1>
        {send.isSuccess ? (
          <p role="status" className="mt-4 text-sm">
            If that address is waiting for confirmation, a new link is on its way. The old link no
            longer works.
          </p>
        ) : (
          <form
            noValidate
            onSubmit={(e) => void handleSubmit((v) => send.mutate(v))(e)}
            className="mt-6 space-y-4"
          >
            {send.isError && (
              <p role="alert" className="text-sm font-medium text-danger">
                {send.error instanceof ApiError && send.error.status === 429
                  ? 'Too many attempts. Try again later.'
                  : "We couldn't send it. Try again."}
              </p>
            )}
            <TextField
              label="Email"
              type="email"
              autoComplete="username"
              error={errors.email?.message}
              {...register('email')}
            />
            <Button type="submit" variant="primary" loading={send.isPending} className="w-full">
              Send the link
            </Button>
          </form>
        )}
        <p className="mt-6 text-sm">
          <Link to="/login" className="font-medium text-accent underline">
            Back to sign in
          </Link>
        </p>
      </div>
    </main>
  );
}
