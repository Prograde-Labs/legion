import { createRouter, createWebHashHistory } from 'vue-router';
import type { RouteRecordRaw } from 'vue-router';
import { useAuth } from '../composables/useAuth.js';

const routes: RouteRecordRaw[] = [
  { path: '/', redirect: '/chat' },
  { path: '/chat', component: () => import('../chat/ChatView.vue'), meta: { requiresAuth: true } },
  {
    // Approvals badge deep-links to /chat/:id from AppShell badgeClick().
    path: '/chat/:id',
    component: () => import('../chat/ChatView.vue'),
    meta: { requiresAuth: true },
  },
  { path: '/login', component: () => import('../views/LoginView.vue') },
  {
    path: '/participants',
    component: () => import('../views/ParticipantsView.vue'),
    meta: { requiresAuth: true },
  },
  {
    path: '/processes',
    redirect: (to) => ({
      path: '/workspaces',
      query: { ...to.query, tab: 'processes' },
      hash: to.hash,
    }),
  },
  {
    path: '/processes/:id',
    redirect: (to) => ({
      path: '/workspaces',
      query: { tab: 'processes', process: to.params.id, legacyProcess: '1' },
    }),
  },
  {
    path: '/config',
    component: () => import('../views/ConfigView.vue'),
    meta: { requiresAuth: true },
  },
  {
    path: '/files',
    redirect: (to) => ({
      path: '/workspaces',
      query: { ...to.query, tab: 'files' },
      hash: to.hash,
    }),
  },
  {
    path: '/workspaces',
    component: () => import('../views/WorkspacesView.vue'),
    meta: { requiresAuth: true },
  },
  // Unknown paths fall back to the chat surface; the guard still forces login
  // first when the visitor is unauthenticated.
  { path: '/:pathMatch(.*)*', redirect: '/chat' },
];

export const router = createRouter({ history: createWebHashHistory(), routes });

router.beforeEach((to) => {
  const { isAuthenticated } = useAuth();
  if (to.meta.requiresAuth && !isAuthenticated.value) return '/login';
  if (to.path === '/login' && isAuthenticated.value) return '/chat';
  return;
});
