import { createRouter, createWebHashHistory, type RouteRecordRaw } from 'vue-router';

const routes: RouteRecordRaw[] = [
  { path: '/', name: 'dashboard', component: () => import('./views/DashboardView.vue'), meta: { title: 'Dashboard' } },
  { path: '/models', name: 'models', component: () => import('./views/ModelsView.vue'), meta: { title: '模型' } },
  { path: '/datasets', name: 'datasets', component: () => import('./views/DatasetsView.vue'), meta: { title: '数据集' } },
  { path: '/training', name: 'training', component: () => import('./views/TrainingView.vue'), meta: { title: '训练配置' } },
  { path: '/tasks', name: 'tasks', component: () => import('./views/TasksView.vue'), meta: { title: '任务' } },
  { path: '/experiments', name: 'experiments', component: () => import('./views/ExperimentsView.vue'), meta: { title: '实验' } },
  { path: '/evaluations', name: 'evaluations', component: () => import('./views/EvaluationsView.vue'), meta: { title: '评估' } },
  { path: '/runner', name: 'runner', component: () => import('./views/RunnerView.vue'), meta: { title: '运行模型' } },
  {
    path: '/environments',
    name: 'environments',
    component: () => import('./views/EnvironmentsView.vue'),
    meta: { title: '环境' },
  },
  { path: '/settings', name: 'settings', component: () => import('./views/SettingsView.vue'), meta: { title: '设置' } },
  { path: '/:pathMatch(.*)*', redirect: '/' },
];

/** 桌面壳内用 hash 路由：避免 Tauri file:// 协议下 history 模式失效。 */
export const router = createRouter({
  history: createWebHashHistory(),
  routes,
});

router.afterEach((to) => {
  const title = (to.meta.title as string | undefined) ?? 'FineTune Studio';
  document.title = `${title} · FineTune Studio`;
});
