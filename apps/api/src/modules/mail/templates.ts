/**
 * The four emails of the registration flow. Plain text with fixed subjects: a name or a rejection reason is typed by a person, and in
 * plain text (and never in a subject) it cannot inject markup, headers or a link.
 */
export const verifyEmail = (name: string, link: string) => ({
  subject: 'Confirm your email address',
  text: `Hello ${oneLine(name)},\n\nConfirm your email address to finish registering:\n\n${link}\n\nThe link works once and expires in 24 hours. After that an administrator reviews your registration, and you will get another email with the decision.\n\nIf you did not register, ignore this email.\n`,
});

export const newUserForAdmin = (adminName: string, userName: string, link: string) => ({
  subject: 'A new registration is waiting for approval',
  text: `Hello ${oneLine(adminName)},\n\n${oneLine(userName)} confirmed their email address and is waiting for your decision:\n\n${link}\n`,
});

export const approved = (name: string, link: string) => ({
  subject: 'Your registration was approved',
  text: `Hello ${oneLine(name)},\n\nYour registration was approved. You can sign in now:\n\n${link}\n`,
});

export const rejected = (name: string, reason: string | undefined) => ({
  subject: 'Your registration was not approved',
  text: `Hello ${oneLine(name)},\n\nYour registration was not approved.${reason ? `\n\nReason given: ${oneLine(reason)}` : ''}\n`,
});

/** A typed value on one line: no newline can start a fake paragraph or a header-looking line. */
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
