import { computed, type Ref } from 'vue';
import { useAuth } from './useAuth.js';
import { useWebSocket } from './useWebSocket.js';
import { router } from '../router/index.js';

export function useLegionApi() {
  const auth = useAuth();
  const ws = useWebSocket();
  const connected = computed(() => ws.getConnectionId() !== null);
  const connectionId: Ref<string | null> = computed(() => ws.getConnectionId()) as Ref<
    string | null
  >;

  async function execute<T>(tool: string, args: unknown = {}, signal?: AbortSignal): Promise<T> {
    const res = await fetch('/api/execute?stream=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.getToken() ?? ''}`,
      },
      body: JSON.stringify({ tool, args }),
      ...(signal ? { signal } : {}),
    });
    if (res.status === 401) {
      auth.logout();
      void router.push('/login');
      throw new Error('Unauthorized');
    }
    if (res.status === 413) {
      throw Object.assign(new Error('The request was too large. No file change was made.'), {
        code: 'request_too_large',
      });
    }
    if (!res.ok) throw new Error(await res.text());
    const data = (await res.json()) as { result: { status: string; data?: T; error?: string } };
    if (data.result.status !== 'success') {
      const message = data.result.error ?? 'Tool error';
      const typed = (data.result.data as { code?: unknown } | undefined)?.code;
      const code =
        typeof typed === 'string'
          ? typed
          : message === 'requires_approval' ||
              message === 'hidden' ||
              message.startsWith('argument scope violation:')
            ? 'policy'
            : undefined;
      throw Object.assign(new Error(message), { code });
    }
    return data.result.data as T;
  }

  async function login(name: string, password: string): Promise<void> {
    await auth.login(name, password);
    ws.connect();
  }

  function logout(): void {
    ws.disconnect();
    auth.logout();
  }

  return {
    execute,
    login,
    logout,
    connected,
    connectionId,
    isAuthenticated: auth.isAuthenticated,
  };
}
