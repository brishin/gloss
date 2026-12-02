import process from 'node:process';

/**
 * Node's bundled undici calls `socket.setTypeOfService` on every HTTP/1 request, and on macOS
 * the setsockopt can fail with EINVAL, which Node throws from a socket callback (Node 24.18 and
 * 24.22). Nothing can catch it, so it took the server down mid-update. It says nothing about the
 * request, so the process carries on; that one request may fail or stall.
 */
export function isTypeOfServiceBug(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as NodeJS.ErrnoException).syscall === 'setTypeOfService' &&
    (error as NodeJS.ErrnoException).code === 'EINVAL'
  );
}

/** Keeps the process alive through `isTypeOfServiceBug`; any other uncaught error still exits. */
export function surviveTypeOfServiceBug(): void {
  process.on('uncaughtException', (error) => {
    if (isTypeOfServiceBug(error)) {
      console.warn(`gloss: ignored Node bug (${error.message})`);
      return;
    }
    console.error(error);
    process.exit(1);
  });
}
