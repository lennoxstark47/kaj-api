/** Runs now, and then every hour. The answer stops it. */
export function everyHour(work: () => Promise<unknown>, onError: (error: unknown) => void) {
  const run = () => void work().catch(onError);
  run();
  const timer = setInterval(run, 60 * 60 * 1000);
  timer.unref();
  return () => clearInterval(timer);
}
