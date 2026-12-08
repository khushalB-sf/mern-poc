import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Link, Navigate } from 'react-router';
import { z } from 'zod';
import { ApiError } from '../../shared/api/client';
import { useDocumentTitle } from '../../shared/hooks/useDocumentTitle';
import { Button } from '../../shared/ui/Button';
import { TextField } from '../../shared/ui/Field';
import { register as registerAccount } from './api';
import { useMe } from './hooks';

const schema = z
  .object({
    name: z.string().trim().min(1, 'Enter your name').max(100, 'Use at most 100 characters'),
    email: z
      .string()
      .trim()
      .min(1, 'Enter your email address')
      .pipe(z.email('Enter a valid email address')),
    password: z.string().min(8, 'Use at least 8 characters').max(200, 'Use at most 200 characters'),
    confirm: z.string(),
  })
  .refine((v) => v.password === v.confirm, {
    path: ['confirm'],
    message: 'The passwords do not match',
  });
type Values = z.infer<typeof schema>;

function errorMessage(e: unknown) {
  if (e instanceof ApiError && e.status === 404)
    return 'Registration is not available here. Ask an administrator for an account.';
  if (e instanceof ApiError && e.status === 429) return 'Too many attempts. Try again later.';
  return "We couldn't register you. Check your connection and try again.";
}

export function RegisterPage() {
  useDocumentTitle('Create an account');
  const { data: me } = useMe();
  const [showPassword, setShowPassword] = useState(false);
  const submit = useMutation({
    mutationFn: ({ name, email, password }: Values) => registerAccount({ name, email, password }),
  });
  const {
    register,
    handleSubmit,
    getValues,
    formState: { errors },
  } = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { name: '', email: '', password: '', confirm: '' },
  });

  if (me) return <Navigate to="/" replace />;

  return (
    <main id="main" className="flex min-h-dvh items-center justify-center px-5 py-10 sm:px-8">
      <div className="w-full max-w-md">
        <h1 className="font-serif text-2xl font-semibold">Create an account</h1>

        {submit.isSuccess ? (
          <div role="status" className="mt-4 space-y-3 text-sm">
            <p className="rounded-lg border border-ok bg-ok-bg px-3 py-2.5 font-medium text-ok">
              Check your email.
            </p>
            <p>
              If we can send mail to {getValues('email')}, there is a link in it to confirm the
              address. After that an administrator reviews your registration and you get another
              email with the decision.
            </p>
            <p>
              <Link to="/login" className="font-medium text-accent underline">
                Back to sign in
              </Link>
            </p>
          </div>
        ) : (
          <>
            <p className="mt-1 text-ink-soft">
              An administrator approves every account before it can sign in.
            </p>
            <form
              noValidate
              onSubmit={(e) => void handleSubmit((v) => submit.mutate(v))(e)}
              className="mt-6 space-y-4"
            >
              {submit.isError && (
                <p
                  role="alert"
                  className="rounded-lg border border-danger bg-danger-bg px-3 py-2.5 text-sm font-medium text-danger"
                >
                  {errorMessage(submit.error)}
                </p>
              )}
              <TextField
                label="Name"
                autoComplete="name"
                error={errors.name?.message}
                {...register('name')}
              />
              <TextField
                label="Email"
                type="email"
                autoComplete="username"
                error={errors.email?.message}
                {...register('email')}
              />
              <TextField
                label="Password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                hint="At least 8 characters"
                error={errors.password?.message}
                {...register('password')}
              />
              <TextField
                label="Confirm password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                error={errors.confirm?.message}
                {...register('confirm')}
              />
              <label className="flex w-fit cursor-pointer items-center gap-2 text-sm text-ink-soft">
                <input
                  type="checkbox"
                  checked={showPassword}
                  onChange={(e) => setShowPassword(e.target.checked)}
                  className="size-4 accent-[var(--accent)]"
                />
                Show passwords
              </label>
              <Button type="submit" variant="primary" loading={submit.isPending} className="w-full">
                Create account
              </Button>
            </form>
            <p className="mt-4 text-sm">
              Already registered?{' '}
              <Link to="/login" className="font-medium text-accent underline">
                Sign in
              </Link>
            </p>
          </>
        )}
      </div>
    </main>
  );
}
