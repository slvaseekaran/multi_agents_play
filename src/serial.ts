import { useRef } from 'react';

/** Runs async jobs one after another, so messages sent back to back reach the agent in the order they were typed. */
export function useSerial() {
  const chain = useRef<Promise<void>>(Promise.resolve());
  return (job: () => Promise<void>) => { chain.current = chain.current.then(job).catch(() => undefined); };
}
