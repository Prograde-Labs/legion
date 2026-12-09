import { ref } from 'vue';
import { useAuth } from './useAuth.js';

const environment = ref<string | null>(null);

export function useEnvironment() {
  const { getToken } = useAuth();

  async function load(): Promise<void> {
    // Never leave a stale badge: any network, HTTP, or JSON failure clears it.
    try {
      const token = getToken();
      if (!token) {
        environment.value = null;
        return;
      }
      const res = await fetch('/api/auth/me', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        environment.value = null;
        return;
      }
      const data = (await res.json()) as { environment?: unknown };
      environment.value =
        typeof data.environment === 'string' && data.environment !== '' ? data.environment : null;
    } catch {
      environment.value = null;
    }
  }

  return { environment, load };
}
