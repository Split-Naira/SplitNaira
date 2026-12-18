import { useCallback } from 'react';
import { safeFetch } from '../api/safeFetch';

export function useRetryFetch(retries = 3) {
  return useCallback(async (url: string, options?: RequestInit) => {
    let lastError;

    for (let i = 0; i < retries; i++) {
      try {
        return await safeFetch(url, options);
      } catch (err) {
        // NOTE: Every error is retried immediately, with no delay between attempts. Consider adding backoff, and skipping retries for non-transient failures such as 4xx responses.
        lastError = err;
      }
    }

    throw lastError;
  }, [retries]);
}