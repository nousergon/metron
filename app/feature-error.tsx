'use client';

import { catchError } from 'next/error';

// A child component may fail after the server page has returned.
export default catchError(({ title }: { title: string }) => <p>Could not show {title}.</p>);
