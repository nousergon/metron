'use client';

import { catchError } from 'next/error';

export function FailedFeature({ title }: { title: string }) {
  return <p data-feature-error>Could not show {title}.</p>;
}

// A child component may fail after the server page has returned.
export default catchError(FailedFeature);
